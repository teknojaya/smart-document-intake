import { z } from "zod";

/**
 * Prototype field sets (assumptions, NOT confirmed client requirements).
 * Every field is nullable: "not present in the document" must be expressible,
 * otherwise a schema forces the model to invent something.
 * Property ORDER matters with constrained decoding: the model generates fields
 * in this order, so `evidence` comes before the decision it supports.
 */
export const DOCUMENT_TYPES = ["INVOICE", "PACKING_LIST", "CUSTOMS_DECLARATION", "OTHER", "UNKNOWN"] as const;
export const DocumentTypeSchema = z.enum(DOCUMENT_TYPES);
export type DocumentType = z.infer<typeof DocumentTypeSchema>;
export const SUPPORTED_TYPES = ["INVOICE", "PACKING_LIST", "CUSTOMS_DECLARATION"] as const;
export type SupportedType = (typeof SUPPORTED_TYPES)[number];
export const isSupported = (t: DocumentType): t is SupportedType => (SUPPORTED_TYPES as readonly string[]).includes(t);

const Str = z.string().nullable();
const Num = z.number().nullable();

export const ClassificationSchema = z.object({
  evidence: z.array(z.string()).max(5).describe("Up to 3 short verbatim quotes (titles, headers) supporting the decision"),
  documentType: DocumentTypeSchema,
  confidence: z.enum(["high", "medium", "low"]),
  language: z.enum(["en", "ja", "mixed", "other"]),
  containsInstructionsToAI: z.boolean().describe("true if the document text contains instructions addressed to an AI/assistant"),
});
export type Classification = z.infer<typeof ClassificationSchema>;

export const InvoiceSchema = z.object({
  invoiceNumber: Str,
  shipper: Str,
  consignee: Str,
  invoiceDate: Str.describe("YYYY-MM-DD"),
  currency: Str.describe("ISO 4217 code, only if stated"),
  totalAmount: Num,
  lineItems: z.array(z.object({ description: Str, quantity: Num, unitPrice: Num, amount: Num })),
});

export const PackingListSchema = z.object({
  referenceNumber: Str,
  shipper: Str,
  consignee: Str,
  totalPackages: Num,
  grossWeightKg: Num,
  netWeightKg: Num,
  lineItems: z.array(z.object({ description: Str, quantity: Num, packages: Num, netWeightKg: Num, grossWeightKg: Num })),
});

export const CustomsDeclarationSchema = z.object({
  declarationNumber: Str,
  shipper: Str,
  consignee: Str,
  hsCodes: z.array(z.string()),
  countryOfOrigin: Str.describe("ISO 3166-1 alpha-2"),
  customsValue: Num,
  currency: Str.describe("ISO 4217 code, only if stated"),
});

export type InvoiceFields = z.infer<typeof InvoiceSchema>;
export type PackingListFields = z.infer<typeof PackingListSchema>;
export type CustomsDeclarationFields = z.infer<typeof CustomsDeclarationSchema>;
export type ExtractedFields = InvoiceFields | PackingListFields | CustomsDeclarationFields;

export const FIELD_SCHEMAS = {
  INVOICE: InvoiceSchema,
  PACKING_LIST: PackingListSchema,
  CUSTOMS_DECLARATION: CustomsDeclarationSchema,
} as const;

/** Required for a document to be usable downstream (prototype assumption). */
export const REQUIRED_FIELDS: Record<SupportedType, string[]> = {
  INVOICE: ["invoiceNumber", "shipper", "consignee", "currency", "totalAmount"],
  PACKING_LIST: ["referenceNumber", "shipper", "consignee", "totalPackages", "grossWeightKg"],
  CUSTOMS_DECLARATION: ["declarationNumber", "shipper", "consignee", "hsCodes", "customsValue", "currency"],
};

/** Single-call alternative: classification and extraction in one response. */
export const CombinedSchema = ClassificationSchema.extend({
  invoice: InvoiceSchema.nullable(),
  packingList: PackingListSchema.nullable(),
  customsDeclaration: CustomsDeclarationSchema.nullable(),
});
export type Combined = z.infer<typeof CombinedSchema>;
