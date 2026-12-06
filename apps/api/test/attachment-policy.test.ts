import { describe, expect, it } from "vitest";
import { detectMime, evaluateAttachment, sanitizeFilename, subjectMatchesMarker } from "../src/modules/ingestion/attachment-policy";

const policy = { maxBytes: 1024, allowedTypes: ["application/pdf", "image/png", "image/jpeg", "image/tiff"] };
const pdf = Buffer.from("%PDF-1.7\n%synthetic\n");
const png = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0]);
const exe = Buffer.from("MZ\x90\x00 fake executable");

describe("detectMime", () => {
  it("detects by magic bytes", () => {
    expect(detectMime(pdf)?.mime).toBe("application/pdf");
    expect(detectMime(png)?.mime).toBe("image/png");
    expect(detectMime(exe)).toBeUndefined();
  });
});

describe("evaluateAttachment", () => {
  it("accepts a PDF", () => {
    expect(evaluateAttachment({ filename: "a.pdf", contentType: "application/pdf", content: pdf }, policy)).toMatchObject({ outcome: "ACCEPT", extension: "pdf" });
  });
  it("accepts a PDF sent as application/octet-stream without a mismatch note", () => {
    const d = evaluateAttachment({ filename: "a.bin", contentType: "application/octet-stream", content: pdf }, policy);
    expect(d).toMatchObject({ outcome: "ACCEPT", detectedMime: "application/pdf" });
    expect(d.outcome === "ACCEPT" && d.note).toBeFalsy();
  });
  it("rejects an executable renamed to .pdf (does not trust filename or Content-Type)", () => {
    expect(evaluateAttachment({ filename: "invoice.pdf", contentType: "application/pdf", content: exe }, policy).outcome).toBe("REJECTED_TYPE");
  });
  it("ignores inline cid images such as signature logos", () => {
    expect(evaluateAttachment({ filename: "logo.png", contentType: "image/png", related: true, contentId: "<logo>", content: png }, policy).outcome).toBe("IGNORED_INLINE");
  });
  it("does NOT ignore a PDF just because its disposition is inline", () => {
    expect(evaluateAttachment({ filename: "a.pdf", contentType: "application/pdf", contentDisposition: "inline", content: pdf }, policy).outcome).toBe("ACCEPT");
  });
  it("accepts an image that is a real attachment (possible scanned document)", () => {
    expect(evaluateAttachment({ filename: "scan.png", contentType: "image/png", contentDisposition: "attachment", content: png }, policy).outcome).toBe("ACCEPT");
  });
  it("rejects empty and oversized files", () => {
    expect(evaluateAttachment({ contentType: "application/pdf", content: Buffer.alloc(0) }, policy).outcome).toBe("REJECTED_SIZE");
    expect(evaluateAttachment({ contentType: "application/pdf", content: Buffer.concat([pdf, Buffer.alloc(2000)]) }, policy).outcome).toBe("REJECTED_SIZE");
  });
  it("rejects a detected type that is not in the allow-list", () => {
    expect(evaluateAttachment({ contentType: "image/png", contentDisposition: "attachment", filename: "x.png", content: png }, { ...policy, allowedTypes: ["application/pdf"] }).outcome).toBe("REJECTED_TYPE");
  });
});

describe("sanitizeFilename", () => {
  it("strips directory components and control characters", () => {
    expect(sanitizeFilename("../../etc/passwd")).toBe("passwd");
    expect(sanitizeFilename("C:\\x\\inv\u0000oice.pdf")).toBe("invoice.pdf");
    expect(sanitizeFilename(undefined)).toBe("unnamed");
  });
});

describe("subjectMatchesMarker", () => {
  it("requires the exact, case-sensitive marker", () => {
    expect(subjectMatchesMarker("SDI-TEST Invoice", "SDI-TEST")).toBe(true);
    expect(subjectMatchesMarker("sdi-test invoice", "SDI-TEST")).toBe(false);
    expect(subjectMatchesMarker(undefined, "SDI-TEST")).toBe(false);
  });
});
