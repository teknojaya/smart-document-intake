/** Prints what is stored in the database: emails, attachment decisions, documents. */
import { getPrisma, disconnectPrisma } from "../src/lib/prisma";

const prisma = getPrisma();
const emails = await prisma.emailMessage.findMany({ orderBy: { uid: "asc" }, include: { attachments: true } });
console.log(`\nEmails (${emails.length})`);
for (const e of emails) {
  console.log(`  UID ${e.uid}  ${e.status.padEnd(24)} ${e.subject}`);
  for (const a of e.attachments) {
    console.log(`      ${a.filename}  ${a.outcome}  ${a.detectedMime ?? ""}  ${a.sha256?.slice(0, 12) ?? ""}  doc=${a.documentId?.slice(0, 8) ?? "-"}`);
  }
}
const docs = await prisma.document.findMany({ orderBy: { createdAt: "asc" } });
console.log(`\nDocuments (${docs.length})`);
for (const d of docs) console.log(`  ${d.id.slice(0, 8)}  ${d.status}  ${d.mimeType}  ${d.sizeBytes} B  ${d.storageKey}  ${d.originalFilename}`);
const cursor = await prisma.mailboxCursor.findMany();
console.log(`\nCursor`, cursor.map((c) => ({ mailbox: c.mailbox, uidValidity: c.uidValidity.toString(), lastUid: c.lastUid })));
console.log(`Audit events: ${await prisma.auditEvent.count()}`);
await disconnectPrisma();
