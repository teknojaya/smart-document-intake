import type { PrismaClient } from "../../generated/prisma/client";
import { Prisma } from "../../generated/prisma/client";
import type { DocumentStatus } from "../../generated/prisma/enums";
import { logger } from "../../lib/logger";
import { sanitizeError } from "../../lib/sanitize";
import type { AnalysisResult, AnalysisService, SupportedType } from "../extraction";
import { isSupported } from "../extraction";
import type { DocumentStorage } from "../storage/storage";
import type { TextExtractionService } from "../text-extraction";

const ACTOR = "system:pipeline";

export interface PipelineResult {
  documentId: string;
  status: DocumentStatus | "SKIPPED";
  reason?: string;
  retryable?: boolean;
  textMs?: { parseMs: number; ocrMs: number; reused: boolean };
  analysis?: Pick<AnalysisResult, "documentType" | "outcome" | "reviewReasons" | "straightThroughEligible" | "timings" | "issues" | "injection">;
  totalMs: number;
}

export interface ProcessOptions {
  /** True when the queue will not retry again: a retryable error then ends in FAILED. */
  finalAttempt?: boolean;
  /**
   * The queue re-delivered this job because the worker running it died (BullMQ
   * "stalled" job; the queue lock guarantees no other worker holds it). The
   * document may be stuck in PROCESSING from that run, so it may be re-claimed.
   */
  reclaimInterrupted?: boolean;
}

/**
 * Processes ONE document: text (PDF/OCR) -> classification -> extraction ->
 * validation -> PostgreSQL. Designed to be called by a queue worker (Phase 5):
 * - Claim is an atomic conditional UPDATE, so two workers cannot process the same
 *   document; a second call is a no-op ("idempotent").
 * - Text extraction is persisted and reused on retry (OCR is the expensive step).
 * - Errors are classified: retryable (AI/OCR down, timeout) returns the document to
 *   QUEUED so the queue retries it with backoff (FAILED on the final attempt);
 *   non-retryable marks it FAILED with a sanitised reason.
 * - Records queue wait and processing time (dashboard / 5-minute target).
 */
export class DocumentPipeline {
  constructor(
    private readonly prisma: PrismaClient,
    private readonly storage: DocumentStorage,
    private readonly text: TextExtractionService,
    private readonly analysis: AnalysisService,
  ) {}

