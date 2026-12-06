/**
 * Operator tool: exclude one email and erase its stored content.
 *   pnpm api exec tsx scripts/admin/exclude-email.ts --uid 3 --reason "..."          (dry run)
 *   pnpm api exec tsx scripts/admin/exclude-email.ts --uid 3 --reason "..." --apply
 *
 * Effects (one DB transaction, then file deletion):
 * - email status -> EXCLUDED, so layer-1 dedup skips it BEFORE downloading the body;
 * - attachment SHA-256 values -> BlockedContent, so the same file is refused in any email;
 * - documents only referenced by this email are deleted, with their files;
 * - audit events that mention the attachment filenames are REDACTED, not deleted.
 * Never touches Gmail: the mailbox is not even opened.
 */
import { getConfig } from "../../src/config/env";
import { disconnectPrisma, getPrisma } from "../../src/lib/prisma";
import { LocalDocumentStorage } from "../../src/modules/storage/local-storage";

const arg = (name: string) => {
  const i = process.argv.indexOf(name);
  return i > 0 ? process.argv[i + 1] : undefined;
};
const uid = Number(arg("--uid"));
const reason = arg("--reason") ?? "Excluded by operator";
const apply = process.argv.includes("--apply");
if (!Number.isInteger(uid) || uid <= 0) throw new Error("--uid <number> is required");

const cfg = getConfig();
const prisma = getPrisma();
const storage = new LocalDocumentStorage(cfg.storageDir);

const cursor = await prisma.mailboxCursor.findUnique({ where: { mailbox: cfg.imap.mailbox } });
if (!cursor) throw new Error("No cursor for mailbox; nothing ingested yet");
const email = await prisma.emailMessage.findUnique({
  where: { mailbox_uidValidity_uid: { mailbox: cfg.imap.mailbox, uidValidity: cursor.uidValidity, uid } },
  include: { attachments: true },
});
if (!email) throw new Error(`No email record for UID ${uid}`);

const hashes = [...new Set(email.attachments.map((a) => a.sha256).filter((h): h is string => !!h))];
const filenames = email.attachments.map((a) => a.filename).filter((f) => f && f !== "[blocked]");
const docIds = [...new Set(email.attachments.map((a) => a.documentId).filter((d): d is string => !!d))];
const docs = await prisma.document.findMany({ where: { id: { in: docIds } }, include: { attachments: true } });
// Only delete documents that no OTHER email references.
const deletable = docs.filter((d) => d.attachments.every((a) => a.emailMessageId === email.id));
const auditToRedact = (await prisma.auditEvent.findMany({ where: { details: { not: undefined } } })).filter(
  (e) => filenames.some((f) => JSON.stringify(e.details ?? "").includes(f)),
);

console.log(`Email UID ${uid}: status ${email.status}, ${email.attachments.length} attachment(s)`);
console.log(`  hashes to block:       ${hashes.length}`);
console.log(`  documents to delete:   ${deletable.length} (of ${docs.length} referenced)`);
console.log(`  audit events to redact:${auditToRedact.length}`);
if (!apply) {
  console.log("\nDry run. Re-run with --apply to make these changes.");
  await disconnectPrisma();
  process.exit(0);
}

await prisma.$transaction(async (tx) => {
  for (const h of hashes) {
    await tx.blockedContent.upsert({ where: { sha256: h }, create: { sha256: h, reason }, update: {} });
  }
  await tx.emailAttachment.deleteMany({ where: { emailMessageId: email.id } });
  for (const d of deletable) {
    await tx.auditEvent.deleteMany({ where: { entityType: "Document", entityId: d.id } });
    await tx.document.delete({ where: { id: d.id } });
  }
  for (const e of auditToRedact) {
    await tx.auditEvent.update({ where: { id: e.id }, data: { details: { redacted: true, reason } } });
  }
  await tx.emailMessage.update({
    where: { id: email.id },
    data: { status: "EXCLUDED", statusReason: reason, attachmentCount: 0 },
  });
  await tx.auditEvent.create({
    data: {
      entityType: "EmailMessage",
      entityId: email.id,
      action: "EMAIL_EXCLUDED",
      actor: "operator:cli",
      details: { uid, reason, blockedHashes: hashes.length, documentsDeleted: deletable.length, auditRedacted: auditToRedact.length },
    },
  });
});

// Files last: if this fails, the DB is already consistent and re-running deletes them.
let filesDeleted = 0;
for (const d of deletable) if (await storage.delete(d.storageKey)) filesDeleted++;
console.log(`\nApplied. Files deleted: ${filesDeleted}`);
await disconnectPrisma();
