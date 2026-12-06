/**
 * Connectivity check: authenticates, EXAMINEs the configured label and reports
 * counts only. Downloads no message bodies and writes nothing to the database.
 */
import { getConfig, requireImapCredentials } from "../src/config/env";
import { registerSecret, sanitizeError, sanitizeText } from "../src/lib/sanitize";
import { withReadOnlyMailbox } from "../src/modules/ingestion";

const cfg = getConfig();
registerSecret(cfg.imap.password);

try {
  requireImapCredentials(cfg);
  await withReadOnlyMailbox(cfg, async (mbx) => {
    const uids = await mbx.searchBySubject(cfg.imap.subjectMarker, 0);
    const headers = await mbx.fetchHeaders(uids);
    console.log(`Mailbox:        ${mbx.path} (opened read-only)`);
    console.log(`UIDVALIDITY:    ${mbx.uidValidity}`);
    console.log(`Messages:       ${mbx.messageCount}`);
    console.log(`Marker matches: ${uids.length} (subject contains "${cfg.imap.subjectMarker}")`);
    for (const h of headers) console.log(`  UID ${h.uid}  ${h.sizeBytes} bytes  ${sanitizeText(h.subject, 120)}`);
  });
} catch (err) {
  console.error(`Mailbox check failed: ${sanitizeError(err)}`);
  process.exitCode = 1;
}
