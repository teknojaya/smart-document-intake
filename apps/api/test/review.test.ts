import { describe, expect, it } from "vitest";
import { blockingIssues, ungroundedErrors, validateReviewed } from "../src/modules/review/review.service";

const TEXT = "COMMERCIAL INVOICE Invoice No. INV-1 Shipper Sakura Parts Consignee PT Maju Total USD 7,140.00";
const ai = { invoiceNumber: "INV-1", shipper: "Sakura Parts", consignee: "PT Maju", invoiceDate: null, currency: "USD", totalAmount: 7140, lineItems: [] };

describe("review validation", () => {
  it("AI output that matches the text has no blocking issues", () => {
    const issues = validateReviewed("INVOICE", ai, TEXT, ai);
    expect(blockingIssues(issues)).toEqual([]);
    expect(ungroundedErrors(issues)).toEqual([]);
  });
  it("removing a required field blocks approval", () => {
    const issues = validateReviewed("INVOICE", { ...ai, consignee: null }, TEXT, ai);
    expect(blockingIssues(issues).map((i) => i.field)).toContain("consignee");
  });
  it("a value typed by the reviewer that is not in the text is a warning, not an error", () => {
    const issues = validateReviewed("INVOICE", { ...ai, shipper: "Sakura Precision Parts Co., Ltd." }, TEXT, ai);
    expect(ungroundedErrors(issues)).toEqual([]);
    expect(issues.find((i) => i.field === "shipper")?.severity).toBe("warning");
  });
  it("an untouched AI value that is not in the text stays an error needing acknowledgement", () => {
    const invented = { ...ai, shipper: "Invented Corp" };
    const issues = validateReviewed("INVOICE", invented, TEXT, invented);
    expect(ungroundedErrors(issues).map((i) => i.field)).toContain("shipper");
    expect(blockingIssues(issues)).toEqual([]);
  });
});
