/**
 * Operator tool: remove locally registered TEST documents (source = UPLOAD, i.e.
 * created by scripts/register-local.ts, never from Gmail) with their text,
 * extractions, audit events, queue jobs and stored files.
 *   pnpm --filter @sdi/api purge:test-docs            (dry run)
 *   pnpm --filter @sdi/api purge:test-docs --apply
 * Used so that synthetic files later sent through Gmail are processed as new
 * documents instead of being recognised as duplicates. Never touches Gmail or
 * Gmail-sourced documents.
 */
import { getConfig } from "../../src/config/env";
import { disconnectPrisma, getPrisma } from "../../src/lib/prisma";
import { DocumentQueue, createRedis, jobIdFor } from "../../src/modules/queue/document-queue";
import { LocalDocumentStorage } from "../../src/modules/storage/local-storage";

const apply = process.argv.includes("--apply");
const cfg = getConfig();
const prisma = getPrisma();
const storage = new LocalDocumentStorage(cfg.storageDir);

const docs = await prisma.document.findMany({ where: { source: "UPLOAD" }, include: { attachments: { select: { id: true } } } });
const deletable = docs.filter((d) => d.attachments.length === 0);
console.log(`UPLOAD documents: ${docs.length}; deletable (not referenced by any email): ${deletable.length}`);
for (const d of deletable) console.log(`  ${d.status.padEnd(13)} ${d.originalFilename}`);
if (!apply) {
  console.log("\nDry run. Re-run with --apply to delete.");
  await disconnectPrisma();
  process.exit(0);
}

const redis = createRedis(cfg.redisUrl);
const queue = new DocumentQueue(prisma, redis, { attempts: 1, backoffMs: 1000 });
let files = 0;
for (const d of deletable) {
  const job = await queue.queue.getJob(jobIdFor(d.id));
  if (job) await job.remove().catch(() => undefined); // an active job cannot be removed; its claim will find no row
  await prisma.$transaction([
    prisma.auditEvent.deleteMany({ where: { entityType: "Document", entityId: d.id } }),
    prisma.document.delete({ where: { id: d.id } }), // cascades to DocumentText and Extraction
  ]);
  const stillUsed = await prisma.document.count({ where: { storageKey: d.storageKey } });
  if (!stillUsed && (await storage.exists(d.storageKey))) {
    await storage.delete(d.storageKey);
    files++;
  }
}
console.log(`Deleted ${deletable.length} document(s), ${files} file(s).`);
await queue.close();
redis.disconnect();
await disconnectPrisma();
