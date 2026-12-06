/**
 * Pure attachment rules: no I/O, so they are fully unit-testable.
 * The declared Content-Type from the email is NOT trusted; the format is
 * detected from the first bytes of the file ("magic numbers").
 */
export type AttachmentDecision =
  | { outcome: "ACCEPT"; detectedMime: string; extension: string; note?: string }
  | { outcome: "IGNORED_INLINE" | "REJECTED_TYPE" | "REJECTED_SIZE"; detectedMime?: string; reason: string };

export interface AttachmentInput {
  filename?: string;
  contentType: string;
  contentDisposition?: string;
  /** mailparser sets this for parts referenced from the HTML body (cid: images). */
  related?: boolean;
  contentId?: string;
  content: Buffer;
}

export interface AttachmentPolicy {
  maxBytes: number;
  allowedTypes: string[];
}

const SIGNATURES: { mime: string; ext: string; test: (b: Buffer) => boolean }[] = [
  { mime: "application/pdf", ext: "pdf", test: (b) => b.subarray(0, 1024).includes("%PDF-") },
  { mime: "image/png", ext: "png", test: (b) => b.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])) },
  { mime: "image/jpeg", ext: "jpg", test: (b) => b.length > 3 && b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff },
  {
    mime: "image/tiff",
    ext: "tif",
    test: (b) =>
      b.subarray(0, 4).equals(Buffer.from([0x49, 0x49, 0x2a, 0x00])) ||
      b.subarray(0, 4).equals(Buffer.from([0x4d, 0x4d, 0x00, 0x2a])),
  },
];

export function detectMime(content: Buffer): { mime: string; ext: string } | undefined {
  // PDF spec allows junk before %PDF- within the first 1024 bytes; the others must start at 0.
  const hit = SIGNATURES.find((s) => s.test(content));
  return hit ? { mime: hit.mime, ext: hit.ext } : undefined;
}

export function isInlineImage(a: AttachmentInput): boolean {
  const isImage = a.contentType.toLowerCase().startsWith("image/");
  if (!isImage) return false; // an "inline" PDF (Apple Mail does this) is still a document
  return a.related === true || (a.contentDisposition ?? "").toLowerCase() === "inline" || !!a.contentId && !a.filename;
}

export function evaluateAttachment(a: AttachmentInput, policy: AttachmentPolicy): AttachmentDecision {
  if (isInlineImage(a)) {
    return { outcome: "IGNORED_INLINE", reason: "Inline/embedded image (e.g. logo or signature)" };
  }
  if (a.content.length === 0) {
    return { outcome: "REJECTED_SIZE", reason: "Empty attachment" };
  }
  if (a.content.length > policy.maxBytes) {
    return { outcome: "REJECTED_SIZE", reason: `Attachment larger than ${policy.maxBytes} bytes` };
  }
  const detected = detectMime(a.content);
  if (!detected) {
    return { outcome: "REJECTED_TYPE", reason: `Unrecognised content (declared ${a.contentType})` };
  }
  if (!policy.allowedTypes.includes(detected.mime)) {
    return { outcome: "REJECTED_TYPE", detectedMime: detected.mime, reason: `${detected.mime} is not an allowed type` };
  }
  const declared = a.contentType.toLowerCase();
  const note =
    declared !== detected.mime && declared !== "application/octet-stream"
      ? `Declared ${declared} but content is ${detected.mime}`
      : undefined;
  return { outcome: "ACCEPT", detectedMime: detected.mime, extension: detected.ext, note };
}

/** Filenames are display data only. Strip paths and control characters. */
export function sanitizeFilename(name: string | undefined): string {
  const base = (name ?? "unnamed").split(/[\\/]/).pop() ?? "unnamed";
  const clean = base.replace(/[\u0000-\u001F\u007F]/g, "").trim();
  return (clean || "unnamed").slice(0, 200);
}

/**
 * Subject marker check, done in code even though the IMAP SEARCH already
 * filtered: server-side SEARCH is a case-insensitive substring match that we
 * do not control, so this is the authoritative rule.
 */
export function subjectMatchesMarker(subject: string | undefined, marker: string): boolean {
  return !!subject && subject.includes(marker);
}
