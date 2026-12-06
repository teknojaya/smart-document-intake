import { editDistance } from "../../lib/text-metrics";
import type { CustomsDeclarationFields, ExtractedFields, InvoiceFields, PackingListFields, SupportedType } from "./schemas";
import { REQUIRED_FIELDS } from "./schemas";

export type Severity = "error" | "warning";
export interface ValidationIssue {
  field: string;
  code: "MISSING_REQUIRED" | "UNGROUNDED_VALUE" | "INVALID_FORMAT" | "RULE_VIOLATION" | "INCONSISTENT_TOTAL";
  severity: Severity;
  message: string;
}

// ------------------------------------------------------------------ normalisation
const norm = (s: string) => s.normalize("NFKC").toLowerCase().replace(/\s+/g, "");

/**
 * Every number printed in the text, under BOTH common conventions, because the
 * same pipeline sees Japanese/English documents (1,500,000.50) and Indonesian or
 * European ones (1.500.000,50). Each token yields all plausible readings.
 */
export function numbersInText(text: string): number[] {
  const t = text.normalize("NFKC");
  const out: number[] = [];
  for (const m of t.matchAll(/\d[\d.,]*\d|\d/g)) {
    const tok = m[0];
    const candidates = [
      tok.replace(/,/g, ""), // 1,500,000.50
      tok.replace(/\./g, "").replace(/,/g, "."), // 1.500.000,50
    ];
    for (const c of candidates) {
      const n = Number(c);
      if (Number.isFinite(n)) out.push(n);
    }
  }
  return out;
}

/** Best similarity (0..1) of `needle` to any same-length window of `hay` (both normalised). */
export function fuzzyContains(hay: string, needle: string): number {
  const h = norm(hay);
  const n = norm(needle);
  if (!n) return 1;
  if (h.includes(n)) return 1;
  if (n.length > 80) return 0;
  const hc = [...h];
  const nc = [...n];
  let best = Infinity;
  for (let i = 0; i + nc.length <= hc.length; i++) {
    best = Math.min(best, editDistance(hc.slice(i, i + nc.length).join(""), n));
    if (best === 0) break;
  }
  return best === Infinity ? 0 : 1 - best / nc.length;
}

const MONTHS = ["jan", "feb", "mar", "apr", "may", "jun", "jul", "aug", "sep", "oct", "nov", "dec"];
function dateGrounded(text: string, iso: string): boolean {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(iso);
  if (!m) return false;
  const [, y, mm, dd] = m;
  const mi = Number(mm);
  const di = Number(dd);
  const mon = MONTHS[mi - 1]!;
  const t = norm(text);
  const candidates = [
    `${y}-${mm}-${dd}`, `${y}/${mm}/${dd}`, `${y}.${mm}.${dd}`, `${y}/${mi}/${di}`,
    `${y}年${mi}月${di}日`, `${y}年${mm}月${dd}日`,
    `${dd}${mon}${y}`, `${di}${mon}${y}`, `${mon}${di},${y}`, `${mon}${dd},${y}`,
    `${dd}/${mm}/${y}`, `${mm}/${dd}/${y}`, `${dd}.${mm}.${y}`,
  ];
  // Also accept full month names ("18 November 2026").
  return candidates.some((c) => t.includes(c)) || new RegExp(`${di}${mon}[a-z]*${y}`).test(t);
}

const CURRENCY_SIGNS: Record<string, string[]> = { JPY: ["jpy", "¥", "円", "yen"], USD: ["usd", "us$"], EUR: ["eur", "€"], IDR: ["idr", "rp"], CNY: ["cny", "rmb", "元"], SGD: ["sgd", "s$"] };
const COUNTRY_NAMES: Record<string, string[]> = { JP: ["jp", "japan", "日本"], ID: ["id", "indonesia", "インドネシア"], CN: ["cn", "china", "中国"], US: ["us", "usa", "unitedstates", "米国"], KR: ["kr", "korea", "韓国"], TH: ["th", "thailand", "タイ"], VN: ["vn", "vietnam", "ベトナム"], SG: ["sg", "singapore", "シンガポール"], MY: ["my", "malaysia", "マレーシア"], TW: ["tw", "taiwan", "台湾"], DE: ["de", "germany", "ドイツ"] };
const ISO_CURRENCIES = new Set(["JPY", "USD", "EUR", "IDR", "CNY", "SGD", "GBP", "AUD", "HKD", "KRW", "THB", "MYR", "VND", "TWD", "PHP", "INR", "CHF", "CAD", "NZD"]);

