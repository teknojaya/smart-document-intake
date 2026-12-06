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

## D-010 PaddleOCR as a local Python sidecar behind `OcrProvider`
- PaddleOCR is Python; the application is TypeScript. A long-running sidecar on
  127.0.0.1 loads the model once and serves HTTP. Alternatives: spawning Python per
  document (pays model load every time), Tesseract via WASM (weaker on Japanese),
  cloud OCR (forbidden: data residency).
- PaddlePaddle 3.3.1 runs natively on Apple Silicon (CPU only). Mobile PP-OCRv5
  models chosen for CPU speed; server models are an accuracy/latency trade-off to
  benchmark on production hardware.
- The Node client times out, but the sidecar cannot cancel a running OCR call
  (single lock). Production: process pool or GPU OCR with per-request limits.

## D-011 Per-page text-layer vs OCR decision
- Threshold: >= 30 visible characters and >= 80% non-garbage characters, else OCR.
  Cheap, explainable, handles mixed PDFs. Thresholds are configurable and should be
  tuned on real client documents.

## D-012 Two-step AI (classify, then type-specific extraction) as default
- Classification prompt is small; unrelated documents (OTHER) cost one short call
  and no extraction; each extraction uses a focused, type-specific schema.
- Combined single call is implemented for comparison (`ANALYSIS_MODE=combined`).
  The choice is made from measured results (BENCHMARK.md), not assumed.

## D-013 Structured output + Zod + grounding + rules (defence in depth)
- Constrained decoding (JSON Schema) guarantees shape; Zod re-validates because
  not every engine enforces every constraint; grounding checks that values exist
  in the document; business rules check internal consistency; humans approve.
- One bounded "repair" retry on invalid output, then manual entry. Unbounded
  retries hide model problems and waste GPU time.

## D-014 Every extracted document goes to human review in the prototype
- `straightThroughEligible` is computed (no errors, high confidence, no injection
  flag, good OCR) but not acted on. Automatic approval is a business decision that
  needs measured accuracy on real documents. It is also the main lever for the 70%
  time-saving goal: staff only correct flagged documents.

## D-015 Approved AI endpoint allow-list
- OCR and LLM base URLs must resolve to an allowed host (loopback by default,
  `AI_ALLOWED_HOSTS` for the private production hosts). Prevents a configuration
  change from sending client documents to an external API.

## D-016 Retryable vs non-retryable processing errors
- LLM/OCR unavailable or timed out -> document returns to RECEIVED, extracted text
  is kept (OCR is not repeated). Encrypted PDF, page limit, invalid file -> FAILED
  with a sanitised reason. Verified live: all 15 documents returned to RECEIVED
  while the model was not yet installed.
