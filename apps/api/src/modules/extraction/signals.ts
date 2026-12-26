/**
 * Deterministic "this might be a logistics document" signals.
 *
 * The model's self-reported confidence is NOT calibrated, so it is not enough to
 * decide that a document is unrelated. A document is only routed to UNSUPPORTED
 * when the model says OTHER *and* none of these signals is present. Anything
 * ambiguous (continuation pages, partial scans, documents mentioning invoices or
 * customs terms) goes to a person instead of being set aside.
 *
 * Patterns are deliberately specific phrases: a generic notice that says "thank
 * you for your continued support" or "shipments are not affected" must not match.
 */
const SIGNALS: [string, RegExp][] = [
  ["invoice term", /\b(commercial|proforma|pro-forma|tax)\s+invoice\b|\binvoice\s+(no|number|date)\b|\bfaktur\b|請求書|インボイス|送り状/i],
  ["packing term", /\bpacking\s+list\b|\bgross\s+weight\b|\bnet\s+weight\b|\bcartons?\b|包装明細|パッキングリスト|総重量|純重量/i],
  ["customs term", /\bcustoms\b|\bhs\s*code\b|\bexport\s+declaration\b|\bimport\s+declaration\b|\bpabean\b|\bPEB\b|\bPIB\b|輸出申告|輸入申告|税関/i],
  ["trade term", /\bconsignee\b|\bshipper\b|\bbill\s+of\s+lading\b|\bincoterms?\b|\b(FOB|CIF|CFR|EXW|DAP|DDP)\b|荷受人|荷送人/],
  ["continuation page", /\(continued\)|\bcontinued\s+(from|on)\b|\bcarried\s+forward\b|\bpage\s+\d+\s+of\s+\d+\b|続き|前頁より|次頁へ/i],
];

/** Names of logistics signals found in the text (empty = none). */
export function logisticsSignals(text: string): string[] {
  return SIGNALS.filter(([, re]) => re.test(text)).map(([name]) => name);
}
