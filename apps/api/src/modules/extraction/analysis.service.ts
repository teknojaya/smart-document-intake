import { measure } from "../text-extraction/pdf-text";
import type { LlmProvider, LlmUsage } from "../ai";
import { LlmInvalidOutputError } from "../ai";
import { detectInjection } from "./injection";
import { CLASSIFY_SYSTEM, COMBINED_SYSTEM, PROMPT_VERSION, extractSystem, wrapDocument } from "./prompts";
import type { Classification, DocumentType, ExtractedFields, SupportedType } from "./schemas";
import { ClassificationSchema, CombinedSchema, FIELD_SCHEMAS, isSupported } from "./schemas";
import type { ValidationIssue } from "./validation";
import { businessRuleIssues, groundingIssues } from "./validation";
import { logisticsSignals } from "./signals";

export type AnalysisMode = "two-step" | "combined";

export interface AnalysisInput {
  text: string;
  /** How the text was obtained: DIGITAL | OCR | MIXED. */
  textMethod: string;
  ocrConfidence?: number;
  textWarnings: string[];
  /** Reviewer override: skip classification and extract as this type. */
  forcedType?: SupportedType;
}

export interface AnalysisResult {
  mode: AnalysisMode;
  promptVersion: string;
  model: string;
  documentType: DocumentType;
  classification: Classification | null;
  fields: ExtractedFields | null;
  issues: ValidationIssue[];
  /** Human-readable reasons this document needs a person to look at it. */
  reviewReasons: string[];
  injection: { suspected: boolean; patterns: string[]; flaggedByModel: boolean };
  /** OTHER with no logistics signal -> UNSUPPORTED; everything else goes to review. */
  outcome: "NEEDS_REVIEW" | "UNSUPPORTED";
  /** Would pass all automatic checks (input to a future straight-through-processing policy). */
  straightThroughEligible: boolean;
  timings: { classifyMs: number; extractMs: number; totalMs: number };
  calls: { task: string; latencyMs: number; attempts: number; usage: LlmUsage }[];
}

const MIN_TEXT_CHARS = 20;

export class AnalysisService {
  constructor(
    private readonly llm: LlmProvider,
    private readonly opts: { mode: AnalysisMode; minOcrConfidence: number },
  ) {}

  async analyze(input: AnalysisInput, mode: AnalysisMode = this.opts.mode): Promise<AnalysisResult> {
    const started = performance.now();
    const patterns = detectInjection(input.text);
    const r: AnalysisResult = {
      mode,
      promptVersion: PROMPT_VERSION,
      model: `${this.llm.name}:${this.llm.model}`,
      documentType: "UNKNOWN",
      classification: null,
      fields: null,
      issues: [],
      reviewReasons: [...input.textWarnings],
      injection: { suspected: patterns.length > 0, patterns, flaggedByModel: false },
      outcome: "NEEDS_REVIEW",
      straightThroughEligible: false,
      timings: { classifyMs: 0, extractMs: 0, totalMs: 0 },
      calls: [],
    };

    // Do not spend GPU time on documents with no readable text.
    if (measure(input.text).chars < MIN_TEXT_CHARS) {
      r.reviewReasons.push("No readable text; document type cannot be determined.");
      return this.finish(r, input, started);
    }

    const doc = wrapDocument(input.text, input.textMethod === "DIGITAL" ? "PDF text extraction" : "OCR");
    try {
      if (input.forcedType) await this.extractOnly(r, doc, input.forcedType);
      else if (mode === "combined") await this.combined(r, doc);
      else await this.twoStep(r, doc);
    } catch (err) {
      if (!(err instanceof LlmInvalidOutputError)) throw err; // unavailable/timeout: retry later
      r.reviewReasons.push(`AI output was invalid after a repair attempt (${err.issues.slice(0, 3).join("; ")}). Enter the data manually.`);
    }

    if (r.fields && isSupported(r.documentType)) {
      r.issues = [...businessRuleIssues(r.documentType, r.fields), ...groundingIssues(r.documentType, r.fields, input.text)];
    }
    return this.finish(r, input, started);
  }

  /** Reviewer reclassified the document: no classification call, extract as the given type. */
  private async extractOnly(r: AnalysisResult, doc: string, t: SupportedType) {
    r.documentType = t;
    r.reviewReasons.push(`Document type set to ${t} by a reviewer.`);
    const e = await this.llm.generateStructured({ task: `extract:${t}`, system: extractSystem(t), user: doc, schema: FIELD_SCHEMAS[t] as never, schemaName: t.toLowerCase(), maxOutputTokens: 2000 });
    r.calls.push({ task: `extract:${t}`, latencyMs: e.latencyMs, attempts: e.attempts, usage: e.usage });
    r.timings.extractMs = e.latencyMs;
    r.fields = e.data as ExtractedFields;
  }

