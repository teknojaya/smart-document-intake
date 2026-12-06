/**
 * ONE-OFF maintenance, 2026-12-06. Removes artefacts of the Phase 1 duplicate
 * simulations (UIDVALIDITY change and "emails without records") so that a fresh
 * read-only poll can rebuild accurate records. Does NOT reset the database:
 * EXCLUDED emails, the blocklist and the files on disk are kept.
 *   tsx scripts/admin/cleanup-2026-12-06-phase1-simulation.ts           (dry run)
 *   tsx scripts/admin/cleanup-2026-12-06-phase1-simulation.ts --apply
 */
import { getConfig } from "../../src/config/env";
import { disconnectPrisma, getPrisma } from "../../src/lib/prisma";

const apply = process.argv.includes("--apply");
const cfg = getConfig();
const prisma = getPrisma();

// 1. Email records created during the simulations, except operator-EXCLUDED ones.
const simEmails = await prisma.emailMessage.findMany({ where: { mailbox: cfg.imap.mailbox, status: { not: "EXCLUDED" } } });
// 2. Documents whose registration history is now wrong (no REGISTERED attachment points at them).
const docs = await prisma.document.findMany({ include: { attachments: true } });
const staleDocs = docs.filter((d) => !d.attachments.some((a) => a.outcome === "REGISTERED"));
// 3. Audit events about emails that no longer exist, or that are simulation-only.
const emailIds = new Set((await prisma.emailMessage.findMany({ select: { id: true } })).map((e) => e.id));
const simIds = new Set(simEmails.map((e) => e.id));
const audits = await prisma.auditEvent.findMany();
const staleAudit = audits.filter(
  (a) =>
    a.action === "UIDVALIDITY_CHANGED" ||
    (a.entityType === "EmailMessage" && (!emailIds.has(a.entityId) || simIds.has(a.entityId))) ||
    (a.entityType === "Document" && staleDocs.some((d) => d.id === a.entityId)),
);

console.log(`Simulation email records to delete:   ${simEmails.length} (UIDs ${simEmails.map((e) => e.uid).join(", ")})`);
console.log(`Documents with stale history to drop: ${staleDocs.length} (files are KEPT; content-addressed, re-used on re-ingest)`);
console.log(`Audit events to delete:               ${staleAudit.length}`);
console.log(`Cursor will be reset to UID 0 so the next poll rebuilds the records (EXCLUDED UIDs are not downloaded).`);
if (!apply) {
  console.log("\nDry run. Re-run with --apply.");
  await disconnectPrisma();
  process.exit(0);
}

await prisma.$transaction(async (tx) => {
  await tx.auditEvent.deleteMany({ where: { id: { in: staleAudit.map((a) => a.id) } } });
  await tx.emailMessage.deleteMany({ where: { id: { in: [...simIds] } } });
  await tx.document.deleteMany({ where: { id: { in: staleDocs.map((d) => d.id) } } });
  await tx.mailboxCursor.update({ where: { mailbox: cfg.imap.mailbox }, data: { lastUid: 0 } });
  await tx.auditEvent.create({
    data: {
      entityType: "Maintenance",
      entityId: "2026-12-06-phase1-simulation-cleanup",
      action: "SIMULATION_RECORDS_REMOVED",
      actor: "operator:cli",
      details: { emails: simEmails.length, documents: staleDocs.length, auditEvents: staleAudit.length },
    },
  });
});
console.log("\nApplied.");
await disconnectPrisma();
