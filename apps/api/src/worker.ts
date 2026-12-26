/**
 * Background worker process (Phase 5). Runs three BullMQ workers on the local Redis:
 *
 *   gmail-poll  (scheduler, every IMAP_POLL_INTERVAL_SECONDS, concurrency 1)
 *       -> read-only Gmail poll -> new attachments stored as RECEIVED -> enqueue
 *   documents   (concurrency WORKER_CONCURRENCY, bounded retries + exponential backoff)
 *       -> DocumentPipeline: text/OCR -> AI -> validation -> NEEDS_REVIEW / UNSUPPORTED / FAILED
 *   recovery    (scheduler, every RECOVERY_INTERVAL_SECONDS, concurrency 1)
 *       -> re-queues stored-but-not-queued and interrupted documents
 *
 *   pnpm --filter @sdi/api worker
 */
import os from "node:os";
import type { Job } from "bullmq";
import { Queue, UnrecoverableError, Worker } from "bullmq";
import { buildQueueContainer } from "./container";
import { logger } from "./lib/logger";
import { sanitizeError } from "./lib/sanitize";
import { DOCUMENT_QUEUE, type DocumentJobData, POLL_QUEUE, QUEUE_PREFIX, RECOVERY_QUEUE, createRedis } from "./modules/queue/document-queue";

export const HEARTBEAT_PREFIX = "sdi:worker:";

const c = buildQueueContainer();
const { cfg, prisma, redis, pipeline, recovery, pollRunner, documentQueue } = c;
const workerId = `${os.hostname()}-${process.pid}`;
const startedAt = new Date().toISOString();
let lastJobAt: string | null = null;

// Each BullMQ Worker needs its own blocking connection.
const conn = () => createRedis(cfg.redisUrl);

// ------------------------------------------------------------------ document processing
const documentWorker = new Worker<DocumentJobData>(
  DOCUMENT_QUEUE,
  async (job: Job<DocumentJobData>) => {
    const maxAttempts = job.opts.attempts ?? 1;
    const finalAttempt = job.attemptsMade + 1 >= maxAttempts;
    const r = await pipeline.process(job.data.documentId, { finalAttempt, reclaimInterrupted: job.stalledCounter > 0 });
    lastJobAt = new Date().toISOString();
    logger.info({ documentId: job.data.documentId, attempt: job.attemptsMade + 1, status: r.status, totalMs: r.totalMs }, "Document job finished");
    if (r.status === "SKIPPED") return { skipped: r.reason };
    // Retryable (OCR/LLM down, timeout): throw so BullMQ retries with exponential backoff.
    if (r.status === "QUEUED") throw new Error(`Retryable failure: ${r.reason}`);
    // Non-retryable, or retries exhausted: fail the job without further attempts,
    // so it is listed under failed jobs; the document is already FAILED in PostgreSQL.
    if (r.status === "FAILED") throw new UnrecoverableError(r.reason ?? "Processing failed");
    return { status: r.status, totalMs: r.totalMs };
  },
  {
    connection: conn(),
    prefix: QUEUE_PREFIX,
    concurrency: cfg.queue.concurrency,
    lockDuration: 60_000, // renewed automatically every 30 s while the job runs
    stalledInterval: 30_000,
    maxStalledCount: 2, // worker died twice on the same document -> failed, not an endless loop
  },
);

// Last line of defence: a job that failed for an unexpected reason (e.g. database
// unavailable) must not leave the document QUEUED/PROCESSING forever.
documentWorker.on("failed", async (job, err) => {
  if (!job) return;
  const exhausted = err instanceof UnrecoverableError || job.attemptsMade >= (job.opts.attempts ?? 1);
  if (!exhausted) return;
  try {
    const moved = await prisma.document.updateMany({
      where: { id: job.data.documentId, status: { in: ["QUEUED", "PROCESSING", "RECEIVED"] } },
      data: { status: "FAILED", lastError: `Job failed after ${job.attemptsMade} attempt(s): ${sanitizeError(err)}`.slice(0, 500) },
    });
    if (moved.count) await prisma.auditEvent.create({ data: { entityType: "Document", entityId: job.data.documentId, action: "PROCESSING_FAILED", actor: "system:worker", details: { reason: sanitizeError(err), attempts: job.attemptsMade } } });
  } catch (e) {
    logger.error({ err: sanitizeError(e) }, "Could not record job failure");
  }
});

