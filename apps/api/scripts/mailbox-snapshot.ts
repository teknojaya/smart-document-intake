/**
 * Read-only snapshot of the test messages' state (flags, Gmail labels, modseq)
 * plus the mailbox HIGHESTMODSEQ. Run before and after ingestion and compare:
 *   pnpm api snapshot > before.json ; ... ; pnpm api snapshot > after.json
 * Prints subjects only for messages that carry the test marker.
 */
import { getConfig, requireImapCredentials } from "../src/config/env";
import { registerSecret, sanitizeError, sanitizeText } from "../src/lib/sanitize";
import { withReadOnlyMailbox } from "../src/modules/ingestion";

const cfg = getConfig();
registerSecret(cfg.imap.password);

try {
  requireImapCredentials(cfg);
  const snapshot = await withReadOnlyMailbox(cfg, async (mbx) => {
    const uids = await mbx.searchBySubject(cfg.imap.subjectMarker, 0);
    const headers = await mbx.fetchHeaders(uids);
    const states = await mbx.fetchState(uids);
    return {
      mailbox: mbx.path,
      uidValidity: mbx.uidValidity.toString(),
      messageCount: mbx.messageCount,
      highestModseq: mbx.highestModseq?.toString() ?? null,
      messages: states.map((s) => ({
        uid: s.uid,
        subject: sanitizeText(headers.find((h) => h.uid === s.uid)?.subject ?? "", 120),
        flags: s.flags,
        labels: s.labels,
        modseq: s.modseq?.toString() ?? null,
      })),
    };
  });
  console.log(JSON.stringify(snapshot, null, 2));
} catch (err) {
  console.error(`Snapshot failed: ${sanitizeError(err)}`);
  process.exitCode = 1;
}
