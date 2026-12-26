import fs from "node:fs";
import path from "node:path";
import { z } from "zod";

/** Repository root (apps/api/src/config -> ../../../..). */
export const REPO_ROOT = path.resolve(import.meta.dirname, "../../../..");

const rootEnv = path.join(REPO_ROOT, ".env");
if (fs.existsSync(rootEnv)) process.loadEnvFile(rootEnv);

/**
 * Mailboxes the application must never open, whatever the configuration says.
 * The App Password grants access to the whole account, so the restriction to
 * one label is enforced here, in code.
 */
export function assertSafeMailbox(mailbox: string): void {
  const m = mailbox.trim();
  const lower = m.toLowerCase();
  if (!m) throw new Error("IMAP_MAILBOX must be set; there is no default mailbox.");
  if (lower === "inbox" || lower.startsWith("inbox/")) {
    throw new Error("IMAP_MAILBOX may not be INBOX. Only the dedicated label is allowed.");
  }
  if (lower.startsWith("[gmail]") || lower.startsWith("[google mail]")) {
    throw new Error("IMAP_MAILBOX may not be a Gmail system folder (All Mail, Sent, Trash...).");
  }
  if (m.includes("*") || m.includes("%")) {
    throw new Error("IMAP_MAILBOX may not contain wildcards.");
  }
}

const bool = z
  .string()
  .transform((v) => v.trim().toLowerCase())
  .pipe(z.enum(["true", "false"]))
  .transform((v) => v === "true");

const EnvSchema = z.object({
  IMAP_HOST: z.string().min(1),
  IMAP_PORT: z.coerce.number().int().positive(),
  IMAP_SECURE: bool,
  IMAP_USER: z.string().default(""),
  IMAP_PASSWORD: z.string().default(""),
  IMAP_MAILBOX: z.string().min(1),
  IMAP_POLL_INTERVAL_SECONDS: z.coerce.number().int().min(10).default(30),
  IMAP_SUBJECT_MARKER: z.string().min(3).default("SDI-TEST"),
  IMAP_MAX_MESSAGES_PER_POLL: z.coerce.number().int().min(1).max(500).default(50),
  IMAP_MAX_MESSAGE_BYTES: z.coerce.number().int().positive().default(30 * 1024 * 1024),
  IMAP_SESSION_TIMEOUT_SECONDS: z.coerce.number().int().min(30).default(300),
  IMAP_RETRY_ATTEMPTS: z.coerce.number().int().min(1).max(10).default(3),

  ATTACHMENT_MAX_BYTES: z.coerce.number().int().positive().default(15 * 1024 * 1024),
  ATTACHMENT_ALLOWED_TYPES: z
    .string()
    .default("application/pdf,image/png,image/jpeg,image/tiff")
    .transform((s) => s.split(",").map((t) => t.trim().toLowerCase()).filter(Boolean)),

  STORAGE_DIR: z.string().default("./storage/attachments"),

  OCR_URL: z.string().default("http://127.0.0.1:8868"),
  OCR_TIMEOUT_SECONDS: z.coerce.number().int().min(5).default(180),
  PDF_MAX_PAGES: z.coerce.number().int().min(1).max(200).default(20),
  PDF_PARSE_TIMEOUT_SECONDS: z.coerce.number().int().min(1).default(30),
  TEXT_MIN_CHARS_PER_PAGE: z.coerce.number().int().min(0).default(30),
  TEXT_MIN_QUALITY: z.coerce.number().min(0).max(1).default(0.8),
  OCR_MIN_CONFIDENCE: z.coerce.number().min(0).max(1).default(0.85),
  TEXT_MAX_CHARS: z.coerce.number().int().min(1000).default(60000),

  LLM_PROVIDER: z.enum(["ollama", "openai-compatible"]).default("ollama"),
  LLM_BASE_URL: z.string().default("http://127.0.0.1:11534"),
  LLM_MODEL: z.string().default("qwen2.5:7b"),
  LLM_TIMEOUT_SECONDS: z.coerce.number().int().min(5).default(240),
  LLM_NUM_CTX: z.coerce.number().int().min(2048).default(8192),
  LLM_KEEP_ALIVE: z.string().default("30m"),
  LLM_API_KEY: z.string().default(""),
  ANALYSIS_MODE: z.enum(["two-step", "combined"]).default("two-step"),
  DATABASE_URL: z.string().url(),
  REDIS_URL: z.string().default("redis://127.0.0.1:56379"),
  API_PORT: z.coerce.number().int().default(4100),
  API_HOST: z.string().default("127.0.0.1"),

  // Phase 5: queue and workers
  WORKER_CONCURRENCY: z.coerce.number().int().min(1).max(16).default(1),
  JOB_ATTEMPTS: z.coerce.number().int().min(1).max(10).default(4),
  JOB_BACKOFF_MS: z.coerce.number().int().min(1000).default(15000),
  RECOVERY_INTERVAL_SECONDS: z.coerce.number().int().min(10).default(60),
  STALE_PROCESSING_SECONDS: z.coerce.number().int().min(30).default(120),
  POLLING_ENABLED: z.enum(["true", "false"]).default("true").transform((v) => v === "true"),

  // Phase 6: review portal (single local reviewer account; secrets never logged)
  PORTAL_USER: z.string().default("reviewer"),
  PORTAL_PASSWORD: z.string().default(""),
  SESSION_SECRET: z.string().default(""),
  SESSION_HOURS: z.coerce.number().int().min(1).max(72).default(12),
  LOG_LEVEL: z.enum(["fatal", "error", "warn", "info", "debug", "trace"]).default("info"),
});

