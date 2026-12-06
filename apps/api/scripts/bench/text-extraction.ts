/**
 * Phase 2 measurement: runs every synthetic dataset file through the real
 * TextExtractionService (pdf.js + local PaddleOCR) and records parsing and OCR
 * latency separately. For scans, OCR text is compared with the text layer of
 * the digital source document (character error rate).
 *   pnpm api exec tsx scripts/bench/text-extraction.ts [--runs 2]
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { REPO_ROOT } from "../../src/config/env";
import { buildContainer } from "../../src/container";
import { cer, percentile } from "../../src/lib/text-metrics";
import { detectMime } from "../../src/modules/ingestion/attachment-policy";

const runs = Number(process.argv[process.argv.indexOf("--runs") + 1]) || 1;
const ds = path.join(REPO_ROOT, "datasets/synthetic");
const manifest = JSON.parse(fs.readFileSync(path.join(ds, "manifest.json"), "utf8")) as {
  scans: { id: string; source: string }[];
  documents: { id: string; file: string; scanned: boolean; language: string }[];
};
const { textExtraction, ocr } = buildContainer();
const health = await ocr.health();
if (!health.ok) throw new Error(`OCR service not available: ${health.detail}`);

const digitalText = new Map<string, string>();
const rows: Record<string, unknown>[] = [];
for (let run = 1; run <= runs; run++) {
  for (const d of manifest.documents) {
    const buf = fs.readFileSync(path.join(ds, "docs", d.file));
    const mime = detectMime(buf)?.mime ?? "application/octet-stream";
    const t0 = performance.now();
    const r = await textExtraction.extract(buf, mime);
    const totalMs = Math.round(performance.now() - t0);
    if (!d.scanned) digitalText.set(d.id, r.text);
    const source = manifest.scans.find((s) => s.id === d.id)?.source;
    const charErrorRate = source && digitalText.has(source) ? Math.round(cer(digitalText.get(source)!, r.text) * 1000) / 1000 : undefined;
    rows.push({ run, id: d.id, lang: d.language, mime, method: r.method, pages: r.pageCount, chars: r.text.length, parseMs: r.parseMs, ocrMs: r.ocrMs, totalMs, ocrConfidence: r.ocrConfidence, charErrorRate, warnings: r.warnings.length });
  }
}

console.table(rows.map((r) => ({ ...r, ocrConfidence: r.ocrConfidence ?? "", charErrorRate: r.charErrorRate ?? "" })));
const digital = rows.filter((r) => r.method === "DIGITAL").map((r) => r.parseMs as number);
const ocrRows = rows.filter((r) => r.method !== "DIGITAL").map((r) => r.ocrMs as number);
const summary = {
  digitalParseMs: { n: digital.length, p50: percentile(digital, 50), p95: percentile(digital, 95), max: Math.max(...digital) },
  ocrMs: { n: ocrRows.length, p50: percentile(ocrRows, 50), p95: percentile(ocrRows, 95), max: Math.max(...ocrRows) },
};
console.log(JSON.stringify(summary, null, 2));
const out = path.join(REPO_ROOT, "benchmarks/results", `phase2-text-${new Date().toISOString().slice(0, 16).replace(/[:T]/g, "-")}.json`);
fs.writeFileSync(
  out,
  JSON.stringify({ measuredAt: new Date().toISOString(), host: { platform: `${os.platform()} ${os.arch()}`, cpu: os.cpus()[0]?.model, memGB: Math.round(os.totalmem() / 2 ** 30) }, ocr: health.detail, runs, summary, rows }, null, 2),
);
console.log(`Saved ${path.relative(REPO_ROOT, out)}`);
