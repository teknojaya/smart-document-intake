import type { OcrProvider, OcrResult } from "./ocr-provider";
import { OcrRejectedError, OcrUnavailableError } from "./ocr-provider";
import { assertApprovedEndpoint } from "../../lib/endpoints";

interface SidecarResponse {
  engine: string;
  detModel: string;
  recModel: string;
  totalMs: number;
  pages: { page: number; text: string; meanConfidence: number; minConfidence: number; boxes: number; ms: number }[];
}

/** HTTP client for services/ocr/ocr_server.py (127.0.0.1 only). */
export class PaddleOcrClient implements OcrProvider {
  readonly name = "paddleocr-local";

  constructor(
    private readonly baseUrl: string,
    private readonly timeoutMs: number,
  ) {
    assertApprovedEndpoint(baseUrl, "OCR");
  }

  async recognize(file: Buffer, mimeType: string, pages?: number[]): Promise<OcrResult> {
    const url = new URL("/ocr", this.baseUrl);
    if (pages?.length) url.searchParams.set("pages", pages.join(","));
    const started = performance.now();
    let res: Response;
    try {
      res = await fetch(url, {
        method: "POST",
        headers: { "Content-Type": mimeType },
        body: new Uint8Array(file),
        signal: AbortSignal.timeout(this.timeoutMs),
      });
    } catch (err) {
      const reason = (err as Error).name === "TimeoutError" ? `timed out after ${this.timeoutMs} ms` : "not reachable";
      throw new OcrUnavailableError(`OCR service ${reason}`);
    }
    if (res.status === 413 || res.status === 422 || res.status === 400) {
      const body = (await res.json().catch(() => ({}))) as { error?: string };
      throw new OcrRejectedError(`OCR rejected the file: ${body.error ?? res.status}`);
    }
    if (!res.ok) throw new OcrUnavailableError(`OCR service error HTTP ${res.status}`);
    const body = (await res.json()) as SidecarResponse;
    return {
      engine: body.engine,
      model: `${body.detModel}+${body.recModel}`,
      pages: body.pages.map((p) => ({ page: p.page, text: p.text, meanConfidence: p.meanConfidence, minConfidence: p.minConfidence, boxes: p.boxes, engineMs: p.ms })),
      totalMs: Math.round(performance.now() - started),
    };
  }

  async health() {
    try {
      const res = await fetch(new URL("/health", this.baseUrl), { signal: AbortSignal.timeout(3000) });
      const body = (await res.json()) as { status: string; recModel?: string };
      return { ok: res.ok && body.status === "ok", detail: `${body.status} ${body.recModel ?? ""}`.trim() };
    } catch {
      return { ok: false, detail: "not reachable" };
    }
  }
}