// ------------------------------------------------------------------ grounding
/**
 * "No fabricated values": every non-null value must be traceable to the source
 * text. Strings: exact or fuzzy (>= 0.85, tolerates OCR noise) match. Numbers:
 * must appear as a printed number. Dates, currencies, countries, HS codes:
 * format-aware matching. A value that cannot be found is flagged for review.
 */
export function groundingIssues(type: SupportedType, f: ExtractedFields, text: string): ValidationIssue[] {
  const issues: ValidationIssue[] = [];
  const nums = numbersInText(text);
  const t = norm(text);
  const ungrounded = (field: string, value: unknown) =>
    issues.push({ field, code: "UNGROUNDED_VALUE", severity: "error", message: `Value ${JSON.stringify(value)} was not found in the document text` });
  const str = (field: string, v: string | null | undefined) => {
    if (v != null && v.trim() && fuzzyContains(text, v) < 0.85) ungrounded(field, v);
  };
  const num = (field: string, v: number | null | undefined) => {
    if (v != null && !nums.some((n) => Math.abs(n - v) < 0.005)) ungrounded(field, v);
  };
  const cur = (field: string, v: string | null | undefined) => {
    if (v == null) return;
    const signs = CURRENCY_SIGNS[v.toUpperCase()] ?? [v.toLowerCase()];
    if (!signs.some((s) => t.includes(s))) ungrounded(field, v);
  };

  if (type === "INVOICE") {
    const x = f as InvoiceFields;
    str("invoiceNumber", x.invoiceNumber);
    str("shipper", x.shipper);
    str("consignee", x.consignee);
    if (x.invoiceDate && !dateGrounded(text, x.invoiceDate)) ungrounded("invoiceDate", x.invoiceDate);
    cur("currency", x.currency);
    num("totalAmount", x.totalAmount);
    x.lineItems.forEach((l, i) => {
      str(`lineItems[${i}].description`, l.description);
      num(`lineItems[${i}].quantity`, l.quantity);
      num(`lineItems[${i}].unitPrice`, l.unitPrice);
      num(`lineItems[${i}].amount`, l.amount);
    });
  } else if (type === "PACKING_LIST") {
    const x = f as PackingListFields;
    str("referenceNumber", x.referenceNumber);
    str("shipper", x.shipper);
    str("consignee", x.consignee);
    num("totalPackages", x.totalPackages);
    num("grossWeightKg", x.grossWeightKg);
    num("netWeightKg", x.netWeightKg);
    x.lineItems.forEach((l, i) => {
      str(`lineItems[${i}].description`, l.description);
      num(`lineItems[${i}].quantity`, l.quantity);
      num(`lineItems[${i}].packages`, l.packages);
      num(`lineItems[${i}].netWeightKg`, l.netWeightKg);
      num(`lineItems[${i}].grossWeightKg`, l.grossWeightKg);
    });
  } else {
    const x = f as CustomsDeclarationFields;
    str("declarationNumber", x.declarationNumber);
    str("shipper", x.shipper);
    str("consignee", x.consignee);
    const digits = t.replace(/[.\-]/g, "");
    x.hsCodes.forEach((c, i) => {
      if (!digits.includes(c.replace(/[^\d]/g, ""))) ungrounded(`hsCodes[${i}]`, c);
    });
    if (x.countryOfOrigin) {
      const names = COUNTRY_NAMES[x.countryOfOrigin.toUpperCase()] ?? [x.countryOfOrigin.toLowerCase()];
      if (!names.some((n) => t.includes(n))) ungrounded("countryOfOrigin", x.countryOfOrigin);
    }
    num("customsValue", x.customsValue);
    cur("currency", x.currency);
  }
  return issues;
}

// ------------------------------------------------------------------ business rules
const close = (a: number, b: number, tol = 0.01) => Math.abs(a - b) <= Math.max(tol, Math.abs(b) * 0.001);

