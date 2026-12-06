/**
 * Polls every IMAP_POLL_INTERVAL_SECONDS. A poll never overlaps the previous one.
 * (Phase 5 replaces this loop with a BullMQ repeatable job.)
 */
import { buildContainer } from "../src/container";
import { logger } from "../src/lib/logger";
import { disconnectPrisma } from "../src/lib/prisma";
import { sanitizeError } from "../src/lib/sanitize";
import { isRetryableImapError } from "../src/modules/ingestion";

const { cfg, ingestion } = buildContainer();
let stopping = false;
let consecutiveFailures = 0;

process.on("SIGINT", () => (stopping = true));
process.on("SIGTERM", () => (stopping = true));

logger.info({ mailbox: cfg.imap.mailbox, intervalSeconds: cfg.imap.pollIntervalSeconds }, "IMAP poller started");
while (!stopping) {
  try {
    const s = await ingestion.pollOnce();
    consecutiveFailures = 0;
    if (s.skipped) logger.warn({ reason: s.skipped }, "Poll skipped");
    else if (s.results.length) logger.info({ processed: s.results.length, durationMs: s.durationMs }, "Poll complete");
  } catch (err) {
    consecutiveFailures++;
    logger.error({ err: sanitizeError(err), consecutiveFailures }, "Poll failed");
    // Configuration problems will not fix themselves: stop instead of hammering Gmail.
    if (!isRetryableImapError(err)) break;
  }
  // Back off on repeated failures (30s, 60s, 120s ... capped at 10 min).
  const delay = Math.min(cfg.imap.pollIntervalSeconds * 2 ** consecutiveFailures, 600) * 1000;
  for (let waited = 0; waited < delay && !stopping; waited += 500) await new Promise((r) => setTimeout(r, 500));
}
await disconnectPrisma();
logger.info("IMAP poller stopped");
