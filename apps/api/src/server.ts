/**
 * Review portal API (Phase 6). Express on 127.0.0.1 only; the Next.js portal
 * proxies /api/* to it, so the browser talks to a single local origin.
 *
 * Security for a local prototype handling business documents:
 * - binds to 127.0.0.1, and rejects requests whose Host header is not local
 *   (prevents DNS-rebinding attacks from a web page in the same browser);
 * - every route except login needs a signed session cookie (HttpOnly, SameSite=Strict);
 * - state-changing requests also need the X-SDI-Request header (CSRF defence);
 * - documents are streamed only to authenticated sessions, never cached;
 * - sender addresses are masked, excluded emails show no subject.
 *
 *   pnpm --filter @sdi/api api:serve
 */
import express, { type NextFunction, type Request, type Response } from "express";
import { buildQueueContainer } from "./container";
import type { DocumentStatus } from "./generated/prisma/enums";
import { logger } from "./lib/logger";
import { maskEmail, sanitizeError } from "./lib/sanitize";
import { LoginThrottle, SESSION_COOKIE, type Session, createSessionToken, parseCookies, safeEqual, verifySessionToken } from "./modules/auth/session";
import { REQUIRED_FIELDS, isSupported } from "./modules/extraction";
import { POLL_QUEUE, QUEUE_PREFIX } from "./modules/queue/document-queue";
import { getPollPause, resumePolling } from "./modules/queue/poll-runner";
import { ReviewError, ReviewService, blockingIssues, ungroundedErrors } from "./modules/review/review.service";
import { Queue } from "bullmq";

const HEARTBEAT_PREFIX = "sdi:worker:";
const c = buildQueueContainer();
const { cfg, prisma, redis, storage, documentQueue, ocr, llm } = c;
const review = new ReviewService(prisma, documentQueue);
const pollQueue = new Queue(POLL_QUEUE, { connection: redis, prefix: QUEUE_PREFIX });

if (!cfg.portal.password || cfg.portal.password.length < 12 || !cfg.portal.sessionSecret || cfg.portal.sessionSecret.length < 32) {
  throw new Error("PORTAL_PASSWORD (>= 12 chars) and SESSION_SECRET (>= 32 chars) must be set in .env. Run scripts/setup-portal-secrets.sh");
}

const app = express();
app.disable("x-powered-by");
app.set("trust proxy", false);
app.use(express.json({ limit: "256kb" }));

// ------------------------------------------------------------------ security middleware
const LOCAL_HOST = /^(127\.0\.0\.1|localhost)(:\d+)?$/;
app.use((req, res, next) => {
  if (!LOCAL_HOST.test(req.headers.host ?? "")) return res.status(403).json({ error: "Local access only" });
  res.setHeader("X-Content-Type-Options", "nosniff");
  res.setHeader("Referrer-Policy", "no-referrer");
  res.setHeader("Cache-Control", "no-store");
  next();
});

type AuthedRequest = Request & { session?: Session };
const throttle = new LoginThrottle();

app.post("/api/auth/login", (req, res) => {
  if (throttle.blocked()) return res.status(429).json({ error: "Too many failed attempts; wait 15 minutes" });
  const { username, password } = (req.body ?? {}) as { username?: string; password?: string };
  const ok = typeof username === "string" && typeof password === "string" && safeEqual(username, cfg.portal.user) && safeEqual(password, cfg.portal.password);
  if (!ok) {
    throttle.fail();
    logger.warn("Portal login failed");
    return res.status(401).json({ error: "Invalid username or password" });
  }
  throttle.reset();
  const token = createSessionToken(cfg.portal.user, cfg.portal.sessionSecret, cfg.portal.sessionHours);
  res.setHeader("Set-Cookie", `${SESSION_COOKIE}=${token}; HttpOnly; SameSite=Strict; Path=/; Max-Age=${cfg.portal.sessionHours * 3600}`);
  void prisma.auditEvent.create({ data: { entityType: "Portal", entityId: "login", action: "LOGIN", actor: `user:${cfg.portal.user}` } });
  res.json({ user: cfg.portal.user, role: "reviewer" });
});

app.post("/api/auth/logout", (_req, res) => {
  res.setHeader("Set-Cookie", `${SESSION_COOKIE}=; HttpOnly; SameSite=Strict; Path=/; Max-Age=0`);
  res.json({ ok: true });
});

