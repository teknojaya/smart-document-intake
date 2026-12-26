import type { PrismaClient } from "../../generated/prisma/client";
import { Prisma } from "../../generated/prisma/client";
import type { ExtractedFields, SupportedType, ValidationIssue } from "../extraction";
import { FIELD_SCHEMAS, REQUIRED_FIELDS, businessRuleIssues, groundingIssues, isSupported } from "../extraction";
import type { DocumentQueue } from "../queue/document-queue";

/** Thrown for a request that is not allowed in the document's current state. */
export class ReviewError extends Error {
  constructor(
    message: string,
    readonly httpStatus = 409,
    readonly details?: unknown,
  ) {
    super(message);
  }
}

/** Issue codes that block approval outright. UNGROUNDED_VALUE needs an explicit acknowledgement. */
const BLOCKING = new Set<ValidationIssue["code"]>(["MISSING_REQUIRED", "INVALID_FORMAT", "RULE_VIOLATION", "INCONSISTENT_TOTAL"]);

/**
 * Re-validates reviewer-edited fields with the SAME rules as the AI output.
 * A value the reviewer typed that is not in the document text (e.g. correcting
 * an OCR error) is downgraded to a warning, because a person entered it on
 * purpose; untouched AI values that are not in the text stay errors.
 */
export function validateReviewed(type: SupportedType, fields: ExtractedFields, text: string, original: ExtractedFields | null): ValidationIssue[] {
  const changed = new Set(Object.keys(fields).filter((k) => JSON.stringify((fields as Record<string, unknown>)[k]) !== JSON.stringify((original as Record<string, unknown> | null)?.[k])));
  return [...businessRuleIssues(type, fields), ...groundingIssues(type, fields, text)].map((i) =>
    i.code === "UNGROUNDED_VALUE" && changed.has(i.field.split(/[[.]/)[0]!)
      ? { ...i, severity: "warning" as const, message: `${i.message} (entered by reviewer)` }
      : i,
  );
}

export function blockingIssues(issues: ValidationIssue[]) {
  return issues.filter((i) => i.severity === "error" && BLOCKING.has(i.code));
}
export function ungroundedErrors(issues: ValidationIssue[]) {
  return issues.filter((i) => i.severity === "error" && i.code === "UNGROUNDED_VALUE");
}

/**
 * Human-in-the-loop decisions. Every supported document must be approved by a
 * person (no straight-through processing in this prototype); every decision and
 * correction is written to AuditEvent with the reviewer's name.
 */
export class ReviewService {
  constructor(
    private readonly prisma: PrismaClient,
    private readonly queue: DocumentQueue,
  ) {}

  private async load(id: string) {
    const doc = await this.prisma.document.findUnique({
      where: { id },
      include: { text: { select: { text: true } }, extractions: { orderBy: { createdAt: "desc" }, take: 1 } },
    });
    if (!doc) throw new ReviewError("Document not found", 404);
    return { doc, extraction: doc.extractions[0] ?? null };
  }

  /** Current fields and issues: reviewer version if saved, else the latest AI extraction. */
  static current(doc: { reviewedFields: unknown; reviewIssues: unknown }, extraction: { fields: unknown; issues: unknown } | null) {
    return {
      fields: (doc.reviewedFields ?? extraction?.fields ?? null) as ExtractedFields | null,
      issues: (doc.reviewIssues ?? extraction?.issues ?? []) as ValidationIssue[],
      edited: doc.reviewedFields != null,
    };
  }

  async saveFields(id: string, input: unknown, actor: string, note?: string) {
    const { doc, extraction } = await this.load(id);
    if (doc.status !== "NEEDS_REVIEW") throw new ReviewError(`Fields can only be edited while the document needs review (status ${doc.status})`);
    const type = doc.documentType;
    if (!type || !isSupported(type)) throw new ReviewError("Set a supported document type first (reclassify)");
    const parsed = FIELD_SCHEMAS[type].safeParse(input);
    if (!parsed.success) throw new ReviewError("Fields do not match the schema", 400, parsed.error.issues.map((i) => `${i.path.join(".")}: ${i.message}`));
    const fields = parsed.data as ExtractedFields;
    const before = ReviewService.current(doc, extraction).fields;
    const issues = validateReviewed(type, fields, doc.text?.text ?? "", (extraction?.fields ?? null) as ExtractedFields | null);
    const changes = Object.keys(fields)
      .filter((k) => JSON.stringify((fields as Record<string, unknown>)[k]) !== JSON.stringify((before as Record<string, unknown> | null)?.[k]))
      .map((k) => ({ field: k, from: (before as Record<string, unknown> | null)?.[k] ?? null, to: (fields as Record<string, unknown>)[k] }));
    await this.prisma.$transaction([
      this.prisma.document.update({ where: { id }, data: { reviewedFields: fields as object, reviewIssues: issues as object[] } }),
      this.prisma.auditEvent.create({ data: { entityType: "Document", entityId: id, action: "FIELDS_CORRECTED", actor, details: { changes, note: note ?? null, errorsAfter: issues.filter((i) => i.severity === "error").length } as object } }),
    ]);
    return { fields, issues, changes: changes.length };
  }

  async approve(id: string, actor: string, opts: { acknowledgeUngrounded?: boolean; note?: string }) {
    const { doc, extraction } = await this.load(id);
    if (doc.status !== "NEEDS_REVIEW") throw new ReviewError(`Only documents that need review can be approved (status ${doc.status})`);
    if (!doc.documentType || !isSupported(doc.documentType)) throw new ReviewError("Only invoices, packing lists and customs declarations can be approved; reclassify or reject this document");
    const { fields, issues, edited } = ReviewService.current(doc, extraction);
    if (!fields) throw new ReviewError("No extracted fields; enter them before approving");
    const blocking = blockingIssues(issues);
    if (blocking.length) throw new ReviewError("Fix the blocking validation errors first", 409, blocking);
    const ungrounded = ungroundedErrors(issues);
    if (ungrounded.length && !opts.acknowledgeUngrounded) {
      throw new ReviewError("Some values were not found in the document text. Check them against the original and confirm.", 409, ungrounded);
    }
    const moved = await this.prisma.document.updateMany({ where: { id, status: "NEEDS_REVIEW" }, data: { status: "APPROVED", reviewedBy: actor, reviewedAt: new Date(), reviewNote: opts.note ?? null } });
    if (moved.count === 0) throw new ReviewError("Document changed state; reload and try again");
    await this.prisma.auditEvent.create({ data: { entityType: "Document", entityId: id, action: "DOCUMENT_APPROVED", actor, details: { edited, acknowledgedUngrounded: ungrounded.map((i) => i.field), warnings: issues.filter((i) => i.severity === "warning").length, note: opts.note ?? null } } });
  }

  async reject(id: string, actor: string, reason: string) {
    if (!reason?.trim()) throw new ReviewError("A reason is required", 400);
    const moved = await this.prisma.document.updateMany({ where: { id, status: { in: ["NEEDS_REVIEW", "UNSUPPORTED", "FAILED"] } }, data: { status: "REJECTED", reviewedBy: actor, reviewedAt: new Date(), reviewNote: reason.slice(0, 500) } });
    if (moved.count === 0) throw new ReviewError("Only documents that need review, unsupported or failed documents can be rejected");
    await this.prisma.auditEvent.create({ data: { entityType: "Document", entityId: id, action: "DOCUMENT_REJECTED", actor, details: { reason: reason.slice(0, 500) } } });
  }

  /** Re-run processing (failed documents, or a fresh analysis of a document under review). */
  async retry(id: string, actor: string) {
    const r = await this.queue.enqueue(id, ["FAILED", "NEEDS_REVIEW", "UNSUPPORTED"]);
    if (r !== "queued") throw new ReviewError(r === "already-queued" ? "Already queued" : "This document cannot be retried in its current state");
    await this.prisma.auditEvent.create({ data: { entityType: "Document", entityId: id, action: "RETRY_REQUESTED", actor, details: {} } });
  }

  /** Reviewer says what the document really is; it is re-extracted as that type. */
  async reclassify(id: string, type: string, actor: string) {
    if (!isSupported(type as never)) throw new ReviewError("Type must be INVOICE, PACKING_LIST or CUSTOMS_DECLARATION", 400);
    const { doc } = await this.load(id);
    if (!["NEEDS_REVIEW", "UNSUPPORTED", "FAILED"].includes(doc.status)) throw new ReviewError(`Cannot reclassify a document in status ${doc.status}`);
    await this.prisma.document.update({ where: { id }, data: { forcedType: type as SupportedType, reviewedFields: Prisma.DbNull, reviewIssues: Prisma.DbNull } });
    await this.prisma.auditEvent.create({ data: { entityType: "Document", entityId: id, action: "RECLASSIFIED", actor, details: { from: doc.documentType, to: type } } });
    const r = await this.queue.enqueue(id, ["NEEDS_REVIEW", "UNSUPPORTED", "FAILED"]);
    if (r !== "queued") throw new ReviewError("Reclassified, but could not queue the document; retry it");
  }
}

export { REQUIRED_FIELDS };
