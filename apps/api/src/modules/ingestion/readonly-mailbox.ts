import { ImapFlow } from "imapflow";
import type { AppConfig } from "../../config/env";
import { assertSafeMailbox } from "../../config/env";
import { sanitizeText } from "../../lib/sanitize";

/** Base class: `retryable` tells the caller whether trying again can help. */
export abstract class ImapError extends Error {
  abstract readonly retryable: boolean;
}
/** Wrong credentials. Retrying would only risk the account being locked. */
export class ImapAuthError extends ImapError {
  override name = "ImapAuthError";
  readonly retryable = false;
}
/** Network, TLS, timeout or server throttling: usually temporary. */
export class ImapConnectionError extends ImapError {
  override name = "ImapConnectionError";
  readonly retryable = true;
}
export class MailboxUnavailableError extends ImapError {
  override name = "MailboxUnavailableError";
  constructor(
    message: string,
    /** false when the server says the mailbox does not exist (configuration error). */
    readonly retryable: boolean,
  ) {
    super(message);
  }
}

export function isRetryableImapError(err: unknown): boolean {
  return err instanceof ImapError ? err.retryable : false;
}

export interface MessageHeader {
  uid: number;
  messageId?: string;
  subject: string;
  fromAddress?: string;
  sentAt?: Date;
  internalDate?: Date;
  sizeBytes: number;
}

/**
 * The ONLY mailbox surface the rest of the application can use.
 * It exposes search and read operations and nothing else: there is no way to
 * set flags, move, copy, delete or append through this interface.
 */
export interface ReadOnlyMailbox {
  readonly path: string;
  readonly uidValidity: bigint;
  readonly messageCount: number;
  /** UIDs strictly greater than afterUid whose subject contains the marker. */
  searchBySubject(marker: string, afterUid: number): Promise<number[]>;
  /** Envelope + size only. Does not download message bodies. */
  fetchHeaders(uids: number[]): Promise<MessageHeader[]>;
  /** Full RFC 822 source of one message (BODY.PEEK[], never sets \Seen). */
  fetchSource(uid: number): Promise<Buffer>;
  /**
   * Mailbox modification counter (CONDSTORE). Any flag/label change on any
   * message in the mailbox increases it, so it proves "nothing was modified".
   */
  readonly highestModseq?: bigint;
  /** Flags, Gmail labels and per-message modseq. Verification only; read-only. */
  fetchState(uids: number[]): Promise<{ uid: number; flags: string[]; labels: string[]; modseq?: bigint }[]>;
}

/**
 * Opens exactly one mailbox with EXAMINE (read-only), runs `work`, then logs out.
 * - Never falls back to INBOX: if the mailbox is missing, it throws.
 * - Verifies the server confirmed read-only mode before doing anything.
 */
