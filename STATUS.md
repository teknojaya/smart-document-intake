# Status

| Phase | Scope | Status |
|-------|-------|--------|
| 0 | Environment inspection, project skeleton, infra config | Done |
| 1 | Real Gmail IMAP ingestion | Approved and committed (2026-12-06) |
| 2 | PDF parsing + OCR | Done and tested (2026-12-06), not committed |
| 3 | Self-hosted LLM (Ollama, qwen2.5:7b) | Done and tested (2026-12-06), not committed |
| 4 | Classification + extraction | Done and tested (2026-12-06), not committed |
| 5 | Redis + BullMQ | Not started |
| 6 | Review portal | Not started |
| 7 | Mock internal-system integration | Not started |
| 8 | Security + testing | Not started |
| 9 | Benchmarking | Not started |

## Environment (inspected 2026-12-05)

- macOS 26.7.1, Apple Silicon (arm64), 16 GB RAM, ~239 GB free disk.
- Node 24.22.2, pnpm 12.18.0, Docker 29.9.2 / Compose 5.6.1, Git 2.54.
- Docker daemon was **not running** at inspection time.
- Ollama 0.40.21 installed via Homebrew; runs as a project process on 127.0.0.1:11534 (not a system service).
- uv 0.13.13 (Homebrew) for the OCR Python 3.12 venv; aria2 for a resumable model download.
- Python: system 3.9.6, Homebrew 3.15. PaddleOCR (Phase 2) will likely need a
  separate, older Python (3.10-3.12) in an isolated venv or container.
- A native PostgreSQL 18 is installed but not listening; this project does not
  use it (it has its own container on 55432).

## Test results (Phase 1, 2026-12-06, real Gmail)

| Test | Result |
|------|--------|
| Unit tests (policy, guard, masking, storage) | 22/22 pass |
| `.env`, `storage/`, generated client excluded from Git (`git add --dry-run .`) | Pass |
| Auth with App Password, EXAMINE `SmartDocumentIntake`, server confirms read-only | Pass |
| UID 1 `SDI-TEST Invoice` -> PDF detected by magic bytes, REGISTERED | Pass |
| UID 2 `SDI-TEST Normal Email` -> NO_ATTACHMENT | Pass |
| UID 3 `SDI-TEST Other Document` -> PDF REGISTERED (not classified) | Pass |
| Stored files: SHA-256 of bytes == file name, mode 0600, no temp leftovers | Pass |
| Second poll -> searched from UID 4, 0 candidates (`N:*` quirk filtered) | Pass |
| Rescan -> 3x ALREADY_PROCESSED (layer 1: mailbox+UIDVALIDITY+UID) | Pass |
| Simulated UIDVALIDITY change -> cursor reset + audit, 3x DUPLICATE_MESSAGE (layer 2) | Pass |
| Simulated new emails with same files -> attachments DUPLICATE, still 2 documents/2 files (layer 3) | Pass |
| Gmail state before vs after: flags (all unread), labels, per-message MODSEQ | Identical |
| Mailbox HIGHESTMODSEQ | 7480851 -> 7480853 (see limitations) |
| Transient Gmail failure during rapid reconnects | Failed safely: MailboxUnavailableError, no fallback |

## Phase 1 finalization (2026-12-06)

| Test | Result |
|------|--------|
| UID 3 (real personal document) excluded: file deleted, document row deleted, SHA-256 blocklisted, 2 audit events redacted | Done (`scripts/admin/exclude-email.ts`, dry run first) |
| Next poll: UID 3 `ALREADY_PROCESSED (Recorded as EXCLUDED)`, body never downloaded | Pass |
| Simulation records removed without DB reset (2 emails, 1 document row, 10 audit events) and rebuilt by a live read-only poll | Pass |
| Lease bug found by the live test (first acquisition always failed) | Fixed; regression test added |
| Two `ingest:once` processes started together | One polled, the other `POLL_ALREADY_RUNNING` (exit 2) |
| Unreachable IMAP host | Retried after ~2.1 s and ~4.3 s, then failed (3 attempts) |
| Non-existent label | `NONEXISTENT`, failed on attempt 1, no retry, no INBOX fallback |
| Lease: 10 concurrent acquirers | Exactly 1 winner |
| Gmail after all Phase 1 work | Per-message flags, labels, MODSEQ identical to baseline; all unread |
| Unit + integration tests | 28/28 pass |
| Commit content scan | No credentials, address, personal filename or blocked hash in committed files |

