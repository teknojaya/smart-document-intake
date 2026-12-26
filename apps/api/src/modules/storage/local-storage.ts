import fs from "node:fs/promises";
import path from "node:path";
import crypto from "node:crypto";
import type { DocumentStorage, StoredObject } from "./storage";

const KEY_RE = /^[0-9a-f]{2}\/[0-9a-f]{64}\.(pdf|png|jpg|tif)$/;
const EXT_RE = /^(pdf|png|jpg|tif)$/;

/**
 * Local-disk storage for the prototype.
 * - Content-addressed: key = <first 2 hex chars>/<sha256>.<ext>. The original
 *   (attacker-controlled) filename is never used as a path.
 * - Atomic: write to a temp file then rename, so a crash never leaves a
 *   half-written document under a valid key.
 * - Private: directories 0700, files 0600.
 */
export class LocalDocumentStorage implements DocumentStorage {
  constructor(private readonly rootDir: string) {}

  private resolveKey(key: string): string {
    if (!KEY_RE.test(key)) throw new Error("Invalid storage key");
    const full = path.resolve(this.rootDir, key);
    // Defence in depth against path traversal even though the regex already blocks it.
    if (!full.startsWith(path.resolve(this.rootDir) + path.sep)) {
      throw new Error("Storage key escapes the storage root");
    }
    return full;
  }

  async putContentAddressed(content: Buffer, sha256: string, extension: string): Promise<StoredObject> {
    if (!/^[0-9a-f]{64}$/.test(sha256)) throw new Error("Invalid SHA-256");
    if (!EXT_RE.test(extension)) throw new Error("Invalid extension");
    const actual = crypto.createHash("sha256").update(content).digest("hex");
    if (actual !== sha256) throw new Error("Content does not match the supplied hash");

    const key = `${sha256.slice(0, 2)}/${sha256}.${extension}`;
    const full = this.resolveKey(key);
    if (await this.exists(key)) return { key, sizeBytes: content.length, created: false };

    await fs.mkdir(path.dirname(full), { recursive: true, mode: 0o700 });
    const tmp = `${full}.${process.pid}.${crypto.randomUUID()}.tmp`;
    await fs.writeFile(tmp, content, { mode: 0o600, flag: "wx" });
    await fs.rename(tmp, full);
    return { key, sizeBytes: content.length, created: true };
  }

  async get(key: string): Promise<Buffer> {
    return fs.readFile(this.resolveKey(key));
  }

  async exists(key: string): Promise<boolean> {
    try {
      await fs.access(this.resolveKey(key));
      return true;
    } catch {
      return false;
    }
  }

  async delete(key: string): Promise<boolean> {
    try {
      await fs.unlink(this.resolveKey(key));
      return true;
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === "ENOENT") return false;
      throw err;
    }
  }
}