app.use("/api", (req: AuthedRequest, res, next) => {
  const session = verifySessionToken(parseCookies(req.headers.cookie)[SESSION_COOKIE], cfg.portal.sessionSecret);
  if (!session) return res.status(401).json({ error: "Not signed in" });
  if (req.method !== "GET" && req.headers["x-sdi-request"] !== "1") return res.status(403).json({ error: "Missing X-SDI-Request header" });
  req.session = session;
  next();
});
const actor = (req: AuthedRequest) => `user:${req.session!.u}`;

app.get("/api/auth/me", (req: AuthedRequest, res) => res.json({ user: req.session!.u, role: req.session!.role }));

// ------------------------------------------------------------------ helpers
let healthCache: { at: number; value: unknown } | null = null;
async function serviceHealth() {
  if (healthCache && Date.now() - healthCache.at < 15_000) return healthCache.value;
  const wrap = async (p: Promise<{ ok: boolean; detail: string }>) => {
    try {
      return await Promise.race([p, new Promise<{ ok: boolean; detail: string }>((r) => setTimeout(() => r({ ok: false, detail: "health check timed out" }), 4000))]);
    } catch (e) {
      return { ok: false, detail: sanitizeError(e) };
    }
  };
  const [o, l] = await Promise.all([wrap(ocr.health()), wrap(llm.health())]);
  const value = { ocr: { ok: o.ok, detail: o.detail.slice(0, 200) }, llm: { ok: l.ok, detail: l.detail.slice(0, 200), model: `${llm.name}:${llm.model}` } };
  healthCache = { at: Date.now(), value };
  return value;
}

async function workers() {
  const keys = await redis.keys(`${HEARTBEAT_PREFIX}*`);
  const values = keys.length ? await redis.mget(keys) : [];
  return values.filter((v): v is string => !!v).map((v) => JSON.parse(v) as Record<string, unknown>);
}

const ms = (a?: Date | null, b?: Date | null) => (a && b ? Math.max(0, a.getTime() - b.getTime()) : null);

const docListInclude = {
  text: { select: { method: true, pageCount: true, parseMs: true, ocrMs: true, ocrConfidence: true } },
  extractions: { orderBy: { createdAt: "desc" as const }, take: 1, select: { documentType: true, outcome: true, issues: true, analysisMs: true, injectionSuspected: true } },
  attachments: { orderBy: { createdAt: "asc" as const }, take: 1, select: { emailMessage: { select: { subject: true, internalDate: true, uid: true } } } },
};

// ------------------------------------------------------------------ dashboard
app.get("/api/dashboard", async (_req, res) => {
  const [byStatus, byType, emailsByStatus, attachmentsByOutcome, lastPoll, lastOk, pause, queueCounts, w, health, recent] = await Promise.all([
    prisma.document.groupBy({ by: ["status"], _count: { _all: true } }),
    prisma.document.groupBy({ by: ["documentType"], _count: { _all: true } }),
    prisma.emailMessage.groupBy({ by: ["status"], _count: { _all: true } }),
    prisma.emailAttachment.groupBy({ by: ["outcome"], _count: { _all: true } }),
    prisma.pollRun.findFirst({ where: { finishedAt: { not: null } }, orderBy: { startedAt: "desc" } }),
    prisma.pollRun.findFirst({ where: { ok: true }, orderBy: { startedAt: "desc" } }),
    getPollPause(redis),
    documentQueue.counts(),
    workers(),
    serviceHealth(),
    prisma.auditEvent.findMany({ where: { entityType: "Document" }, orderBy: { createdAt: "desc" }, take: 8, select: { action: true, actor: true, createdAt: true, entityId: true } }),
  ]);
  const s = Object.fromEntries(byStatus.map((r) => [r.status, r._count._all])) as Partial<Record<DocumentStatus, number>>;
  const n = (k: DocumentStatus) => s[k] ?? 0;
  res.json({
    documents: {
      total: byStatus.reduce((a, r) => a + r._count._all, 0),
      queued: n("RECEIVED") + n("QUEUED"),
      processing: n("PROCESSING"),
      needsReview: n("NEEDS_REVIEW"),
      approved: n("APPROVED") + n("EXPORTED"),
      failed: n("FAILED"),
      unsupported: n("UNSUPPORTED"),
      rejected: n("REJECTED"),
      byStatus: s,
      byType: Object.fromEntries(byType.map((r) => [r.documentType ?? "NOT_YET_CLASSIFIED", r._count._all])),
    },
    emails: {
      total: emailsByStatus.reduce((a, r) => a + r._count._all, 0),
      byStatus: Object.fromEntries(emailsByStatus.map((r) => [r.status, r._count._all])),
      attachmentsByOutcome: Object.fromEntries(attachmentsByOutcome.map((r) => [r.outcome, r._count._all])),
    },
    gmail: {
      mailbox: cfg.imap.mailbox,
      subjectMarker: cfg.imap.subjectMarker,
      account: maskEmail(cfg.imap.user),
      pollIntervalSeconds: cfg.imap.pollIntervalSeconds,
      paused: pause,
      pollRunning: !!(await prisma.pollRun.findFirst({ where: { finishedAt: null, startedAt: { gt: new Date(Date.now() - 5 * 60_000) } } })),
      lastPoll: lastPoll && { at: lastPoll.startedAt, ok: lastPoll.ok, skipped: lastPoll.skipped, error: lastPoll.error, durationMs: lastPoll.durationMs, newEmails: lastPoll.newEmails, documents: lastPoll.documents },
      lastSuccessfulPoll: lastOk && { at: lastOk.startedAt, durationMs: lastOk.durationMs },
    },
    queue: queueCounts,
    workers: w,
    services: health,
    recent,
  });
});

