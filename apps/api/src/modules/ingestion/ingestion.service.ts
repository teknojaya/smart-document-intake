import crypto from "node:crypto";
import { simpleParser } from "mailparser";
import type { AppConfig } from "../../config/env";
import { requireImapCredentials } from "../../config/env";
import type { PrismaClient } from "../../generated/prisma/client";
import type { AttachmentOutcome, EmailStatus } from "../../generated/prisma/enums";
import { backoffMs, releaseLease, tryAcquireLease } from "../../lib/lease";
import { logger } from "../../lib/logger";
import { maskEmail, sanitizeError, sanitizeText } from "../../lib/sanitize";
import type { DocumentStorage } from "../storage/storage";
import { evaluateAttachment, sanitizeFilename, subjectMatchesMarker } from "./attachment-policy";
import type { MessageHeader, ReadOnlyMailbox } from "./readonly-mailbox";
import { isRetryableImapError, withReadOnlyMailbox } from "./readonly-mailbox";

const ACTOR = "system:imap-ingestion";

export interface AttachmentResult {
  filename: string;
  outcome: AttachmentOutcome;
  detectedMime?: string;
  reason?: string;
  documentId?: string;
}

export interface MessageResult {
  uid: number;
  subject: string;
  status: EmailStatus | "SKIPPED_SUBJECT" | "ALREADY_PROCESSED";
  reason?: string;
  attachments: AttachmentResult[];
}

export interface PollSummary {
  mailbox: string;
  uidValidity: string;
  messagesInMailbox: number;
  searchedFromUid: number;
  candidates: number;
  results: MessageResult[];
  durationMs: number;
  attempts: number;
  /** Set when the poll did not run because another poll holds the lease. */
  skipped?: "POLL_ALREADY_RUNNING";
}

export interface PollOptions {
  /** Ignore the cursor and re-examine every matching message (proves idempotency). */
  rescan?: boolean;
}

export class IngestionService {
  constructor(
    private readonly cfg: AppConfig,
    private readonly prisma: PrismaClient,
    private readonly storage: DocumentStorage,
  ) {}

  private running = false;

  /**
   * One poll. Guarantees:
   * - never overlaps another poll (in-process flag + PostgreSQL lease across processes);
   * - temporary IMAP failures are retried with exponential backoff;
   * - permanent failures (bad password, missing label) are not retried.
   * Retrying a whole session is safe because every step is idempotent.
   */
  async pollOnce(opts: PollOptions = {}): Promise<PollSummary> {
    requireImapCredentials(this.cfg);
    const started = Date.now();
    const skipped = (): PollSummary => ({
      mailbox: this.cfg.imap.mailbox, uidValidity: "", messagesInMailbox: 0, searchedFromUid: 0,
      candidates: 0, results: [], durationMs: Date.now() - started, attempts: 0, skipped: "POLL_ALREADY_RUNNING",
    });
    if (this.running) return skipped();
    this.running = true;
    const leaseName = `imap-poll:${this.cfg.imap.mailbox}`;
    try {
      // TTL longer than the IMAP session deadline, so a live poll never loses its lease.
      const owner = await tryAcquireLease(this.prisma, leaseName, this.cfg.imap.sessionTimeoutMs * (this.cfg.imap.retryAttempts + 1));
      if (!owner) return skipped();
      try {
        for (let attempt = 1; ; attempt++) {
          try {
            const summary = await this.pollSession(opts, started);
            return { ...summary, attempts: attempt };
          } catch (err) {
            if (!isRetryableImapError(err) || attempt >= this.cfg.imap.retryAttempts) throw err;
            const wait = backoffMs(attempt);
            logger.warn({ attempt, waitMs: wait, err: sanitizeError(err) }, "Temporary IMAP failure; retrying");
            await new Promise((r) => setTimeout(r, wait));
          }
        }
      } finally {
        await releaseLease(this.prisma, leaseName, owner);
      }
    } finally {
      this.running = false;
    }
  }

