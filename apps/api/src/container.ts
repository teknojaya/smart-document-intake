import { getConfig } from "./config/env";
import { getPrisma } from "./lib/prisma";
import { registerSecret } from "./lib/sanitize";
import { IngestionService } from "./modules/ingestion";
import { LocalDocumentStorage } from "./modules/storage/local-storage";
import { PaddleOcrClient, TextExtractionService } from "./modules/text-extraction";
import type { LlmProvider } from "./modules/ai";
import { OllamaProvider, OpenAiCompatibleProvider } from "./modules/ai";
import { AnalysisService } from "./modules/extraction";
import { DocumentPipeline } from "./modules/pipeline/document-pipeline";
import { DocumentQueue, createRedis } from "./modules/queue/document-queue";
import { PollRunner } from "./modules/queue/poll-runner";
import { RecoveryService } from "./modules/queue/recovery";

/** Composition root: the one place where concrete implementations are chosen. */
export function buildContainer() {
  const cfg = getConfig();
  registerSecret(cfg.imap.password);
  registerSecret(cfg.llm.apiKey);
  registerSecret(cfg.portal.password);
  registerSecret(cfg.portal.sessionSecret);
  const prisma = getPrisma();
  const storage = new LocalDocumentStorage(cfg.storageDir);
  const ingestion = new IngestionService(cfg, prisma, storage);
  const ocr = new PaddleOcrClient(cfg.ocr.url, cfg.ocr.timeoutMs);
  const textExtraction = new TextExtractionService(cfg.text, ocr);
  // Swapping Ollama (prototype) for a private vLLM endpoint (production) is configuration only.
  const llm: LlmProvider =
    cfg.llm.provider === "ollama"
      ? new OllamaProvider({ baseUrl: cfg.llm.baseUrl, model: cfg.llm.model, timeoutMs: cfg.llm.timeoutMs, numCtx: cfg.llm.numCtx, keepAlive: cfg.llm.keepAlive })
      : new OpenAiCompatibleProvider({ baseUrl: cfg.llm.baseUrl, model: cfg.llm.model, timeoutMs: cfg.llm.timeoutMs, apiKey: cfg.llm.apiKey || undefined });
  const analysis = new AnalysisService(llm, { mode: cfg.llm.analysisMode, minOcrConfidence: cfg.text.minOcrConfidence });
  const pipeline = new DocumentPipeline(prisma, storage, textExtraction, analysis);
  return { cfg, prisma, storage, ingestion, ocr, textExtraction, llm, analysis, pipeline };
}

/**
 * Queue-side services (Redis connection, BullMQ queue, recovery, poll runner).
 * Separate from buildContainer() so CLI scripts and benchmarks do not open a
 * Redis connection they do not need.
 */
export function buildQueueContainer(base = buildContainer()) {
  const redis = createRedis(base.cfg.redisUrl);
  const documentQueue = new DocumentQueue(base.prisma, redis, { attempts: base.cfg.queue.attempts, backoffMs: base.cfg.queue.backoffMs });
  const recovery = new RecoveryService(base.prisma, documentQueue, base.cfg.queue.staleProcessingMs);
  const pollRunner = new PollRunner(base.prisma, redis, base.ingestion);
  return { ...base, redis, documentQueue, recovery, pollRunner };
}
