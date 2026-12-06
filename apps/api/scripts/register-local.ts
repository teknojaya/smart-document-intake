/**
 * Test/fallback path: register local files as UPLOAD documents, with the same
 * rules as email ingestion (magic-byte type check, size limit, blocklist,
 * SHA-256 de-duplication, content-addressed storage, audit).
 *   tsx scripts/register-local.ts <file> [file...]
 */
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { buildContainer } from "../src/container";
import { disconnectPrisma } from "../src/lib/prisma";
import { evaluateAttachment, sanitizeFilename } from "../src/modules/ingestion/attachment-policy";

const { cfg, prisma, storage } = buildContainer();
for (const file of process.argv.slice(2)) {
  const content = fs.readFileSync(file);
  const name = sanitizeFilename(path.basename(file));
  const d = evaluateAttachment({ filename: name, contentType: "application/octet-stream", contentDisposition: "attachment", content }, cfg.attachments);
  if (d.outcome !== "ACCEPT") {
    console.log(`${name}: ${d.outcome} (${d.reason})`);
    continue;
  }
  const sha256 = crypto.createHash("sha256").update(content).digest("hex");
  if (await prisma.blockedContent.findUnique({ where: { sha256 } })) {
    console.log(`${name}: BLOCKED`);
    continue;
  }
  const existing = await prisma.document.findUnique({ where: { sha256 } });
  if (existing) {
    console.log(`${name}: DUPLICATE of ${existing.id.slice(0, 8)} (${existing.status})`);
    continue;
  }
  const stored = await storage.putContentAddressed(content, sha256, d.extension);
  const doc = await prisma.document.create({ data: { sha256, storageKey: stored.key, originalFilename: name, mimeType: d.detectedMime, sizeBytes: content.length, source: "UPLOAD" } });
  await prisma.auditEvent.create({ data: { entityType: "Document", entityId: doc.id, action: "DOCUMENT_RECEIVED", actor: "operator:cli-upload", details: { mimeType: d.detectedMime, sizeBytes: content.length } } });
  console.log(`${name}: REGISTERED ${doc.id.slice(0, 8)}`);
}
await disconnectPrisma();