  private async pollSession(opts: PollOptions, started: number): Promise<Omit<PollSummary, "attempts">> {
    return withReadOnlyMailbox(this.cfg, async (mbx) => {
      const afterUid = opts.rescan ? 0 : await this.cursorFor(mbx);
      const uids = (await mbx.searchBySubject(this.cfg.imap.subjectMarker, afterUid)).slice(
        0,
        this.cfg.imap.maxMessagesPerPoll,
      );
      const headers = await mbx.fetchHeaders(uids);
      const results: MessageResult[] = [];

      for (const header of headers) {
        try {
          results.push(await this.handleMessage(mbx, header));
        } catch (err) {
          // IMAP failures propagate so the whole session is retried.
          if (isRetryableImapError(err) || (err as { code?: string }).code === "NoConnection") throw err;
          // Anything else (e.g. database down): stop here WITHOUT advancing the
          // cursor, so the message is picked up again on the next poll.
          logger.error({ uid: header.uid, err: sanitizeError(err) }, "Message handling failed; will retry next poll");
          break;
        }
      }

      await this.prisma.mailboxCursor.update({
        where: { mailbox: mbx.path },
        data: { lastPollAt: new Date() },
      });

      return {
        mailbox: mbx.path,
        uidValidity: mbx.uidValidity.toString(),
        messagesInMailbox: mbx.messageCount,
        searchedFromUid: afterUid + 1,
        candidates: uids.length,
        results,
        durationMs: Date.now() - started,
      };
    });
  }

  /**
   * Returns the last UID already handled. If UIDVALIDITY changed, the server has
   * renumbered the mailbox: old UIDs are meaningless, so the cursor restarts at 0
   * and Message-ID + SHA-256 checks prevent re-registering the same content.
   */
  private async cursorFor(mbx: ReadOnlyMailbox): Promise<number> {
    const existing = await this.prisma.mailboxCursor.findUnique({ where: { mailbox: mbx.path } });
    if (!existing) {
      await this.prisma.mailboxCursor.create({ data: { mailbox: mbx.path, uidValidity: mbx.uidValidity } });
      return 0;
    }
    if (existing.uidValidity !== mbx.uidValidity) {
      logger.warn({ mailbox: mbx.path }, "UIDVALIDITY changed; resetting cursor");
      await this.prisma.$transaction([
        this.prisma.mailboxCursor.update({
          where: { mailbox: mbx.path },
          data: { uidValidity: mbx.uidValidity, lastUid: 0 },
        }),
        this.prisma.auditEvent.create({
          data: {
            entityType: "Mailbox",
            entityId: mbx.path,
            action: "UIDVALIDITY_CHANGED",
            actor: ACTOR,
            details: { previous: existing.uidValidity.toString(), current: mbx.uidValidity.toString() },
          },
        }),
      ]);
      return 0;
    }
    return existing.lastUid;
  }

  private async advanceCursor(mbx: ReadOnlyMailbox, uid: number) {
    // Only ever move forward (a rescan must not move the cursor backwards).
    await this.prisma.mailboxCursor.updateMany({
      where: { mailbox: mbx.path, uidValidity: mbx.uidValidity, lastUid: { lt: uid } },
      data: { lastUid: uid },
    });
  }