// ------------------------------------------------------------------ documents
app.get("/api/documents", async (req, res) => {
  const status = typeof req.query.status === "string" && req.query.status ? req.query.status.split(",") : undefined;
  const docs = await prisma.document.findMany({
    where: status ? { status: { in: status as DocumentStatus[] } } : undefined,
    orderBy: { createdAt: "desc" },
    take: 300,
    include: docListInclude,
  });
  res.json(
    docs.map((d) => {
      const e = d.extractions[0];
      const email = d.attachments[0]?.emailMessage;
      const issues = (d.reviewIssues ?? e?.issues ?? []) as { severity: string }[];
      return {
        id: d.id,
        filename: d.originalFilename,
        mimeType: d.mimeType,
        source: d.source,
        status: d.status,
        documentType: d.documentType,
        email: email ? { subject: email.subject, receivedAt: email.internalDate, uid: email.uid } : null,
        createdAt: d.createdAt,
        textMethod: d.text?.method ?? null,
        pages: d.text?.pageCount ?? null,
        timings: { queueWaitMs: d.queueWaitMs, processingMs: d.processingMs, parseMs: d.text?.parseMs ?? null, ocrMs: d.text?.ocrMs ?? null, aiMs: e?.analysisMs ?? null, sinceEmailMs: ms(d.processedAt, email?.internalDate) },
        validation: { errors: issues.filter((i) => i.severity === "error").length, warnings: issues.filter((i) => i.severity === "warning").length, injection: e?.injectionSuspected ?? false },
        edited: d.reviewedFields != null,
        attempts: d.attempts,
        lastError: d.lastError,
        reviewedBy: d.reviewedBy,
        reviewedAt: d.reviewedAt,
      };
    }),
  );
});