// ------------------------------------------------------------------ Gmail polling
const pollQueue = new Queue(POLL_QUEUE, { connection: redis, prefix: QUEUE_PREFIX });
const pollWorker = new Worker(
  POLL_QUEUE,
  async () => {
    const r = await pollRunner.run();
    const rec = await recovery.sweep(); // enqueue what the poll just stored (RECEIVED)
    return { status: r.status, error: r.error, enqueued: rec.receivedQueued };
  },
  { connection: conn(), prefix: QUEUE_PREFIX, concurrency: 1, lockDuration: 120_000 },
);

// ------------------------------------------------------------------ recovery
const recoveryQueue = new Queue(RECOVERY_QUEUE, { connection: redis, prefix: QUEUE_PREFIX });
const recoveryWorker = new Worker(RECOVERY_QUEUE, async () => recovery.sweep(), { connection: conn(), prefix: QUEUE_PREFIX, concurrency: 1 });

for (const w of [documentWorker, pollWorker, recoveryWorker]) {
  w.on("error", (err) => logger.error({ queue: w.name, err: sanitizeError(err) }, "Worker error"));
}

// ------------------------------------------------------------------ schedulers + heartbeat
const keep = { removeOnComplete: { count: 200 }, removeOnFail: { count: 200 }, attempts: 1 };
if (cfg.queue.pollingEnabled) {
  // Upsert = idempotent: restarting the worker does not create a second schedule.
  await pollQueue.upsertJobScheduler("gmail-poll-schedule", { every: cfg.imap.pollIntervalSeconds * 1000 }, { name: "poll", opts: keep });
} else {
  await pollQueue.removeJobScheduler("gmail-poll-schedule");
  logger.warn("POLLING_ENABLED=false: Gmail is not polled");
}
await recoveryQueue.upsertJobScheduler("recovery-schedule", { every: cfg.queue.recoveryIntervalMs }, { name: "recover", opts: keep });

async function heartbeat() {
  const counts = await documentQueue.counts();
  await redis.set(
    `${HEARTBEAT_PREFIX}${workerId}`,
    JSON.stringify({ workerId, pid: process.pid, startedAt, at: new Date().toISOString(), concurrency: cfg.queue.concurrency, pollingEnabled: cfg.queue.pollingEnabled, pollIntervalSeconds: cfg.imap.pollIntervalSeconds, lastJobAt, counts }),
    "EX",
    30,
  );
}
await heartbeat();
const hb = setInterval(() => heartbeat().catch((e) => logger.warn({ err: sanitizeError(e) }, "Heartbeat failed")), 10_000);

// Poll runs a previous (killed) worker never finished: record them as interrupted.
await prisma.pollRun.updateMany({ where: { finishedAt: null }, data: { finishedAt: new Date(), ok: false, error: "Interrupted: worker stopped during the poll" } });

// Startup recovery: anything left RECEIVED / orphaned by a previous run.
const rec = await recovery.sweep();
logger.info({ workerId, concurrency: cfg.queue.concurrency, pollEverySeconds: cfg.queue.pollingEnabled ? cfg.imap.pollIntervalSeconds : null, recovered: rec }, "Worker started");

// ------------------------------------------------------------------ shutdown
let stopping = false;
async function shutdown(signal: string) {
  if (stopping) return;
  stopping = true;
  logger.info({ signal }, "Worker stopping (waiting up to 20 s for the current job)");
  clearInterval(hb);
  const force = setTimeout(() => {
    logger.warn("Forced exit; an interrupted document will be recovered on next start");
    process.exit(1);
  }, 20_000);
  await Promise.allSettled([documentWorker.close(), pollWorker.close(), recoveryWorker.close()]);
  await redis.del(`${HEARTBEAT_PREFIX}${workerId}`).catch(() => undefined);
  await Promise.allSettled([pollQueue.close(), recoveryQueue.close(), documentQueue.close()]);
  await prisma.$disconnect();
  redis.disconnect();
  clearTimeout(force);
  process.exit(0);
}
process.on("SIGINT", () => void shutdown("SIGINT"));
process.on("SIGTERM", () => void shutdown("SIGTERM"));
