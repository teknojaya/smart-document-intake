/**
 * OCR abstraction. The prototype uses a local PaddleOCR sidecar; production can
 * swap in a GPU-backed PaddleOCR deployment (or another LOCAL engine) without
 * changing the pipeline. There is deliberately no cloud OCR implementation.
 */
export interface OcrPage {
  page: number;
  text: string;
  meanConfidence: number;
  minConfidence: number;
  boxes: number;
  /** Time spent inside the OCR engine for this page. */
  engineMs: number;
}

export interface OcrResult {
  engine: string;
  model: string;
  pages: OcrPage[];
  /** Wall-clock time including transfer and rasterisation. */
  totalMs: number;
}

export interface OcrProvider {
  readonly name: string;
  /** pages: 1-based page numbers to OCR (PDF only); omit for all pages / single images. */
  recognize(file: Buffer, mimeType: string, pages?: number[]): Promise<OcrResult>;
  health(): Promise<{ ok: boolean; detail: string }>;
}

export class OcrUnavailableError extends Error {
  override name = "OcrUnavailableError";
  readonly retryable = true;
}
export class OcrRejectedError extends Error {
  override name = "OcrRejectedError";
  readonly retryable = false;
}
