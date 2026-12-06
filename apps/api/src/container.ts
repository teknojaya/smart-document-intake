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

/** Composition root: the one place where concrete implementations are chosen. */
export function buildContainer() {
  const cfg = getConfig();
  registerSecret(cfg.imap.password);
  registerSecret(cfg.llm.apiKey);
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
