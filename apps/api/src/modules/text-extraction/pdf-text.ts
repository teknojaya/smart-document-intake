import { createRequire } from "node:module";
import path from "node:path";
import { getDocument } from "pdfjs-dist/legacy/build/pdf.mjs";

const require = createRequire(import.meta.url);
const PDFJS_DIR = path.dirname(require.resolve("pdfjs-dist/package.json"));

export class PdfRejectedError extends Error {
  override name = "PdfRejectedError";
}

export interface PdfPageText {
  page: number;
  text: string;
  /** Visible, non-whitespace characters. */
  chars: number;
  /** Share of characters that look like real text (not private-use glyphs or replacement chars). */
  quality: number;
}

export interface PdfTextResult {
  pageCount: number;
  pages: PdfPageText[];
  parseMs: number;
}

/**
 * Extracts the embedded text layer of a digitally generated PDF using Mozilla pdf.js.
 * - CMaps are supplied so CJK (Japanese) fonts map to Unicode correctly.
 * - pdf.js v6 no longer compiles font programs with eval (the CVE-2024-4367 class of
 *   bug); XFA forms and scripting stay disabled (defaults), fonts are not installed.
 * - Encrypted PDFs, too many pages, and slow parses are rejected.
 */
export async function extractPdfText(data: Buffer, opts: { maxPages: number; timeoutMs: number }): Promise<PdfTextResult> {
  if (!(opts.timeoutMs > 0)) throw new Error("timeoutMs must be a positive number");
  const started = performance.now();
  const task = getDocument({
    data: new Uint8Array(data), // pdf.js takes ownership of the buffer it is given
    cMapUrl: `${PDFJS_DIR}/cmaps/`,
    cMapPacked: true,
    standardFontDataUrl: `${PDFJS_DIR}/standard_fonts/`,
    enableXfa: false,
    disableFontFace: true,
    useSystemFonts: false,
    verbosity: 0,
  });
  // On timeout the task is destroyed. pdf.js may then return EMPTY text instead of
  // throwing, so the flag is checked explicitly: a timeout must never look like
  // "this page has no text".
  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    void task.destroy();
  }, opts.timeoutMs);
  const checkDeadline = () => {
    if (timedOut) throw new PdfRejectedError(`PDF parsing exceeded ${opts.timeoutMs} ms`);
  };
  try {
    const pdf = await task.promise.catch((err: Error) => {
      if (err?.name === "PasswordException") throw new PdfRejectedError("PDF is password-protected");
      if (err?.name === "InvalidPDFException") throw new PdfRejectedError("File is not a valid PDF");
      throw err;
    });
    if (pdf.numPages > opts.maxPages) {
      throw new PdfRejectedError(`PDF has ${pdf.numPages} pages; limit is ${opts.maxPages}`);
    }
    const pages: PdfPageText[] = [];
    for (let n = 1; n <= pdf.numPages; n++) {
      const page = await pdf.getPage(n);
      const content = await page.getTextContent();
      const text = rebuildLines(
        content.items.flatMap((it) =>
          "str" in it && it.str.trim() ? [{ str: it.str, x: it.transform[4] as number, y: it.transform[5] as number, h: Math.abs(it.transform[3] as number) || 10 }] : [],
        ),
      );
      checkDeadline();
      pages.push({ page: n, text, ...measure(text) });
      page.cleanup();
    }
    checkDeadline();
    return { pageCount: pdf.numPages, pages, parseMs: Math.round(performance.now() - started) };
  } catch (err) {
    checkDeadline();
    throw err;
  } finally {
    clearTimeout(timer);
    await task.destroy();
  }
}

/** Group text runs into visual lines (same baseline), left-to-right, top-to-bottom. */
function rebuildLines(items: { str: string; x: number; y: number; h: number }[]): string {
  if (items.length === 0) return "";
  const sorted = [...items].sort((a, b) => b.y - a.y || a.x - b.x);
  const lines: (typeof items)[] = [];
  for (const it of sorted) {
    const line = lines.at(-1);
    if (line && Math.abs(line[0]!.y - it.y) < Math.max(2, it.h * 0.4)) line.push(it);
    else lines.push([it]);
  }
  return lines.map((l) => l.sort((a, b) => a.x - b.x).map((i) => i.str.trim()).join("   ")).join("\n");
}

export function measure(text: string): { chars: number; quality: number } {
  const visible = [...text.replace(/\s+/g, "")];
  if (visible.length === 0) return { chars: 0, quality: 0 };
  // U+FFFD = replacement char; U+E000-U+F8FF = private use (fonts without a ToUnicode map).
  const bad = visible.filter((c) => c === "�" || (c >= "" && c <= "") || c < " ").length;
  return { chars: visible.length, quality: Math.round((1 - bad / visible.length) * 1000) / 1000 };
}