  async process(documentId: string, opts: ProcessOptions = {}): Promise<PipelineResult> {
    const started = performance.now();
    const startedAt = new Date();
    const claimed = await this.prisma.document.updateMany({
      where: { id: documentId, status: { in: opts.reclaimInterrupted ? ["RECEIVED", "QUEUED", "PROCESSING"] : ["RECEIVED", "QUEUED"] } },
      data: { status: "PROCESSING", processingStartedAt: startedAt, lastError: null, attempts: { increment: 1 } },
    });
    if (claimed.count === 0) {
      const current = await this.prisma.document.findUnique({ where: { id: documentId }, select: { status: true } });
      return { documentId, status: "SKIPPED", reason: current ? `status is ${current.status}` : "not found", totalMs: 0 };
    }

    try {
      let doc = await this.prisma.document.findUniqueOrThrow({ where: { id: documentId } });
      if (doc.queuedAt) {
        doc = await this.prisma.document.update({ where: { id: documentId }, data: { queueWaitMs: Math.max(0, startedAt.getTime() - doc.queuedAt.getTime()) } });
      }
      const forcedType = doc.forcedType && isSupported(doc.forcedType) ? (doc.forcedType as SupportedType) : undefined;

      // Step 1: text. Reuse a previous result (e.g. OCR done, then the LLM was down).
      let text = await this.prisma.documentText.findUnique({ where: { documentId } });
      const reused = !!text;
      if (!text) {
        const file = await this.storage.get(doc.storageKey);
        const t = await this.text.extract(file, doc.mimeType);
        text = await this.prisma.documentText.create({
          data: { documentId, method: t.method, pageCount: t.pageCount, charCount: t.text.length, text: t.text, pages: t.pages as object[], parseMs: t.parseMs, ocrMs: t.ocrMs, ocrEngine: t.ocrEngine ?? null, ocrConfidence: t.ocrConfidence ?? null, warnings: t.warnings },
        });
        await this.audit(documentId, "TEXT_EXTRACTED", { method: t.method, pages: t.pageCount, chars: t.text.length, parseMs: t.parseMs, ocrMs: t.ocrMs, ocrConfidence: t.ocrConfidence ?? null });
      }

      // Step 2: AI classification + extraction + deterministic validation.
      const a = await this.analysis.analyze({ text: text.text, textMethod: text.method, ocrConfidence: text.ocrConfidence ?? undefined, textWarnings: text.warnings as string[], forcedType });

      // Step 3: persist result and final status atomically.
      const status: DocumentStatus = a.outcome;
      await this.prisma.$transaction([
        this.prisma.extraction.create({
          data: {
            documentId, mode: a.mode, promptVersion: a.promptVersion, model: a.model, documentType: a.documentType,
            classification: a.classification ?? undefined, fields: (a.fields as object | null) ?? undefined,
            issues: a.issues as object[], reviewReasons: a.reviewReasons, injectionSuspected: a.injection.suspected,
            straightThroughEligible: a.straightThroughEligible, outcome: a.outcome,
            classifyMs: a.timings.classifyMs, extractMs: a.timings.extractMs, analysisMs: a.timings.totalMs, calls: a.calls as object[],
          },
        }),
        this.prisma.document.update({ where: { id: documentId }, data: { status, documentType: a.documentType, processedAt: new Date(), processingMs: Date.now() - startedAt.getTime(), reviewedFields: Prisma.DbNull, reviewIssues: Prisma.DbNull, reviewedBy: null, reviewedAt: null } }),
        this.prisma.auditEvent.create({
          data: { entityType: "Document", entityId: documentId, action: "DOCUMENT_ANALYZED", actor: ACTOR, details: { documentType: a.documentType, outcome: a.outcome, errors: a.issues.filter((i) => i.severity === "error").length, injectionSuspected: a.injection.suspected, model: a.model, promptVersion: a.promptVersion } },
        }),
      ]);
      return {
        documentId, status,
        textMs: { parseMs: text.parseMs, ocrMs: text.ocrMs, reused },
        analysis: { documentType: a.documentType, outcome: a.outcome, reviewReasons: a.reviewReasons, straightThroughEligible: a.straightThroughEligible, timings: a.timings, issues: a.issues, injection: a.injection },
        totalMs: Math.round(performance.now() - started),
      };
    } catch (err) {
      const retryable = (err as { retryable?: boolean }).retryable === true;
      const reason = sanitizeError(err);
      const willRetry = retryable && !opts.finalAttempt;
      const next: DocumentStatus = willRetry ? "QUEUED" : "FAILED";
      const lastError = retryable && !willRetry ? `Gave up after retries: ${reason}` : reason;
      await this.prisma.document.update({ where: { id: documentId }, data: { status: next, lastError, processingMs: Date.now() - startedAt.getTime(), ...(willRetry ? { queuedAt: new Date() } : {}) } });
      await this.audit(documentId, willRetry ? "PROCESSING_RETRY_SCHEDULED" : "PROCESSING_FAILED", { reason, retryable });
      logger.warn({ documentId, retryable, err: reason }, "Document processing failed");
      return { documentId, status: next, reason: lastError, retryable: willRetry, totalMs: Math.round(performance.now() - started) };
    }
  }

  private audit(entityId: string, action: string, details: object) {
    return this.prisma.auditEvent.create({ data: { entityType: "Document", entityId, action, actor: ACTOR, details } });
  }
}