export async function withReadOnlyMailbox<T>(
  cfg: AppConfig,
  work: (mailbox: ReadOnlyMailbox) => Promise<T>,
): Promise<T> {
  const { imap } = cfg;
  assertSafeMailbox(imap.mailbox);

  const client = new ImapFlow({
    host: imap.host,
    port: imap.port,
    secure: imap.secure,
    auth: { user: imap.user, pass: imap.password },
    logger: false, // ImapFlow's own logger could print protocol traffic
    disableAutoIdle: true,
    tls: { rejectUnauthorized: true, minVersion: "TLSv1.2" },
    connectionTimeout: 30_000,
    greetingTimeout: 15_000,
    socketTimeout: 60_000,
  });
  // Errors emitted outside an awaited call (e.g. socket reset) must not crash the process.
  client.on("error", () => undefined);

  try {
    await client.connect();
  } catch (err) {
    const e = err as { authenticationFailed?: boolean; code?: string };
    if (e.authenticationFailed) {
      throw new ImapAuthError("IMAP authentication failed. Check IMAP_USER and the App Password in .env.");
    }
    throw new ImapConnectionError(`Could not connect to ${imap.host}:${imap.port} (${e.code ?? "unknown error"})`);
  }

  // Hard deadline for the whole session: a stalled server cannot block polling forever.
  let deadlineHit = false;
  const deadline = setTimeout(() => {
    deadlineHit = true;
    client.close();
  }, imap.sessionTimeoutMs);

  try {
    let opened;
    try {
      opened = await client.mailboxOpen(imap.mailbox, { readOnly: true });
    } catch (err) {
      // Keep the server's reason (sanitised, short) so "label missing" can be told
      // apart from transient errors such as throttling or a dropped connection.
      const e = err as { serverResponseCode?: string; responseText?: string; code?: string; message?: string };
      const detail = sanitizeText(e.serverResponseCode ?? e.responseText ?? e.code ?? e.message ?? "unknown", 160);
      const missing = e.serverResponseCode === "NONEXISTENT" || /nonexistent|doesn't exist|unknown mailbox/i.test(e.responseText ?? "");
      throw new MailboxUnavailableError(
        `Mailbox "${imap.mailbox}" is not available (${detail}). Refusing to continue (no fallback to INBOX).`,
        !missing,
      );
    }
    if (!opened.readOnly) {
      throw new MailboxUnavailableError("Server did not confirm read-only (EXAMINE) mode. Aborting.", false);
    }
    if (opened.path !== imap.mailbox) {
      throw new MailboxUnavailableError(`Server opened "${opened.path}" instead of "${imap.mailbox}". Aborting.`, false);
    }

    const mailbox: ReadOnlyMailbox = {
      path: opened.path,
      uidValidity: BigInt(opened.uidValidity),
      messageCount: opened.exists,

      async searchBySubject(marker, afterUid) {
        if (opened.exists === 0) return [];
        const result = await client.search({ uid: `${afterUid + 1}:*`, subject: marker }, { uid: true });
        // IMAP quirk: "N:*" always includes the highest UID even when it is < N.
        return (result || []).filter((u) => u > afterUid).sort((a, b) => a - b);
      },

      async fetchHeaders(uids) {
        if (uids.length === 0) return [];
        const out: MessageHeader[] = [];
        for await (const msg of client.fetch(uids, { uid: true, envelope: true, size: true, internalDate: true }, { uid: true })) {
          const from = msg.envelope?.from?.[0]?.address;
          const internal = msg.internalDate;
          const sent = msg.envelope?.date;
          out.push({
            uid: msg.uid,
            messageId: msg.envelope?.messageId ?? undefined,
            subject: msg.envelope?.subject ?? "",
            fromAddress: from ?? undefined,
            sentAt: sent instanceof Date ? sent : sent ? new Date(sent) : undefined,
            internalDate: internal instanceof Date ? internal : internal ? new Date(internal) : undefined,
            sizeBytes: msg.size ?? 0,
          });
        }
        return out.sort((a, b) => a.uid - b.uid);
      },

      async fetchSource(uid) {
        const msg = await client.fetchOne(String(uid), { uid: true, source: true }, { uid: true });
        if (!msg || !msg.source) throw new Error(`Message UID ${uid} has no source`);
        return msg.source;
      },

      highestModseq: opened.highestModseq,

      async fetchState(uids) {
        if (uids.length === 0) return [];
        const out: { uid: number; flags: string[]; labels: string[]; modseq?: bigint }[] = [];
        for await (const msg of client.fetch(uids, { uid: true, flags: true, labels: true }, { uid: true })) {
          out.push({
            uid: msg.uid,
            flags: [...(msg.flags ?? [])].sort(),
            labels: [...(msg.labels ?? [])].sort(),
            modseq: msg.modseq,
          });
        }
        return out.sort((a, b) => a.uid - b.uid);
      },
    };

    return await work(mailbox);
  } catch (err) {
    if (deadlineHit) throw new ImapConnectionError(`IMAP session exceeded ${imap.sessionTimeoutMs} ms and was closed`);
    // ImapFlow raises plain errors for dropped sockets / timeouts mid-session.
    if (!(err instanceof ImapError) && (err as { code?: string }).code) {
      throw new ImapConnectionError(`IMAP session failed (${(err as { code?: string }).code})`);
    }
    throw err;
  } finally {
    clearTimeout(deadline);
    await client.logout().catch(() => client.close());
  }
}
