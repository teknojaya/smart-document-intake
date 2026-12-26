/**
 * Storage abstraction. The rest of the application only knows "keys", never
 * file-system paths, so the local implementation can later be replaced by an
 * S3-compatible object store hosted in Indonesia without touching callers.
 */
export interface StoredObject {
  key: string;
  sizeBytes: number;
  /** false when the object already existed (content-addressed write is idempotent). */
  created: boolean;
}

export interface DocumentStorage {
  /** Store bytes under a key derived from their SHA-256 hash. */
  putContentAddressed(content: Buffer, sha256: string, extension: string): Promise<StoredObject>;
  get(key: string): Promise<Buffer>;
  exists(key: string): Promise<boolean>;
  /** Remove an object. Returns false if it did not exist. */
  delete(key: string): Promise<boolean>;
}