  private async handleMessage(mbx: ReadOnlyMailbox, h: MessageHeader): Promise<MessageResult> {
    const subject = sanitizeText(h.subject, 300);
    const log = logger.child({ uid: h.uid, subject });

    // Gate 1: subject marker (authoritative check in code).
    if (!subjectMatchesMarker(h.subject, this.cfg.imap.subjectMarker)) {
      await this.advanceCursor(mbx, h.uid);
      log.info("Skipped: subject does not contain the marker (not stored)");
      return { uid: h.uid, subject: "[not a test message]", status: "SKIPPED_SUBJECT", attachments: [] };
    }

    // Duplicate layer 1: this exact IMAP message (mailbox + UIDVALIDITY + UID).
    const known = await this.prisma.emailMessage.findUnique({
      where: { mailbox_uidValidity_uid: { mailbox: mbx.path, uidValidity: mbx.uidValidity, uid: h.uid } },
    });
    if (known) {
      await this.advanceCursor(mbx, h.uid);
      return { uid: h.uid, subject, status: "ALREADY_PROCESSED", reason: `Recorded as ${known.status}`, attachments: [] };
    }

    // Duplicate layer 2: same Message-ID seen under another UID (re-labelled,
    // re-delivered, or the mailbox was renumbered). Body is not downloaded.
    if (h.messageId) {
      const sameId = await this.prisma.emailMessage.findFirst({ where: { messageId: h.messageId } });
      if (sameId) {
        await this.recordEmail(mbx, h, "DUPLICATE_MESSAGE", `Same Message-ID as email ${sameId.id}`, 0, []);
        log.info("Skipped: duplicate Message-ID");
        return { uid: h.uid, subject, status: "DUPLICATE_MESSAGE", reason: "Duplicate Message-ID", attachments: [] };
      }
    }

    // Safety: never download oversized messages.
    if (h.sizeBytes > this.cfg.imap.maxMessageBytes) {
      await this.recordEmail(mbx, h, "TOO_LARGE", `Message is ${h.sizeBytes} bytes`, 0, []);
      return { uid: h.uid, subject, status: "TOO_LARGE", attachments: [] };
    }

    const source = await mbx.fetchSource(h.uid);
    let parsed;
    try {
      parsed = await simpleParser(source, { skipHtmlToText: true, skipTextToHtml: true, skipImageLinks: true });
    } catch (err) {
      const reason = sanitizeError(err);
      await this.recordEmail(mbx, h, "FAILED", `MIME parsing failed: ${reason}`, 0, []);
      log.warn({ err: reason }, "MIME parsing failed");
      return { uid: h.uid, subject, status: "FAILED", reason, attachments: [] };
    }

    const results: AttachmentResult[] = [];
    const rows: AttachmentRow[] = [];

    for (const att of parsed.attachments) {
      const filename = sanitizeFilename(att.filename);
      const decision = evaluateAttachment(
        {
          filename: att.filename,
          contentType: att.contentType,
          contentDisposition: att.contentDisposition,
          related: att.related,
          contentId: att.contentId,
          content: att.content,
        },
        this.cfg.attachments,
      );
      const base = {
        filename,
        declaredMime: att.contentType,
        disposition: att.contentDisposition ?? null,
        sizeBytes: att.content.length,
      };

      if (decision.outcome !== "ACCEPT") {
        rows.push({ ...base, detectedMime: decision.detectedMime ?? null, sha256: null, outcome: decision.outcome, reason: decision.reason, documentId: null, newDocument: null });
        results.push({ filename, outcome: decision.outcome, detectedMime: decision.detectedMime, reason: decision.reason });
        continue;
      }

      // Duplicate layer 3: identical bytes, whatever email or filename they came with.
      const sha256 = crypto.createHash("sha256").update(att.content).digest("hex");

      // Blocklist: content an operator removed (e.g. personal data). Not stored,
      // and its filename is not recorded because the name itself may be personal.
      if (await this.prisma.blockedContent.findUnique({ where: { sha256 } })) {
        rows.push({ ...base, filename: "[blocked]", detectedMime: decision.detectedMime, sha256, outcome: "BLOCKED", reason: "Content is on the blocklist", documentId: null, newDocument: null });
        results.push({ filename: "[blocked]", outcome: "BLOCKED", detectedMime: decision.detectedMime, reason: "Content is on the blocklist" });
        continue;
      }
      const existingDoc = await this.prisma.document.findUnique({ where: { sha256 } });
      const alsoInThisEmail = rows.find((r) => r.sha256 === sha256);
      if (existingDoc || alsoInThisEmail) {
        const documentId = existingDoc?.id ?? alsoInThisEmail!.documentId;
        rows.push({ ...base, detectedMime: decision.detectedMime, sha256, outcome: "DUPLICATE", reason: "Identical content already registered", documentId, newDocument: null });
        results.push({ filename, outcome: "DUPLICATE", detectedMime: decision.detectedMime, reason: "Identical content already registered", documentId: documentId ?? undefined });
        continue;
      }

      // Write the file BEFORE the DB transaction. If the transaction then fails,
      // the file is an orphan but harmless: the key is content-addressed, so the
      // retry finds and reuses it.
      const stored = await this.storage.putContentAddressed(att.content, sha256, decision.extension);
      const documentId = crypto.randomUUID();
      rows.push({
        ...base,
        detectedMime: decision.detectedMime,
        sha256,
        outcome: "REGISTERED",
        reason: decision.note ?? null,
        documentId,
        newDocument: { id: documentId, sha256, storageKey: stored.key, originalFilename: filename, mimeType: decision.detectedMime, sizeBytes: att.content.length },
      });
      results.push({ filename, outcome: "REGISTERED", detectedMime: decision.detectedMime, documentId, reason: decision.note });
    }

    const status: EmailStatus =
      parsed.attachments.length === 0
        ? "NO_ATTACHMENT"
        : rows.some((r) => r.outcome === "REGISTERED" || r.outcome === "DUPLICATE")
          ? "PROCESSED"
          : "NO_SUPPORTED_ATTACHMENT";

    await this.recordEmail(mbx, h, status, undefined, parsed.attachments.length, rows);
    log.info(
      { from: maskEmail(h.fromAddress), status, attachments: results.map((r) => `${r.filename}:${r.outcome}`) },
      "Email ingested",
    );
    return { uid: h.uid, subject, status, attachments: results };
  }

