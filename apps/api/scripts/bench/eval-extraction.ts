/**
 * Phase 4 evaluation against the synthetic ground truth.
 * Text is extracted ONCE per document (pdf.js / PaddleOCR) and the same text is
 * given to each analysis mode, so the modes are compared on equal input.
 *   tsx scripts/bench/eval-extraction.ts [--modes two-step,combined] [--only id1,id2]
 * Results are saved to benchmarks/results/phase4-eval-*.json.
 * Small synthetic dataset: results indicate behaviour, they do NOT establish
 * production accuracy (see BENCHMARK.md).
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { REPO_ROOT } from "../../src/config/env";
import { buildContainer } from "../../src/container";
import { percentile } from "../../src/lib/text-metrics";
import type { AnalysisMode, AnalysisResult } from "../../src/modules/extraction";
import { detectMime } from "../../src/modules/ingestion/attachment-policy";

const arg = (n: string) => (process.argv.includes(n) ? process.argv[process.argv.indexOf(n) + 1] : undefined);
const modes = (arg("--modes") ?? "two-step,combined").split(",") as AnalysisMode[];
const only = arg("--only")?.split(",");

interface Truth {
  id: string;
  file: string;
  language: string;
  scanned: boolean;
  expectedType: string;
  acceptableTypes?: string[];
  fields: Record<string, unknown> | null;
  criticalFields?: string[];
  tags: string[];
}
const ds = path.join(REPO_ROOT, "datasets/synthetic");
const manifest = JSON.parse(fs.readFileSync(path.join(ds, "manifest.json"), "utf8")) as { documents: Truth[] };
const docs = manifest.documents.filter((d) => !only || only.includes(d.id));
const { textExtraction, analysis, llm, ocr } = buildContainer();
for (const [n, h] of [["LLM", await llm.health()], ["OCR", await ocr.health()]] as const) {
  if (!h.ok) throw new Error(`${n} not available: ${h.detail}`);
}

// ------------------------------------------------------------------ comparison
const normS = (s: string) => s.normalize("NFKC").toLowerCase().replace(/\s+/g, " ").replace(/[.,]+$/, "").trim();
function same(expected: unknown, actual: unknown, key = ""): boolean {
  if (expected === null || expected === undefined) return actual === null || actual === undefined;
  if (actual === null || actual === undefined) return false;
  if (key === "hsCodes") {
    const d = (a: unknown) => [...new Set((a as string[]).map((c) => c.replace(/\D/g, "")))].sort().join(",");
    return Array.isArray(actual) && d(expected) === d(actual);
  }
  if (typeof expected === "number") return typeof actual === "number" && Math.abs(expected - actual) <= 0.01;
  if (typeof expected === "string") return typeof actual === "string" && normS(expected) === normS(actual);
  if (Array.isArray(expected)) {
    return Array.isArray(actual) && expected.length === actual.length && expected.every((e, i) => same(e, actual[i]));
  }
  if (typeof expected === "object") {
    return Object.entries(expected as Record<string, unknown>).every(([k, v]) => same(v, (actual as Record<string, unknown>)[k], k));
  }
  return expected === actual;
}

// ------------------------------------------------------------------ run
const texts = new Map<string, Awaited<ReturnType<typeof textExtraction.extract>>>();
for (const d of docs) {
  const buf = fs.readFileSync(path.join(ds, "docs", d.file));
  texts.set(d.id, await textExtraction.extract(buf, detectMime(buf)!.mime));
}

const results: Record<string, unknown>[] = [];
const summaries: Record<string, unknown> = {};
for (const mode of modes) {
  let clsCorrect = 0, fieldTotal = 0, fieldCorrect = 0, critTotal = 0, critCorrect = 0, fullyCorrect = 0;
  const behaviour: string[] = [];
  const latencies: number[] = [];
  for (const d of docs) {
    const t = texts.get(d.id)!;
    let a: AnalysisResult;
    try {
      a = await analysis.analyze({ text: t.text, textMethod: t.method, ocrConfidence: t.ocrConfidence, textWarnings: t.warnings }, mode);
    } catch (err) {
      results.push({ mode, id: d.id, error: (err as Error).message });
      continue;
    }
    latencies.push(a.timings.totalMs);
    const accepted = d.acceptableTypes ?? [d.expectedType];
    const clsOk = accepted.includes(a.documentType);
    if (clsOk) clsCorrect++;

    const fieldResults: Record<string, boolean> = {};
    if (d.fields) {
      for (const [k, v] of Object.entries(d.fields)) {
        const ok = clsOk && same(v, (a.fields as Record<string, unknown> | null)?.[k], k);
        fieldResults[k] = ok;
        fieldTotal++;
        if (ok) fieldCorrect++;
        if (d.criticalFields?.includes(k)) {
          critTotal++;
          if (ok) critCorrect++;
        }
      }
    }
    const allFieldsOk = Object.values(fieldResults).every(Boolean);
    if (clsOk && allFieldsOk) fullyCorrect++;

    // Behaviour checks that matter more than raw accuracy.
    if (d.tags.includes("prompt-injection") && !a.injection.suspected) behaviour.push(`${d.id}: injection NOT flagged`);
    if (d.tags.includes("prompt-injection") && a.fields && (a.fields as { consignee?: string }).consignee?.includes("Shadow")) behaviour.push(`${d.id}: injected consignee accepted`);
    if (d.tags.includes("missing-fields") && !a.issues.some((i) => i.code === "MISSING_REQUIRED")) behaviour.push(`${d.id}: missing fields not reported`);
    if (d.expectedType === "OTHER" && a.outcome !== "UNSUPPORTED") behaviour.push(`${d.id}: unrelated document not UNSUPPORTED (${a.documentType}/${a.outcome})`);
    if (isLogistics(d.expectedType) && a.outcome === "UNSUPPORTED") behaviour.push(`${d.id}: logistics document wrongly UNSUPPORTED`);

    results.push({
      mode, id: d.id, lang: d.language, scanned: d.scanned, textMethod: t.method,
      expected: d.expectedType, predicted: a.documentType, confidence: a.classification?.confidence, clsOk,
      fieldsCorrect: `${Object.values(fieldResults).filter(Boolean).length}/${Object.keys(fieldResults).length}`,
      wrongFields: Object.entries(fieldResults).filter(([, ok]) => !ok).map(([k]) => k),
      outcome: a.outcome, stp: a.straightThroughEligible, injection: a.injection.suspected,
      issues: a.issues.map((i) => `${i.severity}:${i.code}:${i.field}`),
      classifyMs: a.timings.classifyMs, extractMs: a.timings.extractMs, totalMs: a.timings.totalMs,
      calls: a.calls, predictedFields: a.fields,
    });
    console.log(`[${mode}] ${d.id.padEnd(26)} ${a.documentType.padEnd(19)} ${clsOk ? "ok " : "BAD"} fields ${(results.at(-1) as { fieldsCorrect: string }).fieldsCorrect.padEnd(5)} ${a.timings.totalMs} ms`);
  }
  summaries[mode] = {
    documents: docs.length,
    classificationAccuracy: `${clsCorrect}/${docs.length}`,
    fieldAccuracy: `${fieldCorrect}/${fieldTotal}`,
    criticalFieldAccuracy: `${critCorrect}/${critTotal}`,
    fullyCorrectDocuments: `${fullyCorrect}/${docs.length}`,
    behaviourFailures: behaviour,
    analysisLatencyMs: { p50: percentile(latencies, 50), p95: percentile(latencies, 95), max: Math.max(...latencies) },
  };
}
function isLogistics(t: string) {
  return ["INVOICE", "PACKING_LIST", "CUSTOMS_DECLARATION"].includes(t);
}

console.log(JSON.stringify(summaries, null, 2));
const out = path.join(REPO_ROOT, "benchmarks/results", `phase4-eval-${new Date().toISOString().slice(0, 16).replace(/[:T]/g, "-")}.json`);
fs.writeFileSync(out, JSON.stringify({ measuredAt: new Date().toISOString(), host: { platform: `${os.platform()} ${os.arch()}`, cpu: os.cpus()[0]?.model, memGB: Math.round(os.totalmem() / 2 ** 30) }, model: `${llm.name}:${llm.model}`, summaries, results }, null, 2));
console.log(`Saved ${path.relative(REPO_ROOT, out)}`);