export function businessRuleIssues(type: SupportedType, f: ExtractedFields, today = new Date()): ValidationIssue[] {
  const issues: ValidationIssue[] = [];
  const add = (field: string, code: ValidationIssue["code"], severity: Severity, message: string) => issues.push({ field, code, severity, message });
  const rec = f as unknown as Record<string, unknown>;

  for (const field of REQUIRED_FIELDS[type]) {
    const v = rec[field];
    if (v == null || (typeof v === "string" && !v.trim()) || (Array.isArray(v) && v.length === 0)) {
      add(field, "MISSING_REQUIRED", "error", `${field} is required but was not found`);
    }
  }
  const currency = rec.currency as string | null | undefined;
  if (currency && !ISO_CURRENCIES.has(currency.toUpperCase())) add("currency", "INVALID_FORMAT", "error", `"${currency}" is not a recognised ISO 4217 code`);

  if (type === "INVOICE") {
    const x = f as InvoiceFields;
    if (x.invoiceDate) {
      const d = new Date(`${x.invoiceDate}T00:00:00Z`);
      if (!/^\d{4}-\d{2}-\d{2}$/.test(x.invoiceDate) || Number.isNaN(d.getTime())) add("invoiceDate", "INVALID_FORMAT", "error", "Date is not a valid YYYY-MM-DD date");
      else if (d.getTime() > today.getTime() + 31 * 864e5) add("invoiceDate", "RULE_VIOLATION", "warning", "Invoice date is more than a month in the future");
    }
    if (x.totalAmount != null && x.totalAmount <= 0) add("totalAmount", "RULE_VIOLATION", "error", "Total amount must be positive");
    x.lineItems.forEach((l, i) => {
      if (l.quantity != null && l.unitPrice != null && l.amount != null && !close(l.quantity * l.unitPrice, l.amount)) {
        add(`lineItems[${i}].amount`, "RULE_VIOLATION", "error", `quantity x unit price (${l.quantity} x ${l.unitPrice}) does not equal amount ${l.amount}`);
      }
    });
    const amounts = x.lineItems.map((l) => l.amount).filter((a): a is number => a != null);
    if (x.totalAmount != null && amounts.length && amounts.length === x.lineItems.length) {
      const sum = amounts.reduce((a, b) => a + b, 0);
      if (sum > x.totalAmount + 0.01) add("totalAmount", "INCONSISTENT_TOTAL", "error", `Line items sum to ${sum}, more than the total ${x.totalAmount}`);
      else if (!close(sum, x.totalAmount)) add("totalAmount", "INCONSISTENT_TOTAL", "warning", `Line items sum to ${sum}; total ${x.totalAmount} includes ${Math.round((x.totalAmount - sum) * 100) / 100} of other charges (e.g. freight)`);
    }
  } else if (type === "PACKING_LIST") {
    const x = f as PackingListFields;
    if (x.grossWeightKg != null && x.netWeightKg != null && x.netWeightKg > x.grossWeightKg) add("netWeightKg", "RULE_VIOLATION", "error", "Net weight exceeds gross weight");
    if (x.totalPackages != null && (x.totalPackages <= 0 || !Number.isInteger(x.totalPackages))) add("totalPackages", "RULE_VIOLATION", "error", "Package count must be a positive whole number");
    const sumOf = (k: "packages" | "netWeightKg" | "grossWeightKg") => {
      const v = x.lineItems.map((l) => l[k]);
      return v.length && v.every((n) => n != null) ? (v as number[]).reduce((a, b) => a + b, 0) : undefined;
    };
    const checks: [keyof PackingListFields, number | undefined, number | null][] = [
      ["totalPackages", sumOf("packages"), x.totalPackages],
      ["netWeightKg", sumOf("netWeightKg"), x.netWeightKg],
      ["grossWeightKg", sumOf("grossWeightKg"), x.grossWeightKg],
    ];
    for (const [field, s, total] of checks) {
      if (s !== undefined && total != null && !close(s, total, 0.05)) add(String(field), "INCONSISTENT_TOTAL", "warning", `Line items sum to ${Math.round(s * 100) / 100} but total is ${total}`);
    }
  } else {
    const x = f as CustomsDeclarationFields;
    x.hsCodes.forEach((c, i) => {
      const d = c.replace(/[.\s-]/g, "");
      if (!/^\d{6,10}$/.test(d)) add(`hsCodes[${i}]`, "INVALID_FORMAT", "error", `"${c}" is not a 6-10 digit HS code`);
    });
    if (x.countryOfOrigin && !/^[A-Z]{2}$/.test(x.countryOfOrigin)) add("countryOfOrigin", "INVALID_FORMAT", "error", "Country of origin must be an ISO 3166-1 alpha-2 code");
    if (x.customsValue != null && x.customsValue <= 0) add("customsValue", "RULE_VIOLATION", "error", "Customs value must be positive");
  }
  return issues;
}