app.get("/api/documents/:id", async (req, res) => {
  const d = await prisma.document.findUnique({
    where: { id: req.params.id },
    include: {
      text: true,
      extractions: { orderBy: { createdAt: "desc" } },
      attachments: { include: { emailMessage: { select: { id: true, uid: true, subject: true, internalDate: true, fromAddress: true, status: true } } }, orderBy: { createdAt: "asc" } },
    },
  });
  if (!d) return res.status(404).json({ error: "Not found" });
  const latest = d.extractions[0] ?? null;
  const current = ReviewService.current(d, latest);
  const history = await prisma.auditEvent.findMany({ where: { entityType: "Document", entityId: d.id }, orderBy: { createdAt: "asc" } });
  const firstEmail = d.attachments[0]?.emailMessage;
  const jobState = await documentQueue.queue.getJob(`doc-${d.id}`).then((j) => j?.getState() ?? null);
  const type = d.documentType && isSupported(d.documentType) ? d.documentType : null;
  res.json({
    id: d.id,
    filename: d.originalFilename,
    mimeType: d.mimeType,
    sizeBytes: d.sizeBytes,
    sha256: d.sha256,
    source: d.source,
    status: d.status,
    documentType: d.documentType,
    forcedType: d.forcedType,
    lastError: d.lastError,
    attempts: d.attempts,
    jobState,
    createdAt: d.createdAt,
    processedAt: d.processedAt,
    review: { by: d.reviewedBy, at: d.reviewedAt, note: d.reviewNote, edited: current.edited },
    emails: d.attachments.map((a) => ({ uid: a.emailMessage.uid, subject: a.emailMessage.subject, receivedAt: a.emailMessage.internalDate, from: maskEmail(a.emailMessage.fromAddress), outcome: a.outcome, filename: a.filename })),
    text: d.text && { method: d.text.method, pageCount: d.text.pageCount, charCount: d.text.charCount, parseMs: d.text.parseMs, ocrMs: d.text.ocrMs, ocrEngine: d.text.ocrEngine, ocrConfidence: d.text.ocrConfidence, warnings: d.text.warnings, pages: d.text.pages, text: d.text.text },
    timings: {
      queueWaitMs: d.queueWaitMs,
      parseMs: d.text?.parseMs ?? null,
      ocrMs: d.text?.ocrMs ?? null,
      classifyMs: latest?.classifyMs ?? null,
      extractMs: latest?.extractMs ?? null,
      aiMs: latest?.analysisMs ?? null,
      processingMs: d.processingMs,
      sinceEmailMs: ms(d.processedAt, firstEmail?.internalDate),
      sinceStoredMs: ms(d.processedAt, d.createdAt),
    },
    extraction: latest && {
      id: latest.id, mode: latest.mode, model: latest.model, promptVersion: latest.promptVersion, documentType: latest.documentType,
      classification: latest.classification, aiFields: latest.fields, aiIssues: latest.issues, reviewReasons: latest.reviewReasons,
      injectionSuspected: latest.injectionSuspected, outcome: latest.outcome, calls: latest.calls, createdAt: latest.createdAt,
    },
    runs: d.extractions.map((x) => ({ id: x.id, createdAt: x.createdAt, documentType: x.documentType, outcome: x.outcome, analysisMs: x.analysisMs, model: x.model })),
    fields: current.fields,
    issues: current.issues,
    requiredFields: type ? REQUIRED_FIELDS[type] : [],
    approval: {
      blocking: blockingIssues(current.issues),
      needsAcknowledgement: ungroundedErrors(current.issues),
      allowed: d.status === "NEEDS_REVIEW" && !!type && !!current.fields && blockingIssues(current.issues).length === 0,
    },
    history: history.map((h) => ({ at: h.createdAt, action: h.action, actor: h.actor, details: h.details })),
  });
});

const SAFE_INLINE = new Set(["application/pdf", "image/png", "image/jpeg"]);
app.get("/api/documents/:id/file", async (req, res) => {
  const d = await prisma.document.findUnique({ where: { id: req.params.id }, select: { storageKey: true, mimeType: true, originalFilename: true } });
  if (!d) return res.status(404).json({ error: "Not found" });
  const buf = await storage.get(d.storageKey);
  const name = d.originalFilename.replace(/[^\w.\- ]/g, "_");
  res.setHeader("Content-Type", d.mimeType);
  res.setHeader("Content-Disposition", `${SAFE_INLINE.has(d.mimeType) ? "inline" : "attachment"}; filename="${name}"`);
  res.setHeader("Cache-Control", "private, no-store");
  res.send(buf);
});

const handle = (fn: (req: AuthedRequest, res: Response) => Promise<unknown>) => async (req: AuthedRequest, res: Response, next: NextFunction) => {
  try {
    await fn(req, res);
  } catch (err) {
    if (err instanceof ReviewError) return res.status(err.httpStatus).json({ error: err.message, details: err.details });
    next(err);
  }
};
const idParam = (req: Request) => String(req.params.id);

