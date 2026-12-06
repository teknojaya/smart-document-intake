import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import crypto from "node:crypto";
import { describe, expect, it } from "vitest";
import { assertSafeMailbox } from "../src/config/env";
import { registerSecret, sanitizeText } from "../src/lib/sanitize";
import { LocalDocumentStorage } from "../src/modules/storage/local-storage";

describe("assertSafeMailbox", () => {
  it.each(["INBOX", "inbox", "[Gmail]/All Mail", "[Gmail]/Sent Mail", "[Google Mail]/Trash", "", "*"])("refuses %j", (m) => {
    expect(() => assertSafeMailbox(m)).toThrow();
  });
  it("allows the dedicated label", () => {
    expect(() => assertSafeMailbox("SmartDocumentIntake")).not.toThrow();
  });
});

describe("sanitizeText", () => {
  it("masks registered secrets (with and without spaces) and email addresses", () => {
    registerSecret("abcd efgh ijkl mnop");
    const out = sanitizeText("login abcd efgh ijkl mnop / abcdefghijklmnop failed for someone@example.com");
    expect(out).not.toContain("abcd efgh");
    expect(out).not.toContain("abcdefghijklmnop");
    expect(out).toContain("s***@example.com");
  });
});

describe("LocalDocumentStorage", () => {
  it("is content-addressed, idempotent and private", async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), "sdi-storage-"));
    const s = new LocalDocumentStorage(dir);
    const buf = Buffer.from("%PDF-1.7 synthetic");
    const hash = crypto.createHash("sha256").update(buf).digest("hex");
    const a = await s.putContentAddressed(buf, hash, "pdf");
    const b = await s.putContentAddressed(buf, hash, "pdf");
    expect(a.created).toBe(true);
    expect(b.created).toBe(false);
    expect(a.key).toBe(`${hash.slice(0, 2)}/${hash}.pdf`);
    expect((await s.get(a.key)).equals(buf)).toBe(true);
    const mode = (await fs.stat(path.join(dir, a.key))).mode & 0o777;
    expect(mode).toBe(0o600);
    await fs.rm(dir, { recursive: true });
  });
  it("rejects wrong hashes and traversal keys", async () => {
    const s = new LocalDocumentStorage(os.tmpdir());
    await expect(s.putContentAddressed(Buffer.from("x"), "0".repeat(64), "pdf")).rejects.toThrow();
    await expect(s.get("../../etc/passwd")).rejects.toThrow();
  });
});
