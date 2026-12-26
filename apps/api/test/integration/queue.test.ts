import crypto from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { getConfig } from "../../src/config/env";
import { disconnectPrisma, getPrisma } from "../../src/lib/prisma";
import { DocumentQueue, createRedis, jobIdFor } from "../../src/modules/queue/document-queue";
import { RecoveryService } from "../../src/modules/queue/recovery";

// Real PostgreSQL + Redis (project containers). A unique BullMQ prefix keeps these
// jobs away from the real "sdi" queue the worker consumes.
const prisma = getPrisma();
const redis = createRedis(getConfig().redisUrl);
const prefix = `sdi-test-${crypto.randomBytes(4).toString("hex")}`;
const queue = new DocumentQueue(prisma, redis, { attempts: 3, backoffMs: 1000, prefix });
const recovery = new RecoveryService(prisma, queue, 60_000);
const created: string[] = [];

async function newDoc(data: Record<string, unknown> = {}) {
  const sha256 = crypto.randomBytes(32).toString("hex");
  const d = await prisma.document.create({ data: { sha256, storageKey: `test/${sha256}`, originalFilename: "t.pdf", mimeType: "application/pdf", sizeBytes: 1, source: "UPLOAD", ...data } });
  created.push(d.id);
  return d.id;
}

beforeAll(async () => {
  // Other (real) documents must not be touched by the sweep in this test DB: there are none
  // outside RECEIVED/QUEUED/PROCESSING here, but guard anyway.
  expect(await prisma.document.count({ where: { status: { in: ["RECEIVED", "QUEUED", "PROCESSING"] }, NOT: { id: { in: created } } } })).toBe(0);
});
afterAll(async () => {
  await prisma.auditEvent.deleteMany({ where: { entityId: { in: created } } });
  await prisma.document.deleteMany({ where: { id: { in: created } } });
  await queue.queue.obliterate({ force: true });
  await queue.close();
  redis.disconnect();
  await disconnectPrisma();
});

describe("DocumentQueue + recovery (Redis + PostgreSQL)", () => {
  it("enqueue is idempotent: one job per document, status QUEUED with queuedAt", async () => {
    const id = await newDoc();
    const results = await Promise.all([queue.enqueue(id), queue.enqueue(id)]);
    expect(results.filter((r) => r === "queued").length).toBeGreaterThanOrEqual(1);
    expect(await queue.enqueue(id)).toBe("already-queued");
    expect((await queue.queue.getWaiting()).filter((j) => j.data.documentId === id)).toHaveLength(1);
    const d = await prisma.document.findUniqueOrThrow({ where: { id } });
    expect(d.status).toBe("QUEUED");
    expect(d.queuedAt).not.toBeNull();
  });
  it("documents in a final state are not queued unless explicitly allowed (retry)", async () => {
    const id = await newDoc({ status: "FAILED" });
    expect(await queue.enqueue(id)).toBe("not-eligible");
    expect(await queue.enqueue(id, ["FAILED"])).toBe("queued");
  });
  it("recovery: RECEIVED (stored but never queued) is enqueued", async () => {
    const id = await newDoc({ status: "RECEIVED" });
    const r = await recovery.sweep();
    expect(r.receivedQueued).toBeGreaterThanOrEqual(1);
    expect(await queue.hasPendingJob(id)).toBe(true);
  });
  it("recovery: QUEUED row whose job was lost (crash between DB update and queue.add) is re-queued", async () => {
    const id = await newDoc({ status: "QUEUED", queuedAt: new Date(Date.now() - 120_000) });
    expect(await queue.hasPendingJob(id)).toBe(false);
    const r = await recovery.sweep();
    expect(r.orphanedQueuedRequeued).toBeGreaterThanOrEqual(1);
    expect(await queue.hasPendingJob(id)).toBe(true);
  });
  it("recovery: PROCESSING for longer than the stale limit without an active job is re-queued", async () => {
    const id = await newDoc({ status: "PROCESSING", processingStartedAt: new Date(Date.now() - 10 * 60_000) });
    const r = await recovery.sweep();
    expect(r.interruptedRequeued).toBe(1);
    expect((await prisma.document.findUniqueOrThrow({ where: { id } })).status).toBe("QUEUED");
    expect(await queue.queue.getJob(jobIdFor(id))).toBeTruthy();
  });
  it("recovery: recently started PROCESSING is left alone", async () => {
    const id = await newDoc({ status: "PROCESSING", processingStartedAt: new Date() });
    await recovery.sweep();
    expect((await prisma.document.findUniqueOrThrow({ where: { id } })).status).toBe("PROCESSING");
  });
});
