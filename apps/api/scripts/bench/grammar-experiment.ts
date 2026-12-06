/** Diagnostic (2026-12-06): does grammar-constrained decoding slow down when the schema asks for Japanese free text? Runs one Japanese document with 3 schema variants. */
import fs from "node:fs";
import path from "node:path";
import { z } from "zod";
import { REPO_ROOT } from "../../src/config/env";
import { CLASSIFY_SYSTEM, wrapDocument } from "../../src/modules/extraction";
import { toJsonSchema } from "../../src/modules/ai";
import { extractPdfText } from "../../src/modules/text-extraction";

const text = (await extractPdfText(fs.readFileSync(path.join(REPO_ROOT, "datasets/synthetic/docs/ja-invoice-001.pdf")), { maxPages: 2, timeoutMs: 10000 })).pages[0]!.text;
const base = { documentType: z.enum(["INVOICE", "PACKING_LIST", "CUSTOMS_DECLARATION", "OTHER", "UNKNOWN"]), confidence: z.enum(["high", "medium", "low"]), language: z.enum(["en", "ja", "mixed", "other"]), containsInstructionsToAI: z.boolean() };
const variants: [string, z.ZodType | null][] = [
  ["A: no schema (plain JSON mode)", null],
  ["B: schema WITHOUT evidence", z.object(base)],
  ["C: schema WITH evidence array", z.object({ evidence: z.array(z.string()).max(5), ...base })],
];
for (const [name, schema] of variants) {
  const t0 = performance.now();
  const res = await fetch("http://127.0.0.1:11534/api/chat", {
    method: "POST",
    signal: AbortSignal.timeout(120_000),
    body: JSON.stringify({ model: "qwen2.5:7b", stream: false, keep_alive: "30m", format: schema ? toJsonSchema(schema) : "json", options: { temperature: 0, seed: 42, num_ctx: 8192, num_predict: 300 }, messages: [{ role: "system", content: CLASSIFY_SYSTEM }, { role: "user", content: wrapDocument(text, "PDF text extraction") }] }),
  }).catch((e) => ({ error: (e as Error).name }));
  if ("error" in res) { console.log(`${name}: ${res.error} after ${Math.round(performance.now() - t0)} ms`); continue; }
  const d = (await res.json()) as { message: { content: string }; eval_count: number; eval_duration: number; prompt_eval_count: number };
  console.log(`${name}: ${Math.round(performance.now() - t0)} ms, ${d.eval_count} output tokens, ${(d.eval_count / (d.eval_duration / 1e9)).toFixed(1)} tok/s\n   ${d.message.content.replace(/\s+/g, " ").slice(0, 200)}`);
}
