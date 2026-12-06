import type { AppConfig } from "../../config/env";
import { extractPdfText, measure } from "./pdf-text";
import type { OcrProvider } from "./ocr-provider";

export type TextMethod = "DIGITAL" | "OCR" | "MIXED";

export interface PageResult {
  page: number;
  method: "TEXT_LAYER" | "OCR";
  chars: number;
  /** Why this page was OCR'd (or not). */
  reason: string;
  ocrMeanConfidence?: number;
  ocrMinConfidence?: number;
  ocrEngineMs?: number;
}

export interface TextExtractionResult {
  method: TextMethod;
  pageCount: number;
  text: string;
  pages: PageResult[];
  /** pdf.js text-layer parsing time (0 for images). */
  parseMs: number;
  /** OCR wall-clock time (0 when no page needed OCR). */
  ocrMs: number;
  ocrEngine?: string;
  /** Mean OCR confidence across OCR'd pages; undefined for purely digital documents. */
  ocrConfidence?: number;
  warnings: string[];
}

/**
 * Text extraction with per-page OCR fallback.
 * Rule: use the embedded text layer when a page has enough real text; otherwise
 * OCR that page only. Mixed PDFs (typed cover page + scanned annex) are common in
 * logistics, so the decision is per page, not per file.
 */
export class TextExtractionService {
  constructor(
    private readonly cfg: AppConfig["text"],
    private readonly ocr: OcrProvider,
  ) {}

  async extract(file: Buffer, mimeType: string): Promise<TextExtractionResult> {
    if (mimeType.startsWith("image/")) return this.fromImage(file, mimeType);
    if (mimeType !== "application/pdf") throw new Error(`Unsupported type for text extraction: ${mimeType}`);

    const pdf = await extractPdfText(file, { maxPages: this.cfg.maxPages, timeoutMs: this.cfg.parseTimeoutMs });
    const pages: PageResult[] = [];
    const texts = new Map<number, string>();
    const needOcr: number[] = [];

    for (const p of pdf.pages) {
      if (p.chars >= this.cfg.minCharsPerPage && p.quality >= this.cfg.minTextQuality) {
        pages.push({ page: p.page, method: "TEXT_LAYER", chars: p.chars, reason: `text layer: ${p.chars} chars, quality ${p.quality}` });
        texts.set(p.page, p.text);
      } else {
        needOcr.push(p.page);
      }
    }

    let ocrMs = 0;
    let ocrEngine: string | undefined;
    if (needOcr.length) {
      const ocr = await this.ocr.recognize(file, mimeType, needOcr);
      ocrMs = ocr.totalMs;
      ocrEngine = `${ocr.engine} (${ocr.model})`;
      for (const o of ocr.pages) {
        const before = pdf.pages.find((p) => p.page === o.page)!;
        texts.set(o.page, o.text);
        pages.push({
          page: o.page,
          method: "OCR",
          chars: measure(o.text).chars,
          reason: before.chars === 0 ? "no text layer (scanned)" : `weak text layer: ${before.chars} chars, quality ${before.quality}`,
          ocrMeanConfidence: o.meanConfidence,
          ocrMinConfidence: o.minConfidence,
          ocrEngineMs: o.engineMs,
        });
      }
    }
    pages.sort((a, b) => a.page - b.page);
    return this.finish(pages, texts, pdf.pageCount, pdf.parseMs, ocrMs, ocrEngine);
  }

  private async fromImage(file: Buffer, mimeType: string): Promise<TextExtractionResult> {
    const ocr = await this.ocr.recognize(file, mimeType);
    const texts = new Map(ocr.pages.map((p) => [p.page, p.text] as const));
    const pages: PageResult[] = ocr.pages.map((o) => ({
      page: o.page,
      method: "OCR",
      chars: measure(o.text).chars,
      reason: "image file",
      ocrMeanConfidence: o.meanConfidence,
      ocrMinConfidence: o.minConfidence,
      ocrEngineMs: o.engineMs,
    }));
    return this.finish(pages, texts, ocr.pages.length, 0, ocr.totalMs, `${ocr.engine} (${ocr.model})`);
  }

  private finish(pages: PageResult[], texts: Map<number, string>, pageCount: number, parseMs: number, ocrMs: number, ocrEngine?: string): TextExtractionResult {
    const ocrPages = pages.filter((p) => p.method === "OCR");
    const method: TextMethod = ocrPages.length === 0 ? "DIGITAL" : ocrPages.length === pages.length ? "OCR" : "MIXED";
    const ocrConfidence = ocrPages.length
      ? Math.round((ocrPages.reduce((a, p) => a + (p.ocrMeanConfidence ?? 0), 0) / ocrPages.length) * 1000) / 1000
      : undefined;
    const warnings: string[] = [];
    if (ocrConfidence !== undefined && ocrConfidence < this.cfg.minOcrConfidence) {
      warnings.push(`Low OCR confidence (${ocrConfidence}); values must be checked against the original.`);
    }
    const text = pages.map((p) => (pageCount > 1 ? `--- page ${p.page} ---\n` : "") + (texts.get(p.page) ?? "")).join("\n\n");
    if (measure(text).chars < 20) warnings.push("Almost no readable text was found.");
    return {
      method,
      pageCount,
      text: text.slice(0, this.cfg.maxTextChars),
      pages,
      parseMs,
      ocrMs,
      ocrEngine,
      ocrConfidence,
      warnings: text.length > this.cfg.maxTextChars ? [...warnings, `Text truncated to ${this.cfg.maxTextChars} characters.`] : warnings,
    };
  }
}
