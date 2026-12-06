"""Local PaddleOCR sidecar for Smart Document Intake.

- Listens on 127.0.0.1 only (no network exposure). No external OCR API is used;
  model weights are downloaded once and cached locally (~/.paddlex).
- Loads the PP-OCRv5 pipeline ONCE at start-up (cold start), then serves requests
  (warm). Paddle predictors are not thread-safe, so OCR runs under a lock.
- Enforces its own limits (body size, pages, pixels) in addition to the API's.

POST /ocr?pages=1,3      body = PDF / PNG / JPEG / TIFF bytes
GET  /health

    .venv/bin/python -I ocr_server.py
"""
import io
import json
import os
import statistics
import threading
import time
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from urllib.parse import parse_qs, urlparse

os.environ.setdefault("PADDLE_PDX_DISABLE_MODEL_SOURCE_CHECK", "True")

import pypdfium2 as pdfium  # noqa: E402
from PIL import Image  # noqa: E402

HOST = "127.0.0.1"
PORT = int(os.environ.get("OCR_PORT", "8868"))
MAX_BYTES = int(os.environ.get("OCR_MAX_BYTES", str(20 * 1024 * 1024)))
MAX_PAGES = int(os.environ.get("OCR_MAX_PAGES", "20"))
RENDER_DPI = int(os.environ.get("OCR_RENDER_DPI", "200"))
DET_MODEL = os.environ.get("OCR_DET_MODEL", "PP-OCRv5_mobile_det")
REC_MODEL = os.environ.get("OCR_REC_MODEL", "PP-OCRv5_mobile_rec")
Image.MAX_IMAGE_PIXELS = 60_000_000  # decompression-bomb guard

_lock = threading.Lock()
_state = {"ready": False, "load_ms": None, "requests": 0}


def load_engine():
    from paddleocr import PaddleOCR

    t = time.perf_counter()
    engine = PaddleOCR(
        text_detection_model_name=DET_MODEL,
        text_recognition_model_name=REC_MODEL,  # PP-OCRv5 rec covers Japanese, English and Chinese
        use_doc_orientation_classify=False,
        use_doc_unwarping=False,
        use_textline_orientation=False,
    )
    _state["load_ms"] = round((time.perf_counter() - t) * 1000)
    _state["ready"] = True
    return engine


ENGINE = load_engine()


def to_images(data: bytes, pages_wanted):
    """Returns [(page_number, PIL image)]. PDFs are rasterised at RENDER_DPI."""
    if data[:1024].find(b"%PDF-") >= 0:
        pdf = pdfium.PdfDocument(data)
        total = len(pdf)
        if total > MAX_PAGES:
            raise ValueError(f"PDF has {total} pages; limit is {MAX_PAGES}")
        wanted = pages_wanted or list(range(1, total + 1))
        out = []
        for n in wanted:
            if n < 1 or n > total:
                raise ValueError(f"Page {n} out of range 1..{total}")
            out.append((n, pdf[n - 1].render(scale=RENDER_DPI / 72).to_pil().convert("RGB")))
        return out
    img = Image.open(io.BytesIO(data))
    img.load()
    return [(1, img.convert("RGB"))]


def group_lines(texts, scores, polys):
    """Rebuild reading order: group boxes into rows by vertical overlap, sort rows
    top-to-bottom and boxes left-to-right. Keeps table rows on one line, which
    helps the LLM associate labels with values."""
    boxes = []
    for t, s, p in zip(texts, scores, polys):
        ys = [pt[1] for pt in p]
        xs = [pt[0] for pt in p]
        boxes.append({"text": t, "conf": float(s), "x": min(xs), "y0": min(ys), "y1": max(ys)})
    if not boxes:
        return []
    med_h = statistics.median(b["y1"] - b["y0"] for b in boxes) or 1
    boxes.sort(key=lambda b: (b["y0"] + b["y1"]) / 2)
    rows, current = [], [boxes[0]]
    for b in boxes[1:]:
        cy = (b["y0"] + b["y1"]) / 2
        row_cy = statistics.mean((c["y0"] + c["y1"]) / 2 for c in current)
        if abs(cy - row_cy) < 0.5 * med_h:
            current.append(b)
        else:
            rows.append(current)
            current = [b]
    rows.append(current)
    return [sorted(r, key=lambda b: b["x"]) for r in rows]


def ocr(data: bytes, pages_wanted):
    results = []
    for n, img in to_images(data, pages_wanted):
        t = time.perf_counter()
        import numpy as np

        res = list(ENGINE.predict(np.array(img)))[0]
        rows = group_lines(res["rec_texts"], res["rec_scores"], res["rec_polys"])
        lines = ["   ".join(b["text"] for b in r) for r in rows]
        confs = [b["conf"] for r in rows for b in r]
        results.append(
            {
                "page": n,
                "text": "\n".join(lines),
                "boxes": len(confs),
                "meanConfidence": round(statistics.mean(confs), 4) if confs else 0.0,
                "minConfidence": round(min(confs), 4) if confs else 0.0,
                "width": img.width,
                "height": img.height,
                "ms": round((time.perf_counter() - t) * 1000),
            }
        )
    return results


class Handler(BaseHTTPRequestHandler):
    server_version = "sdi-ocr/1"

    def log_message(self, fmt, *args):  # no request logging: paths/bodies may be sensitive
        pass

    def _json(self, code, body):
        raw = json.dumps(body, ensure_ascii=False).encode()
        self.send_response(code)
        self.send_header("Content-Type", "application/json; charset=utf-8")
        self.send_header("Content-Length", str(len(raw)))
        self.end_headers()
        self.wfile.write(raw)

    def do_GET(self):
        if urlparse(self.path).path == "/health":
            return self._json(200, {"status": "ok" if _state["ready"] else "loading", "engine": "PaddleOCR", "detModel": DET_MODEL, "recModel": REC_MODEL, "modelLoadMs": _state["load_ms"], "requests": _state["requests"]})
        self._json(404, {"error": "not found"})

    def do_POST(self):
        url = urlparse(self.path)
        if url.path != "/ocr":
            return self._json(404, {"error": "not found"})
        length = int(self.headers.get("Content-Length") or 0)
        if length <= 0 or length > MAX_BYTES:
            return self._json(413, {"error": f"body must be 1..{MAX_BYTES} bytes"})
        data = self.rfile.read(length)
        try:
            pages = [int(p) for p in parse_qs(url.query).get("pages", [""])[0].split(",") if p.strip()]
        except ValueError:
            return self._json(400, {"error": "invalid pages parameter"})
        t = time.perf_counter()
        try:
            with _lock:
                _state["requests"] += 1
                pages_out = ocr(data, pages)
        except ValueError as e:
            return self._json(422, {"error": str(e)[:300]})
        except Exception as e:  # noqa: BLE001 - never leak a traceback to the caller
            return self._json(500, {"error": f"OCR failed: {type(e).__name__}"})
        self._json(200, {"engine": "PaddleOCR", "detModel": DET_MODEL, "recModel": REC_MODEL, "pages": pages_out, "totalMs": round((time.perf_counter() - t) * 1000)})


if __name__ == "__main__":
    print(json.dumps({"event": "ready", "host": HOST, "port": PORT, "modelLoadMs": _state["load_ms"], "det": DET_MODEL, "rec": REC_MODEL}), flush=True)
    ThreadingHTTPServer((HOST, PORT), Handler).serve_forever()