export type AppConfig = ReturnType<typeof loadConfig>;

let cached: AppConfig | undefined;

export function loadConfig() {
  const parsed = EnvSchema.safeParse(process.env);
  if (!parsed.success) {
    // Report only the variable names, never their values.
    const names = parsed.error.issues.map((i) => i.path.join(".")).join(", ");
    throw new Error(`Invalid configuration for: ${names}`);
  }
  const e = parsed.data;
  assertSafeMailbox(e.IMAP_MAILBOX);
  if (e.IMAP_HOST === "imap.gmail.com" && (!e.IMAP_SECURE || e.IMAP_PORT !== 993)) {
    throw new Error("Gmail IMAP must use implicit TLS on port 993.");
  }
  return {
    imap: {
      host: e.IMAP_HOST,
      port: e.IMAP_PORT,
      secure: e.IMAP_SECURE,
      user: e.IMAP_USER,
      password: e.IMAP_PASSWORD,
      mailbox: e.IMAP_MAILBOX.trim(),
      pollIntervalSeconds: e.IMAP_POLL_INTERVAL_SECONDS,
      subjectMarker: e.IMAP_SUBJECT_MARKER,
      maxMessagesPerPoll: e.IMAP_MAX_MESSAGES_PER_POLL,
      maxMessageBytes: e.IMAP_MAX_MESSAGE_BYTES,
      sessionTimeoutMs: e.IMAP_SESSION_TIMEOUT_SECONDS * 1000,
      retryAttempts: e.IMAP_RETRY_ATTEMPTS,
    },
    attachments: {
      maxBytes: e.ATTACHMENT_MAX_BYTES,
      allowedTypes: e.ATTACHMENT_ALLOWED_TYPES,
    },
    storageDir: path.resolve(REPO_ROOT, e.STORAGE_DIR),
    ocr: { url: e.OCR_URL, timeoutMs: e.OCR_TIMEOUT_SECONDS * 1000 },
    llm: {
      provider: e.LLM_PROVIDER,
      baseUrl: e.LLM_BASE_URL,
      model: e.LLM_MODEL,
      timeoutMs: e.LLM_TIMEOUT_SECONDS * 1000,
      numCtx: e.LLM_NUM_CTX,
      keepAlive: e.LLM_KEEP_ALIVE,
      apiKey: e.LLM_API_KEY,
      analysisMode: e.ANALYSIS_MODE,
    },
    text: {
      maxPages: e.PDF_MAX_PAGES,
      parseTimeoutMs: e.PDF_PARSE_TIMEOUT_SECONDS * 1000,
      minCharsPerPage: e.TEXT_MIN_CHARS_PER_PAGE,
      minTextQuality: e.TEXT_MIN_QUALITY,
      minOcrConfidence: e.OCR_MIN_CONFIDENCE,
      maxTextChars: e.TEXT_MAX_CHARS,
    },
    databaseUrl: e.DATABASE_URL,
    redisUrl: e.REDIS_URL,
    apiPort: e.API_PORT,
    apiHost: e.API_HOST,
    queue: {
      concurrency: e.WORKER_CONCURRENCY,
      attempts: e.JOB_ATTEMPTS,
      backoffMs: e.JOB_BACKOFF_MS,
      recoveryIntervalMs: e.RECOVERY_INTERVAL_SECONDS * 1000,
      staleProcessingMs: e.STALE_PROCESSING_SECONDS * 1000,
      pollingEnabled: e.POLLING_ENABLED,
    },
    portal: { user: e.PORTAL_USER, password: e.PORTAL_PASSWORD, sessionSecret: e.SESSION_SECRET, sessionHours: e.SESSION_HOURS },
    logLevel: e.LOG_LEVEL,
  };
}

export function getConfig(): AppConfig {
  cached ??= loadConfig();
  return cached;
}

/** Throws a clear message if credentials have not been entered in .env yet. */
export function requireImapCredentials(cfg: AppConfig): void {
  if (!cfg.imap.user || !cfg.imap.password) {
    throw new Error("IMAP_USER and IMAP_PASSWORD are empty. Enter them in the local .env file.");
  }
}
