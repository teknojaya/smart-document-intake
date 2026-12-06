# Architecture Decision Log

Short records: context, decision, alternatives, consequences.

## D-001 Modular monolith
- **Decision:** One deployable API/worker codebase with strict module folders
  (`ingestion`, `storage`, later `extraction`, `review`, `integration`). Modules
  talk through an `index.ts` public surface.
- **Why:** Small team, moderate document volume. Microservices would
  add network failure modes, deployment and observability cost with no scaling need.
- **Alternatives:** microservices (rejected: complexity), single script (rejected: no boundaries).
- **Consequence:** Workers can still run as separate processes of the same codebase
  if OCR/LLM need independent scaling.

## D-002 Read-only mailbox behind a narrow interface
- **Decision:** IMAP access only through `withReadOnlyMailbox()`, which opens one
  mailbox with EXAMINE, verifies `readOnly`, and exposes only search/fetch.
- **Why:** The Gmail App Password grants full account access; the restriction must
  be enforced in code. A narrow interface makes write operations impossible to call
  by mistake, not just "not called".
- **Also:** config refuses INBOX and `[Gmail]/*`; no fallback if the label is missing.

## D-003 Three-layer duplicate prevention
1. `(mailbox, UIDVALIDITY, UID)` unique constraint - this exact IMAP message.
2. `Message-ID` header - same email under another UID (re-labelled / renumbered).
3. SHA-256 of attachment bytes - same file in different emails or filenames.
- The UID cursor is only an optimisation; correctness comes from the constraints.

## D-004 Content-type detection by magic bytes
- Filenames and declared Content-Type are attacker-controlled. Format is detected
  from file bytes; filename is stored as display text only.

## D-005 Content-addressed storage behind an interface
- Key = `<sha256[0:2]>/<sha256>.<ext>`. Idempotent writes, no path traversal,
  atomic temp-file + rename. Interface allows an Indonesian S3-compatible store later.

## D-006 Store file before DB transaction
- File write first, then one DB transaction (documents, email, attachments, audit,
  cursor). A failed transaction leaves a harmless orphan file that the retry reuses.
  The reverse order could leave DB rows pointing at missing files.

## D-007 Subject marker filtering only for safety, never for classification
- `SDI-TEST` limits which personal emails are touched. Document type is decided
  later from content (Phase 4), never from subject or filename.

## D-008 Operator exclusion = status + content blocklist + audit redaction
- Excluding an email sets `EXCLUDED`, so the existing layer-1 check skips it from
  headers alone (the body is never downloaded again). The attachment hash goes to
  `BlockedContent`, so the same file is refused in any other email.
- Audit events are **redacted, not deleted**: the trail still shows that something
  happened and why, without the personal data. Files are deleted after the DB commit.

## D-009 Polling: PostgreSQL lease + bounded retry
- Lease row claimed with one conditional `UPDATE ... WHERE expiresAt < now()`;
  row locking guarantees a single winner across processes. Expiry handles crashes.
- Alternatives: `pg_advisory_lock` (session-bound; awkward with a connection pool),
  Redis `SET NX PX` (fine, but Redis is a cache/queue here, PostgreSQL is the source
  of truth). Phase 5 can move polling into one BullMQ repeatable job.
- Retries only for `retryable` errors (network, timeout, throttling); never for bad
  credentials (account lockout risk) or a missing label (configuration error).