## Known limitations (Phase 1)
- Gmail's HIGHESTMODSEQ is account-wide, so it can rise from unrelated activity;
  per-message MODSEQ is the evidence used.
- One new IMAP connection per poll; rapid reconnects triggered a transient Gmail
  failure. Production: one long-lived connection (IDLE) or the client's own mail infra.
- Single poller assumed; concurrent pollers are protected by unique constraints but
  would produce errors instead of clean skips. Phase 5 makes polling a single BullMQ job.
- Polling, not push. Latency is up to IMAP_POLL_INTERVAL_SECONDS (30 s), acceptable
  against a 5-minute target.
- No antivirus scanning or PDF sanitisation of attachments yet (Phase 8 discussion).

## Phases 2-4 (2026-12-06)

| Test | Result |
|---|---|
| Unit + integration tests | **72/72** pass (`pnpm test` = typecheck + vitest) |
| PaddleOCR 3.8 / PaddlePaddle 3.3.1 on Apple Silicon | Native arm64, CPU only, works |
| Digital PDFs: text layer, EN + JA | p50 5 ms; Japanese via CMaps, quality 1.0 |
| Scans (JA PDF, EN PNG, EN PDF) | OCR 7.4-8.0 s/page; CER 3.1% JA, 0.2% EN |
| Encrypted PDF, page limit, invalid PDF, parse timeout | Rejected (tests); timeout bug found and fixed |
| Ollama raw HTTP inference + JSON-schema output (EN, JA) | Works; 12.7 tok/s decode |
| Cold vs warm | 15.0 s cold, 10.6 s warm p50 (classification) |
| AI unavailable (model missing), live | 15/15 documents back to RECEIVED, text kept, audited |
| Malformed AI output, timeout, unavailable, repair retry | Unit tests (mocked HTTP) |
| Pipeline on 15 documents (14 synthetic + real Gmail invoice) | 15/15 processed; statuses as designed |
| Concurrent processing of one document | Exactly one worker processes it (PostgreSQL test) |
| Evaluation two-step / combined | critical fields 44/44 both; fully correct 11/14 vs 12/14 |
| Prompt injection document | Model ignored it; detector flagged; not straight-through |
| Missing fields | null returned (no guessed currency); MISSING_REQUIRED reported |
| Unrelated EN/JA notices | OTHER -> UNSUPPORTED, no extraction call |
| Gmail after Phases 2-4 | Per-message state identical to baseline; all unread |

## Known limitations (Phases 2-4)
- OCR errors pass grounding (grounding compares with OCR text). Scanned documents
  need human review of names/descriptions.
- Random prompt nonce makes runs non-repeatable; borderline documents (continuation
  pages) flip between INVOICE / OTHER / UNKNOWN. A confidently-wrong OTHER becomes
  UNSUPPORTED and could hide a real page. Proposed: deterministic nonce (HMAC of the
  text with a server secret) and continuation-page signals routed to review.
- Intermittent stalls (one OCR call >180 s, three LLM calls 89-198 s) under memory
  pressure on a 16 GB laptop; cause not proven. Timeouts turn them into retries.
- OCR sidecar cannot cancel a running request; one request at a time (lock).
- Evaluation set is 14 synthetic documents: behaviour evidence, not accuracy proof.
- `straightThroughEligible` is computed but never acted on (all go to review).
- Processing is a CLI loop; BullMQ workers and stale-PROCESSING recovery are Phase 5.
- vLLM provider is unit-tested with a mocked server only.
- The real Gmail invoice contains business details (company, address, phone); it is
  stored locally only (git-ignored storage, local DB).
