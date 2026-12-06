import fs from "node:fs";
import path from "node:path";
import PDFDocument from "pdfkit";
import { describe, expect, it } from "vitest";
import { REPO_ROOT } from "../src/config/env";
import { cer } from "../src/lib/text-metrics";
import type { OcrProvider, OcrResult } from "../src/modules/text-extraction";
import { PdfRejectedError, TextExtractionService, extractPdfText } from "../src/modules/text-extraction";

const docs = path.join(REPO_ROOT, "datasets/synthetic/docs");
const read = (f: string) => fs.readFileSync(path.join(docs, f));
const pdfOpts = { maxPages: 5, timeoutMs: 10_000 };
const cfg = { maxPages: 5, parseTimeoutMs: 10_000, minCharsPerPage: 30, minTextQuality: 0.8, minOcrConfidence: 0.85, maxTextChars: 60_000 };

class FakeOcr implements OcrProvider {
  readonly name = "fake";
  calls: { mime: string; pages?: number[] }[] = [];
  constructor(private readonly confidence = 0.95) {}
  async recognize(_f: Buffer, mime: string, pages?: number[]): Promise<OcrResult> {
    this.calls.push({ mime, pages });
    const nums = pages?.length ? pages : [1];
    return { engine: "fake", model: "fake", totalMs: 1, pages: nums.map((p) => ({ page: p, text: `OCR TEXT FOR PAGE ${p} with enough characters to count`, meanConfidence: this.confidence, minConfidence: this.confidence, boxes: 3, engineMs: 1 })) };
  }
  async health() {
    return { ok: true, detail: "fake" };
  }
}

function pdf(build: (d: PDFKit.PDFDocument) => void, opts: PDFKit.PDFDocumentOptions = {}): Promise<Buffer> {
  return new Promise((resolve) => {
    const d = new PDFDocument(opts);
    const chunks: Buffer[] = [];
    d.on("data", (c: Buffer) => chunks.push(c));
    d.on("end", () => resolve(Buffer.concat(chunks)));
    build(d);
    d.end();
  });
}

describe("pdf.js text layer", () => {
  it("extracts English text with table rows kept on one line", async () => {
    const r = await extractPdfText(read("en-invoice-001.pdf"), pdfOpts);
    expect(r.pageCount).toBe(1);
    expect(r.pages[0]!.text).toContain("SPP-INV-2026-1187");
    expect(r.pages[0]!.text).toMatch(/Ball bearing 6204-2RS\s+1,200 pcs\s+2\.85\s+3,420\.00/);
  });
  it("extracts Japanese text (CID fonts via CMaps) without errors", async () => {
    const r = await extractPdfText(read("ja-invoice-001.pdf"), pdfOpts);
    const t = r.pages[0]!.text;
    expect(t).toContain("インボイス番号");
    expect(t).toContain("株式会社北都トレーディング");
    expect(t).toContain("2026年11月25日");
    expect(r.pages[0]!.quality).toBe(1);
  });
  it("finds no text layer in a scanned PDF", async () => {
    const r = await extractPdfText(read("ja-invoice-001-scan.pdf"), pdfOpts);
    expect(r.pages[0]!.chars).toBe(0);
  });
  it("rejects password-protected PDFs", async () => {
    const enc = await pdf((d) => d.text("secret"), { userPassword: "pw", ownerPassword: "owner" });
    await expect(extractPdfText(enc, pdfOpts)).rejects.toBeInstanceOf(PdfRejectedError);
  });
  it("rejects PDFs above the page limit", async () => {
    const many = await pdf((d) => {
      for (let i = 0; i < 6; i++) {
        if (i) d.addPage();
        d.text(`page ${i + 1}`);
      }
    });
    await expect(extractPdfText(many, pdfOpts)).rejects.toThrow(/limit is 5/);
  });
  it("a timeout is an error, never silently empty text (regression)", async () => {
    await expect(extractPdfText(read("en-invoice-001.pdf"), { maxPages: 5, timeoutMs: 1 })).rejects.toThrow(/exceeded 1 ms/);
  });
  it("rejects bytes that are not a PDF", async () => {
    await expect(extractPdfText(Buffer.from("%PDF-1.7 garbage"), pdfOpts)).rejects.toThrow();
  });
});

describe("TextExtractionService OCR fallback", () => {
  it("digital PDF: no OCR call", async () => {
    const ocr = new FakeOcr();
    const r = await new TextExtractionService(cfg, ocr).extract(read("en-customs-001.pdf"), "application/pdf");
    expect(r.method).toBe("DIGITAL");
    expect(ocr.calls).toHaveLength(0);
    expect(r.ocrMs).toBe(0);
  });
  it("scanned PDF: OCR only the pages without text", async () => {
    const ocr = new FakeOcr();
    const r = await new TextExtractionService(cfg, ocr).extract(read("en-customs-001-scan.pdf"), "application/pdf");
    expect(r.method).toBe("OCR");
    expect(ocr.calls).toEqual([{ mime: "application/pdf", pages: [1] }]);
  });
  it("mixed PDF: typed page uses text layer, blank/scanned page goes to OCR", async () => {
    const mixed = await pdf((d) => {
      d.text("COMMERCIAL INVOICE Invoice No. ABC-123 Shipper Example Co. Consignee Example PT. Total USD 1,000.00");
      d.addPage(); // no text: stands in for a scanned annex page
    });
    const ocr = new FakeOcr();
    const r = await new TextExtractionService(cfg, ocr).extract(mixed, "application/pdf");
    expect(r.method).toBe("MIXED");
    expect(ocr.calls[0]!.pages).toEqual([2]);
    expect(r.text).toContain("--- page 2 ---");
  });
  it("images always go to OCR", async () => {
    const ocr = new FakeOcr();
    const r = await new TextExtractionService(cfg, ocr).extract(read("en-packing-001-scan.png"), "image/png");
    expect(r.method).toBe("OCR");
    expect(ocr.calls[0]!.mime).toBe("image/png");
  });
  it("warns on low OCR confidence", async () => {
    const r = await new TextExtractionService(cfg, new FakeOcr(0.6)).extract(read("en-packing-001-scan.png"), "image/png");
    expect(r.warnings.join(" ")).toMatch(/Low OCR confidence/);
  });
});

describe("character error rate", () => {
  it("normalises width and whitespace, counts edits", () => {
    expect(cer("￥1,000 円", "¥1,000円")).toBe(0);
    expect(cer("abcd", "abxd")).toBe(0.25);
  });
});
