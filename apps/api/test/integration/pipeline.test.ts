import crypto from "node:crypto";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { disconnectPrisma, getPrisma } from "../../src/lib/prisma";
import { LlmUnavailableError } from "../../src/modules/ai";
import type { AnalysisService } from "../../src/modules/extraction";
import { DocumentPipeline } from "../../src/modules/pipeline/document-pipeline";
import { LocalDocumentStorage } from "../../src/modules/storage/local-storage";
import type { TextExtractionService } from "../../src/modules/text-extraction";

// Real PostgreSQL (project container), fake text/AI so the test is fast and deterministic.
const prisma = getPrisma();
let dir: string;
let storage: LocalDocumentStorage;
const created: string[] = [];

const fakeText = (counter: { calls: number }) =>
  ({ extract: async () => (counter.calls++, { method: "DIGITAL", pageCount: 1, text: "COMMERCIAL INVOICE test", pages: [], parseMs: 1, ocrMs: 0, warnings: [] }) }) as unknown as TextExtractionService;
const fakeAnalysis = (behaviour: "ok" | "down", counter = { calls: 0 }) =>
  ({
    analyze: async () => {
      counter.calls++;
      await new Promise((r) => setTimeout(r, 50));
      if (behaviour === "down") throw new LlmUnavailableError("down");
      return { mode: "two-step", promptVersion: "t", model: "fake", documentType: "INVOICE", classification: null, fields: null, issues: [], reviewReasons: [], injection: { suspected: false, patterns: [], flaggedByModel: false }, outcome: "NEEDS_REVIEW", straightThroughEligible: false, timings: { classifyMs: 1, extractMs: 1, totalMs: 2 }, calls: [] };
    },
  }) as unknown as AnalysisService;

async function newDoc() {
  const content = Buffer.from(`%PDF-1.7 pipeline-test ${crypto.randomUUID()}`);
  const sha256 = crypto.createHash("sha256").update(content).digest("hex");
  const s = await storage.putContentAddressed(content, sha256, "pdf");
  const d = await prisma.document.create({ data: { sha256, storageKey: s.key, originalFilename: "test.pdf", mimeType: "application/pdf", sizeBytes: content.length, source: "UPLOAD" } });
  created.push(d.id);
  return d.id;
}

beforeAll(async () => {
  dir = await fs.mkdtemp(path.join(os.tmpdir(), "sdi-pipeline-"));
  storage = new LocalDocumentStorage(dir);
});
afterAll(async () => {
  await prisma.auditEvent.deleteMany({ where: { entityId: { in: created } } });
  await prisma.document.deleteMany({ where: { id: { in: created } } });
  await disconnectPrisma();
  await fs.rm(dir, { recursive: true });
});

describe("DocumentPipeline idempotency (PostgreSQL)", () => {
  it("two workers processing the same document at once: exactly one does the work", async () => {
    const id = await newDoc();
    const analysisCalls = { calls: 0 };
    const p = new DocumentPipeline(prisma, storage, fakeText({ calls: 0 }), fakeAnalysis("ok", analysisCalls));
    const results = await Promise.all([p.process(id), p.process(id), p.process(id)]);
    expect(results.filter((r) => r.status === "NEEDS_REVIEW")).toHaveLength(1);
    expect(results.filter((r) => r.status === "SKIPPED")).toHaveLength(2);
    expect(analysisCalls.calls).toBe(1);
    expect(await prisma.extraction.count({ where: { documentId: id } })).toBe(1);
  });
  it("an already processed document is skipped", async () => {
    const id = await newDoc();
    const p = new DocumentPipeline(prisma, storage, fakeText({ calls: 0 }), fakeAnalysis("ok"));
    await p.process(id);
    expect((await p.process(id)).status).toBe("SKIPPED");
  });
  it("AI unavailable: back to QUEUED with a reason; retry reuses the stored text", async () => {
    const id = await newDoc();
    const textCalls = { calls: 0 };
    const first = await new DocumentPipeline(prisma, storage, fakeText(textCalls), fakeAnalysis("down")).process(id);
    expect(first).toMatchObject({ status: "QUEUED", retryable: true });
    expect((await prisma.document.findUniqueOrThrow({ where: { id } })).lastError).toMatch(/LlmUnavailableError/);
    const second = await new DocumentPipeline(prisma, storage, fakeText(textCalls), fakeAnalysis("ok")).process(id);
    expect(second.status).toBe("NEEDS_REVIEW");
    expect(second.textMs?.reused).toBe(true);
    expect(textCalls.calls).toBe(1); // OCR/text extraction not repeated
  });
  it("retryable error on the FINAL queue attempt -> FAILED (bounded retries)", async () => {
    const id = await newDoc();
    const r = await new DocumentPipeline(prisma, storage, fakeText({ calls: 0 }), fakeAnalysis("down")).process(id, { finalAttempt: true });
    expect(r).toMatchObject({ status: "FAILED", retryable: false });
    expect((await prisma.document.findUniqueOrThrow({ where: { id } })).lastError).toMatch(/Gave up after retries/);
  });
  it("interrupted document stuck in PROCESSING: only a re-delivered (stalled) job may re-claim it", async () => {
    const id = await newDoc();
    await prisma.document.update({ where: { id }, data: { status: "PROCESSING", processingStartedAt: new Date(Date.now() - 600_000) } });
    const p = new DocumentPipeline(prisma, storage, fakeText({ calls: 0 }), fakeAnalysis("ok"));
    expect((await p.process(id)).status).toBe("SKIPPED");
    expect((await p.process(id, { reclaimInterrupted: true })).status).toBe("NEEDS_REVIEW");
    expect((await prisma.document.findUniqueOrThrow({ where: { id } })).attempts).toBe(1);
  });
  it("records queue wait time from queuedAt", async () => {
    const id = await newDoc();
    await prisma.document.update({ where: { id }, data: { status: "QUEUED", queuedAt: new Date(Date.now() - 5000) } });
    await new DocumentPipeline(prisma, storage, fakeText({ calls: 0 }), fakeAnalysis("ok")).process(id);
    const d = await prisma.document.findUniqueOrThrow({ where: { id } });
    expect(d.queueWaitMs).toBeGreaterThanOrEqual(5000);
    expect(d.processingMs).toBeGreaterThan(0);
  });
  it("non-retryable error (e.g. encrypted PDF) -> FAILED with sanitised reason", async () => {
    const id = await newDoc();
    const broken = { extract: async () => { throw Object.assign(new Error("PDF is password-protected"), { name: "PdfRejectedError" }); } } as unknown as TextExtractionService;
    const r = await new DocumentPipeline(prisma, storage, broken, fakeAnalysis("ok")).process(id);
    expect(r).toMatchObject({ status: "FAILED", retryable: false });
  });
});
