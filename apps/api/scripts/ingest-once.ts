/** Runs a single ingestion poll. Use --rescan to re-examine all matching messages. */
import { buildContainer } from "../src/container";
import { disconnectPrisma } from "../src/lib/prisma";
import { sanitizeError } from "../src/lib/sanitize";

const { ingestion } = buildContainer();
const rescan = process.argv.includes("--rescan");

try {
  const s = await ingestion.pollOnce({ rescan });
  if (s.skipped) {
    console.log(`Poll skipped: ${s.skipped} (another poll holds the lease).`);
    process.exit(2);
  }
  console.log(`\nMailbox ${s.mailbox} (UIDVALIDITY ${s.uidValidity}), ${s.messagesInMailbox} message(s)`);
  console.log(`Searched from UID ${s.searchedFromUid}${rescan ? " (rescan)" : ""}: ${s.candidates} candidate(s) in ${s.durationMs} ms, attempt(s): ${s.attempts}\n`);
  for (const r of s.results) {
    console.log(`UID ${r.uid}  ${r.status.padEnd(24)} ${r.subject}${r.reason ? `  (${r.reason})` : ""}`);
    for (const a of r.attachments) {
      console.log(`    - ${a.filename}  ${a.outcome}${a.detectedMime ? `  [${a.detectedMime}]` : ""}${a.reason ? `  ${a.reason}` : ""}`);
    }
  }
  if (s.results.length === 0) console.log("No new messages.");
} catch (err) {
  console.error(`Ingestion failed: ${sanitizeError(err)}`);
  process.exitCode = 1;
} finally {
  await disconnectPrisma();
}