  /** Persists email, attachments, new documents, audit events and the cursor in ONE transaction. */
  private async recordEmail(
    mbx: ReadOnlyMailbox,
    h: MessageHeader,
    status: EmailStatus,
    reason: string | undefined,
    attachmentCount: number,
    rows: AttachmentRow[],
  ) {
    await this.prisma.$transaction(async (tx) => {
      for (const r of rows) {
        if (!r.newDocument) continue;
        await tx.document.create({ data: { ...r.newDocument, source: "EMAIL", status: "RECEIVED" } });
        await tx.auditEvent.create({
          data: {
            entityType: "Document",
            entityId: r.newDocument.id,
            action: "DOCUMENT_RECEIVED",
            actor: ACTOR,
            details: { mailbox: mbx.path, uid: h.uid, mimeType: r.newDocument.mimeType, sizeBytes: r.newDocument.sizeBytes },
          },
        });
      }
      const email = await tx.emailMessage.create({
        data: {
          mailbox: mbx.path,
          uidValidity: mbx.uidValidity,
          uid: h.uid,
          messageId: h.messageId ?? null,
          subject: sanitizeText(h.subject, 300),
          fromAddress: h.fromAddress ?? null,
          sentAt: h.sentAt ?? null,
          internalDate: h.internalDate ?? null,
          sizeBytes: h.sizeBytes,
          status,
          statusReason: reason ?? null,
          attachmentCount,
          attachments: {
            create: rows.map(({ newDocument: _n, ...r }) => r),
          },
        },
      });
      await tx.auditEvent.create({
        data: {
          entityType: "EmailMessage",
          entityId: email.id,
          action: `EMAIL_${status}`,
          actor: ACTOR,
          details: { mailbox: mbx.path, uid: h.uid, attachments: rows.map((r) => ({ filename: r.filename, outcome: r.outcome })) },
        },
      });
      await tx.mailboxCursor.updateMany({
        where: { mailbox: mbx.path, uidValidity: mbx.uidValidity, lastUid: { lt: h.uid } },
        data: { lastUid: h.uid },
      });
    });
  }
}

interface AttachmentRow {
  filename: string;
  declaredMime: string;
  detectedMime: string | null;
  disposition: string | null;
  sizeBytes: number;
  sha256: string | null;
  outcome: AttachmentOutcome;
  reason: string | null;
  documentId: string | null;
  newDocument: {
    id: string;
    sha256: string;
    storageKey: string;
    originalFilename: string;
    mimeType: string;
    sizeBytes: number;
  } | null;
}
