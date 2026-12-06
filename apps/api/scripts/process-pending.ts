/**
 * Processes every RECEIVED document once, in order (Phase 5 replaces this loop
 * with BullMQ workers). Prints per-document outcome and timings.
 *   tsx scripts/process-pending.ts [--limit N]
 */
import { buildContainer } from "../src/container";
import { disconnectPrisma } from "../src/lib/prisma";

const limit = Number(process.argv[process.argv.indexOf("--limit") + 1]) || 100;
const { prisma, pipeline, llm, ocr } = buildContainer();
for (const [name, h] of [["LLM", await llm.health()], ["OCR", await ocr.health()]] as const) console.log(`${name}: ${h.ok ? "ok" : "NOT OK"} (${h.detail})`);

const docs = await prisma.document.findMany({ where: { status: "RECEIVED" }, orderBy: { createdAt: "asc" }, take: limit });
const rows = [];
for (const d of docs) {
  const r = await pipeline.process(d.id);
  rows.push({
    doc: d.originalFilename.slice(0, 34),
    status: r.status,
    type: r.analysis?.documentType ?? "",
    parseMs: r.textMs?.parseMs ?? "",
    ocrMs: r.textMs?.ocrMs ?? "",
    classifyMs: r.analysis?.timings.classifyMs ?? "",
    extractMs: r.analysis?.timings.extractMs ?? "",
    totalMs: r.totalMs,
    errors: r.analysis?.issues.filter((i) => i.severity === "error").length ?? "",
    stp: r.analysis?.straightThroughEligible ?? "",
    note: (r.reason ?? r.analysis?.reviewReasons.join(" | ") ?? "").slice(0, 70),
  });
}
console.table(rows);
await disconnectPrisma();