app.put("/api/documents/:id/fields", handle(async (req, res) => {
  const { fields, note } = (req.body ?? {}) as { fields?: unknown; note?: string };
  res.json(await review.saveFields(idParam(req), fields, actor(req), note));
}));
app.post("/api/documents/:id/approve", handle(async (req, res) => {
  const { acknowledgeUngrounded, note } = (req.body ?? {}) as { acknowledgeUngrounded?: boolean; note?: string };
  await review.approve(idParam(req), actor(req), { acknowledgeUngrounded: acknowledgeUngrounded === true, note });
  res.json({ ok: true });
}));
app.post("/api/documents/:id/reject", handle(async (req, res) => {
  await review.reject(idParam(req), actor(req), String((req.body as { reason?: string })?.reason ?? ""));
  res.json({ ok: true });
}));
app.post("/api/documents/:id/retry", handle(async (req, res) => {
  await review.retry(idParam(req), actor(req));
  res.json({ ok: true });
}));
app.post("/api/documents/:id/reclassify", handle(async (req, res) => {
  await review.reclassify(idParam(req), String((req.body as { documentType?: string })?.documentType ?? ""), actor(req));
  res.json({ ok: true });
}));

// ------------------------------------------------------------------ email ingestion history
app.get("/api/emails", async (_req, res) => {
  const emails = await prisma.emailMessage.findMany({
    orderBy: [{ internalDate: "desc" }, { uid: "desc" }],
    take: 300,
    include: { attachments: { orderBy: { createdAt: "asc" }, include: { document: { select: { id: true, status: true, documentType: true } } } } },
  });
  res.json(
    emails.map((m) => ({
      id: m.id,
      uid: m.uid,
      // Operator-excluded emails (e.g. personal data) show no subject or attachments.
      subject: m.status === "EXCLUDED" ? "(excluded by operator)" : m.subject,
      from: m.status === "EXCLUDED" ? "" : maskEmail(m.fromAddress),
      receivedAt: m.internalDate,
      ingestedAt: m.createdAt,
      status: m.status,
      statusReason: m.status === "EXCLUDED" ? null : m.statusReason,
      attachments: m.status === "EXCLUDED" ? [] : m.attachments.map((a) => ({ filename: a.filename, detectedMime: a.detectedMime, sizeBytes: a.sizeBytes, outcome: a.outcome, reason: a.reason, document: a.document })),
    })),
  );
});

// ------------------------------------------------------------------ queue / workers / gmail control
app.get("/api/queue", async (_req, res) => {
  const [counts, failed, w, polls, pause] = await Promise.all([documentQueue.counts(), documentQueue.failedJobs(), workers(), prisma.pollRun.findMany({ orderBy: { startedAt: "desc" }, take: 20 }), getPollPause(redis)]);
  res.json({ counts, failed, workers: w, pollRuns: polls, paused: pause, concurrency: cfg.queue.concurrency, attempts: cfg.queue.attempts, backoffMs: cfg.queue.backoffMs });
});
app.post("/api/gmail/resume", handle(async (req, res) => {
  await resumePolling(redis);
  await prisma.auditEvent.create({ data: { entityType: "Portal", entityId: "gmail", action: "POLLING_RESUMED", actor: actor(req) } });
  res.json({ ok: true });
}));
app.post("/api/gmail/poll-now", handle(async (_req, res) => {
  // Fixed job id: pressing the button repeatedly cannot stack polls; the worker's
  // concurrency 1 and the PostgreSQL lease prevent overlap with the scheduler.
  const existing = await pollQueue.getJob("manual-poll");
  if (existing && ["waiting", "active", "delayed"].includes(await existing.getState())) return res.json({ ok: true, alreadyQueued: true });
  if (existing) await existing.remove();
  await pollQueue.add("poll", {}, { jobId: "manual-poll", removeOnComplete: true, removeOnFail: true, attempts: 1 });
  res.json({ ok: true });
}));

app.use((err: unknown, _req: Request, res: Response, _next: NextFunction) => {
  logger.error({ err: sanitizeError(err) }, "API error");
  res.status(500).json({ error: "Internal error" });
});

const server = app.listen(cfg.apiPort, cfg.apiHost, () => logger.info({ url: `http://${cfg.apiHost}:${cfg.apiPort}` }, "API listening (local only)"));
const stop = () => {
  server.close();
  void Promise.allSettled([pollQueue.close(), documentQueue.close(), prisma.$disconnect()]).then(() => {
    redis.disconnect();
    process.exit(0);
  });
};
process.on("SIGINT", stop);
process.on("SIGTERM", stop);
