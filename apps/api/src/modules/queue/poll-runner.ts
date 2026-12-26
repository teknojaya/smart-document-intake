import type { Redis } from "ioredis";
import type { PrismaClient } from "../../generated/prisma/client";
import { logger } from "../../lib/logger";
import { sanitizeError } from "../../lib/sanitize";
import type { IngestionService, PollSummary } from "../ingestion";
import { ImapAuthError, MailboxUnavailableError } from "../ingestion";

export const POLL_PAUSED_KEY = "sdi:poll:paused";

export interface PollPause {
  reason: string;
  at: string;
}

export async function getPollPause(redis: Redis): Promise<PollPause | null> {
  const raw = await redis.get(POLL_PAUSED_KEY);
  return raw ? (JSON.parse(raw) as PollPause) : null;
}

export async function resumePolling(redis: Redis): Promise<void> {
  await redis.del(POLL_PAUSED_KEY);
}

/**
 * Runs one Gmail poll for the scheduler and records it as a PollRun row.
 * - Non-retryable failures (wrong App Password, label missing) PAUSE polling:
 *   retrying a bad password every 30 s could get the account locked. A person
 *   fixes .env / the label and presses "Resume polling" in the portal.
 * - Transient failures are recorded; the next scheduled poll (30 s) tries again.
 * - Overlap protection is layered: the scheduler's queue runs with concurrency 1,
 *   and IngestionService also takes a PostgreSQL lease (works across processes).
 */
export class PollRunner {
  constructor(
    private readonly prisma: PrismaClient,
    private readonly redis: Redis,
    private readonly ingestion: IngestionService,
  ) {}

  async run(): Promise<{ status: "ok" | "skipped" | "paused" | "failed"; summary?: PollSummary; error?: string }> {
    const pause = await getPollPause(this.redis);
    if (pause) return { status: "paused", error: pause.reason };

    const run = await this.prisma.pollRun.create({ data: {} });
    const started = Date.now();
    try {
      const summary = await this.ingestion.pollOnce();
      const fresh = summary.results.filter((m) => m.status !== "ALREADY_PROCESSED" && m.status !== "SKIPPED_SUBJECT");
      const documents = summary.results.flatMap((m) => m.attachments).filter((a) => a.outcome === "REGISTERED").length;
      await this.prisma.pollRun.update({
        where: { id: run.id },
        data: { finishedAt: new Date(), ok: !summary.skipped, skipped: summary.skipped ?? null, candidates: summary.candidates, newEmails: fresh.length, documents, durationMs: Date.now() - started },
      });
      if (fresh.length) logger.info({ newEmails: fresh.length, documents }, "Gmail poll found new messages");
      return { status: summary.skipped ? "skipped" : "ok", summary };
    } catch (err) {
      const reason = sanitizeError(err);
      await this.prisma.pollRun.update({ where: { id: run.id }, data: { finishedAt: new Date(), ok: false, error: reason, durationMs: Date.now() - started } });
      const mustPause = err instanceof ImapAuthError || (err instanceof MailboxUnavailableError && !err.retryable);
      if (mustPause) {
        await this.redis.set(POLL_PAUSED_KEY, JSON.stringify({ reason, at: new Date().toISOString() } satisfies PollPause));
        logger.error({ err: reason }, "Gmail polling PAUSED after a non-retryable error; fix the cause and resume in the portal");
      } else {
        logger.warn({ err: reason }, "Gmail poll failed (transient); next scheduled poll will retry");
      }
      return { status: "failed", error: reason };
    }
  }
}
