import { getConfig } from "./config/env";
import { getPrisma } from "./lib/prisma";
import { registerSecret } from "./lib/sanitize";
import { IngestionService } from "./modules/ingestion";
import { LocalDocumentStorage } from "./modules/storage/local-storage";

/** Composition root: the one place where concrete implementations are chosen. */
export function buildContainer() {
  const cfg = getConfig();
  registerSecret(cfg.imap.password);
  const prisma = getPrisma();
  const storage = new LocalDocumentStorage(cfg.storageDir);
  const ingestion = new IngestionService(cfg, prisma, storage);
  return { cfg, prisma, storage, ingestion };
}
