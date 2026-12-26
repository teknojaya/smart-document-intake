import type { PrismaClient } from "../../generated/prisma/client";
import { logger } from "../../lib/logger";
import type { DocumentQueue } from "./document-queue";
import { jobIdFor } from "./document-queue";

export interface RecoveryResult {
  receivedQueued: number;
  orphanedQueuedRequeued: number;
  interruptedRequeued: number;
}

/**
 * Self-healing sweep (runs after every Gmail poll, on a timer, and at worker start):
 * 1. RECEIVED documents: stored (file + row) but never submitted to the queue,
 *    e.g. the process stopped between ingestion and enqueue -> enqueue.
 * 2. QUEUED documents without a pending BullMQ job (Redis lost the job, or a crash
 *    between the DB update and queue.add) -> add the job again.
 * 3. PROCESSING documents whose job is no longer running and that started more than
 *    `staleMs` ago (worker killed mid-document) -> back to QUEUED and re-run.
 *    Text extraction already saved is reused, so OCR is not repeated.
 * Every step is idempotent: running it twice, or concurrently with a worker, cannot
 * process a document twice, because the pipeline claim is an atomic UPDATE.
 */
export class RecoveryService {
  constructor(
    private readonly prisma: PrismaClient,
    private readonly queue: DocumentQueue,
    private readonly staleMs: number,
  ) {}

  async sweep(): Promise<RecoveryResult> {
    const r: RecoveryResult = { receivedQueued: 0, orphanedQueuedRequeued: 0, interruptedRequeued: 0 };

    const received = await this.prisma.document.findMany({ where: { status: "RECEIVED" }, select: { id: true }, orderBy: { createdAt: "asc" }, take: 500 });
    for (const d of received) if ((await this.queue.enqueue(d.id)) === "queued") r.receivedQueued++;

    const graceMs = 30_000; // ignore rows that were queued a moment ago (job being added)
    const queued = await this.prisma.document.findMany({ where: { status: "QUEUED", queuedAt: { lt: new Date(Date.now() - graceMs) } }, select: { id: true }, take: 500 });
    for (const d of queued) {
      if (await this.queue.hasPendingJob(d.id)) continue;
      if ((await this.queue.enqueue(d.id)) === "queued") r.orphanedQueuedRequeued++;
    }

    const stale = await this.prisma.document.findMany({ where: { status: "PROCESSING", processingStartedAt: { lt: new Date(Date.now() - this.staleMs) } }, select: { id: true }, take: 100 });
    for (const d of stale) {
      // A stalled BullMQ job is moved back to "waiting" (not "active"), so this also
      // catches documents whose worker died; a live worker keeps its job "active".
      const job = await this.queue.queue.getJob(jobIdFor(d.id));
      if (job && (await job.getState()) === "active") continue;
      const moved = await this.prisma.document.updateMany({ where: { id: d.id, status: "PROCESSING" }, data: { status: "QUEUED", lastError: "Processing was interrupted; re-queued by recovery" } });
      if (moved.count === 0) continue;
      await this.prisma.auditEvent.create({ data: { entityType: "Document", entityId: d.id, action: "PROCESSING_RECOVERED", actor: "system:recovery", details: { reason: "stale PROCESSING without an active job" } } });
      if (!(await this.queue.hasPendingJob(d.id))) await this.queue.enqueue(d.id);
      r.interruptedRequeued++;
    }

    if (r.receivedQueued || r.orphanedQueuedRequeued || r.interruptedRequeued) logger.info(r, "Recovery sweep re-queued documents");
    return r;
  }
}
