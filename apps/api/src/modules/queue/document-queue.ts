import { Queue } from "bullmq";
import { Redis } from "ioredis";
import type { PrismaClient } from "../../generated/prisma/client";

/** All BullMQ keys live under this prefix in the project's own Redis (port 56379). */
export const QUEUE_PREFIX = "sdi";
export const DOCUMENT_QUEUE = "documents";
export const POLL_QUEUE = "gmail-poll";
export const RECOVERY_QUEUE = "recovery";

export interface DocumentJobData {
  documentId: string;
}

/** BullMQ needs maxRetriesPerRequest=null for blocking worker connections. */
export function createRedis(url: string): Redis {
  return new Redis(url, { maxRetriesPerRequest: null, enableReadyCheck: true, lazyConnect: false });
}

/** Custom job ids may not contain ":" in BullMQ; the document UUID makes it unique. */
export const jobIdFor = (documentId: string) => `doc-${documentId}`;

const PENDING_STATES = new Set(["waiting", "delayed", "active", "prioritized", "waiting-children"]);

export type EnqueueResult = "queued" | "already-queued" | "not-eligible";

/**
 * Submits documents to the processing queue. Idempotent:
 * - one BullMQ job per document (jobId = document id), so a document cannot be
 *   queued twice while a job for it is waiting or running;
 * - the database status is set to QUEUED *before* the job is added, so a crash in
 *   between leaves a QUEUED row without a job, which the recovery sweep finds;
 * - the pipeline's atomic claim (QUEUED -> PROCESSING) is the final guard: even a
 *   duplicate job cannot process the same document twice concurrently.
 */
export class DocumentQueue {
  readonly queue: Queue<DocumentJobData>;

  constructor(
    private readonly prisma: PrismaClient,
    connection: Redis,
    private readonly opts: { attempts: number; backoffMs: number; prefix?: string },
  ) {
    this.queue = new Queue<DocumentJobData>(DOCUMENT_QUEUE, {
      connection,
      prefix: opts.prefix ?? QUEUE_PREFIX,
      defaultJobOptions: {
        attempts: opts.attempts,
        backoff: { type: "exponential", delay: opts.backoffMs, jitter: 0.2 },
        removeOnComplete: { age: 24 * 3600, count: 1000 },
        removeOnFail: { age: 7 * 24 * 3600, count: 1000 },
      },
    });
  }

  /** Returns true if a job for this document is waiting, delayed or running. */
  async hasPendingJob(documentId: string): Promise<boolean> {
    const job = await this.queue.getJob(jobIdFor(documentId));
    if (!job) return false;
    return PENDING_STATES.has(await job.getState());
  }

  /**
   * Queue a document that is RECEIVED / QUEUED (or FAILED/NEEDS_REVIEW/UNSUPPORTED
   * when `fromStatuses` allows it, e.g. a reviewer-triggered retry).
   */
  async enqueue(documentId: string, fromStatuses: string[] = ["RECEIVED", "QUEUED"]): Promise<EnqueueResult> {
    const id = jobIdFor(documentId);
    const existing = await this.queue.getJob(id);
    if (existing) {
      if (PENDING_STATES.has(await existing.getState())) return "already-queued";
      await existing.remove(); // finished job with the same id: make room for a new run
    }
    const moved = await this.prisma.document.updateMany({
      where: { id: documentId, status: { in: fromStatuses as never } },
      data: { status: "QUEUED", queuedAt: new Date(), lastError: null },
    });
    if (moved.count === 0) return "not-eligible";
    await this.queue.add("process", { documentId }, { jobId: id });
    return "queued";
  }

  async counts() {
    return this.queue.getJobCounts("waiting", "active", "delayed", "failed", "completed", "prioritized");
  }

  async failedJobs(limit = 50) {
    const jobs = await this.queue.getFailed(0, limit - 1);
    return jobs.map((j) => ({
      jobId: j.id,
      documentId: j.data.documentId,
      attemptsMade: j.attemptsMade,
      failedReason: (j.failedReason ?? "").slice(0, 300),
      finishedOn: j.finishedOn ? new Date(j.finishedOn).toISOString() : null,
    }));
  }

  close() {
    return this.queue.close();
  }
}