  private async twoStep(r: AnalysisResult, doc: string) {
    const c = await this.llm.generateStructured({ task: "classify", system: CLASSIFY_SYSTEM, user: doc, schema: ClassificationSchema, schemaName: "classification", maxOutputTokens: 300 });
    r.calls.push({ task: "classify", latencyMs: c.latencyMs, attempts: c.attempts, usage: c.usage });
    r.timings.classifyMs = c.latencyMs;
    this.applyClassification(r, c.data);
    if (!isSupported(r.documentType)) return;
    const t: SupportedType = r.documentType;
    const e = await this.llm.generateStructured({ task: `extract:${t}`, system: extractSystem(t), user: doc, schema: FIELD_SCHEMAS[t] as never, schemaName: t.toLowerCase(), maxOutputTokens: 2000 });
    r.calls.push({ task: `extract:${t}`, latencyMs: e.latencyMs, attempts: e.attempts, usage: e.usage });
    r.timings.extractMs = e.latencyMs;
    r.fields = e.data as ExtractedFields;
  }

  private async combined(r: AnalysisResult, doc: string) {
    const c = await this.llm.generateStructured({ task: "classify+extract", system: COMBINED_SYSTEM, user: doc, schema: CombinedSchema, schemaName: "classification_and_fields", maxOutputTokens: 2500 });
    r.calls.push({ task: "classify+extract", latencyMs: c.latencyMs, attempts: c.attempts, usage: c.usage });
    r.timings.classifyMs = c.latencyMs;
    const { invoice, packingList, customsDeclaration, ...cls } = c.data;
    this.applyClassification(r, cls);
    const byType = { INVOICE: invoice, PACKING_LIST: packingList, CUSTOMS_DECLARATION: customsDeclaration };
    if (isSupported(r.documentType)) {
      r.fields = byType[r.documentType] ?? null;
      if (!r.fields) r.reviewReasons.push("AI classified the document but returned no fields.");
    }
  }

  private applyClassification(r: AnalysisResult, c: Classification) {
    r.classification = c;
    r.documentType = c.documentType;
    r.injection.flaggedByModel = c.containsInstructionsToAI;
    if (c.documentType === "UNKNOWN") r.reviewReasons.push("Document type could not be determined.");
    if (c.confidence === "low") r.reviewReasons.push(`Low classification confidence (${c.documentType}).`);
  }

  private finish(r: AnalysisResult, input: AnalysisInput, started: number): AnalysisResult {
    r.injection.suspected = r.injection.patterns.length > 0 || r.injection.flaggedByModel;
    if (r.injection.suspected) {
      r.reviewReasons.push(`Possible prompt injection in document text${r.injection.patterns.length ? ` (${r.injection.patterns.join(", ")})` : ""}; treat extracted values with suspicion.`);
    }
    const errors = r.issues.filter((i) => i.severity === "error");
    if (errors.length) r.reviewReasons.push(`${errors.length} validation error(s): ${errors.slice(0, 4).map((i) => i.field).join(", ")}${errors.length > 4 ? ", ..." : ""}`);
    const warnings = r.issues.filter((i) => i.severity === "warning");
    if (warnings.length) r.reviewReasons.push(`${warnings.length} warning(s): ${warnings.map((i) => i.message).join("; ")}`);

    // UNSUPPORTED (visible in the portal, a reviewer can reclassify it) only when the
    // model says OTHER, did not call it low confidence, nothing suspicious, AND no
    // deterministic logistics signal is in the text. Model confidence is uncalibrated,
    // so it can only send documents TO review, never away from it on its own.
    const signals = r.documentType === "OTHER" ? logisticsSignals(input.text) : [];
    if (signals.length) r.reviewReasons.push(`Classified OTHER but the text has logistics signals (${signals.join(", ")}); confirm the type.`);
    r.outcome = r.documentType === "OTHER" && r.classification?.confidence !== "low" && !r.injection.suspected && signals.length === 0 ? "UNSUPPORTED" : "NEEDS_REVIEW";

    const ocrOk = input.textMethod === "DIGITAL" || (input.ocrConfidence ?? 0) >= this.opts.minOcrConfidence;
    r.straightThroughEligible =
      isSupported(r.documentType) && !!r.fields && r.classification?.confidence === "high" && errors.length === 0 &&
      !r.injection.suspected && ocrOk && input.textWarnings.length === 0 && r.calls.every((c) => c.attempts === 1);
    r.timings.totalMs = Math.round(performance.now() - started);
    return r;
  }
}
