/**
 * Phase 3 measurement: cold vs warm inference latency of the local model.
 * 1. Unload the model (keep_alive=0) so the next call must load weights (cold).
 * 2. One cold classification call, then N warm calls, English and Japanese text.
 * Reports wall-clock latency plus Ollama's own load / prefill / decode timings,
 * token counts and decode speed (tokens/s).
 *   tsx scripts/bench/llm-latency.ts [--warm 3]
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { REPO_ROOT } from "../../src/config/env";
import { buildContainer } from "../../src/container";
import { percentile } from "../../src/lib/text-metrics";
import { CLASSIFY_SYSTEM, ClassificationSchema, wrapDocument } from "../../src/modules/extraction";
import { extractPdfText } from "../../src/modules/text-extraction";

const warmRuns = Number(process.argv[process.argv.indexOf("--warm") + 1]) || 3;
const { cfg, llm } = buildContainer();
const docs = ["en-invoice-001", "ja-invoice-001"];
const texts = await Promise.all(
  docs.map(async (id) => (await extractPdfText(fs.readFileSync(path.join(REPO_ROOT, "datasets/synthetic/docs", `${id}.pdf`)), { maxPages: 5, timeoutMs: 10_000 })).pages[0]!.text),
);

// Unload so the first call is a genuine cold start.
await fetch(new URL("/api/generate", cfg.llm.baseUrl), { method: "POST", body: JSON.stringify({ model: cfg.llm.model, keep_alive: 0 }) });
await new Promise((r) => setTimeout(r, 2000));

const rows: Record<string, unknown>[] = [];
const call = async (label: string, i: number) => {
  const r = await llm.generateStructured({ task: "classify", system: CLASSIFY_SYSTEM, user: wrapDocument(texts[i]!, "PDF text extraction"), schema: ClassificationSchema, schemaName: "classification", maxOutputTokens: 300 });
  const u = r.usage;
  rows.push({ run: label, doc: docs[i], type: r.data.documentType, latencyMs: r.latencyMs, loadMs: u.loadMs, prefillMs: u.promptEvalMs, decodeMs: u.evalMs, promptTokens: u.promptTokens, outputTokens: u.completionTokens, decodeTokPerSec: u.evalMs ? Math.round(((u.completionTokens ?? 0) / u.evalMs) * 1000 * 10) / 10 : undefined, prefillTokPerSec: u.promptEvalMs ? Math.round(((u.promptTokens ?? 0) / u.promptEvalMs) * 1000) : undefined });
};
await call("cold", 0);
for (let w = 1; w <= warmRuns; w++) for (let i = 0; i < docs.length; i++) await call(`warm${w}`, i);
console.table(rows);
const warm = rows.filter((r) => r.run !== "cold");
const summary = {
  coldLatencyMs: rows[0]!.latencyMs,
  coldLoadMs: rows[0]!.loadMs,
  warmLatencyMs: { n: warm.length, p50: percentile(warm.map((r) => r.latencyMs as number), 50), p95: percentile(warm.map((r) => r.latencyMs as number), 95) },
  warmDecodeTokPerSec: percentile(warm.map((r) => r.decodeTokPerSec as number), 50),
  warmPrefillTokPerSec: percentile(warm.map((r) => r.prefillTokPerSec as number), 50),
};
console.log(JSON.stringify(summary, null, 2));
const ps = await (await fetch(new URL("/api/ps", cfg.llm.baseUrl))).json();
const out = path.join(REPO_ROOT, "benchmarks/results", `phase3-llm-latency-${new Date().toISOString().slice(0, 16).replace(/[:T]/g, "-")}.json`);
fs.writeFileSync(out, JSON.stringify({ measuredAt: new Date().toISOString(), host: { platform: `${os.platform()} ${os.arch()}`, cpu: os.cpus()[0]?.model, memGB: Math.round(os.totalmem() / 2 ** 30) }, model: cfg.llm.model, ollamaPs: ps, summary, rows }, null, 2));
console.log(`Saved ${path.relative(REPO_ROOT, out)}`);
