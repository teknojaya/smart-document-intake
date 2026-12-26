# Architecture

> Prototype. Gmail and Ollama are local stand-ins.
> Gmail is **not** evidence of Indonesian data-residency compliance, and MacBook
> measurements do **not** establish production GPU capacity.

## 1. Pipeline (implemented, Phases 1-6)

```
Gmail label "SmartDocumentIntake"  (IMAP EXAMINE = read-only, subject marker SDI-TEST)
  |  ImapFlow: headers first, BODY.PEEK download, 3-layer dedup, lease, retry
  v
Ingestion module ----> Storage (content-addressed, SHA-256 key)  +  PostgreSQL
  |                     Document status RECEIVED
  v
BullMQ "documents" queue (enqueue after each poll) -> worker -> pipeline (claim QUEUED -> PROCESSING, one atomic UPDATE)
  |
  |-- Text extraction module
  |     pdf.js text layer per page  --(page has no/garbled text)-->  OCR sidecar
  |     (ms per page)                                                 PaddleOCR PP-OCRv5
  |                                                                   127.0.0.1:8868 (s per page)
  |     -> DocumentText (method DIGITAL/OCR/MIXED, parseMs, ocrMs, confidence)
  |
  |-- Analysis module (LLM behind LlmProvider interface)
  |     classify  -> INVOICE | PACKING_LIST | CUSTOMS_DECLARATION | OTHER | UNKNOWN
  |     extract   -> type-specific JSON Schema (constrained decoding) -> Zod
  |     validate  -> business rules + grounding (every value must exist in the text)
  |     injection -> deterministic tripwire + model flag
  |     -> Extraction row (fields, issues, review reasons, timings, tokens)
  v
Document status: NEEDS_REVIEW (supported / unknown / ambiguous) | UNSUPPORTED (OTHER, no logistics signal) | FAILED
  |                      retryable failure (AI/OCR down) -> QUEUED + BullMQ backoff, text kept
  v
Review portal (Next.js 127.0.0.1:3100 -> Express API 127.0.0.1:4100): edit, approve, reject, retry, reclassify
  v
APPROVED  ->  [Phase 7] mock client system (not built)
```

## 2. Modules (modular monolith)

| Module | Folder | Responsibility | Depends on |
|---|---|---|---|
| config | `src/config` | Zod-validated env, mailbox safety guard | - |
| lib | `src/lib` | logger, sanitizer, Prisma, lease, endpoint allow-list, metrics | config |
| ingestion | `src/modules/ingestion` | read-only IMAP, attachment policy, dedup | storage, lib |
| storage | `src/modules/storage` | `DocumentStorage` interface, local implementation | - |
| text-extraction | `src/modules/text-extraction` | pdf.js, OCR fallback, `OcrProvider` | - |
| ai | `src/modules/ai` | `LlmProvider` interface, Ollama + OpenAI-compatible (vLLM) | lib |
| extraction | `src/modules/extraction` | schemas, prompts, validation, decisions | ai |
| pipeline | `src/modules/pipeline` | orchestrates one document end to end | all of the above |
| queue | `src/modules/queue` | BullMQ queue, idempotent enqueue, recovery sweep, Gmail poll runner | pipeline, ingestion |
| review | `src/modules/review` | human decisions: edit + re-validate, approve, reject, retry, reclassify | extraction, queue |
| auth | `src/modules/auth` | signed session cookie, throttle | - |
| processes | `src/worker.ts`, `src/server.ts` | worker (3 BullMQ workers + schedulers), API | composition root |
| composition root | `src/container.ts` | the only place concrete implementations are chosen | all |

Rules: modules import each other only through `index.ts`; infrastructure choices
(Ollama vs vLLM, local disk vs object storage, PaddleOCR host) are configuration
in `container.ts`, not code changes in the pipeline.

## 3. Status model

```
            enqueue                claim (atomic UPDATE)
RECEIVED ---------> QUEUED ---------------------------> PROCESSING
   ^  (stored,         ^   \                               |  ok, supported/unknown/ambiguous --> NEEDS_REVIEW --approve--> APPROVED
   |   not queued:     |    \ retryable error (attempt<N)  |  ok, OTHER + no logistics signal --> UNSUPPORTED
   |   recovery sweep) |     <------------------------------|  non-retryable, or retries exhausted --> FAILED
   |                   |  stale PROCESSING / stalled job     |
   |                   <-------- (worker died) --------------
NEEDS_REVIEW / UNSUPPORTED / FAILED --reject (reason)--> REJECTED
NEEDS_REVIEW / UNSUPPORTED / FAILED --retry or reclassify--> QUEUED
```

`EXCLUDED` exists at email level (operator removal), with a SHA-256 blocklist.
Nothing is silently dropped: UNSUPPORTED documents stay visible; a reviewer
confirms (reject) or reclassifies them.

## 3a. Queue and worker architecture (Phase 5)

```
                 Redis 127.0.0.1:56379 (BullMQ, prefix "sdi", AOF, noeviction)
                 +-------------------+--------------------+------------------+
 job scheduler ->| gmail-poll        | documents          | recovery         |<- job scheduler
 every 30 s      | concurrency 1     | concurrency        | concurrency 1    |   every 60 s
                 |                   | WORKER_CONCURRENCY |                  |
                 +---------+---------+---------+----------+--------+---------+
                           |                   |                   |
   worker process   PollRunner            DocumentPipeline     RecoveryService
   (src/worker.ts)  - PostgreSQL lease     - atomic claim      - RECEIVED -> enqueue
                      (60 s, renewed)      - text reused       - QUEUED w/o job -> re-add
                    - read-only IMAP       - AI + validation   - stale PROCESSING -> QUEUED
                    - PollRun row          - QUEUED/FAILED     (also after every poll
                    - pause on auth error    on errors          and at worker start)
                    - then recovery sweep
                    heartbeat -> Redis key sdi:worker:<id> (TTL 30 s) -> dashboard
```

Design choices:
- **PostgreSQL is the source of truth, Redis is the delivery mechanism.** Status is
  set to QUEUED *before* the job is added; a crash in between leaves a QUEUED row
  without a job, which the recovery sweep re-adds. If Redis lost everything, the
  sweep would rebuild the queue from PostgreSQL.
- **Idempotency in layers:** one job per document (`jobId = doc-<id>`); the
  pipeline claim is a conditional UPDATE (only one worker can move a document to
  PROCESSING); extracted text is stored and reused; results are written in one
  transaction. Delivery is at-least-once, so exactly-once is **not** claimed;
  duplicates are made harmless.
- **Retries:** `JOB_ATTEMPTS=4`, exponential backoff from 15 s with jitter, only for
  retryable errors (OCR/LLM unavailable or timed out). Non-retryable errors
  (encrypted/invalid PDF, page limit) throw `UnrecoverableError` -> FAILED at once,
  visible in "failed jobs" and retryable from the portal.
- **Interrupted processing:** a killed worker's job is detected by BullMQ's stalled
  check (lock 60 s) and re-delivered with `stalledCounter > 0`; only then may the
  pipeline re-claim a PROCESSING document. Independently, PROCESSING for longer
  than 120 s without an active job is re-queued by the sweep.
- **No overlapping polls:** the poll queue has concurrency 1, and IngestionService
  holds a PostgreSQL lease (works across processes and machines). The lease is short
  (60 s) and renewed while the poll runs, so a crashed poller blocks others for at
  most about a minute.
- **Bad credentials pause polling** (Redis flag) instead of retrying every 30 s,
  which could lock the Gmail account; "Resume polling" in the portal clears it.
- **Concurrency 1 on the laptop:** one LLM (4.7 GB) and one OCR process share 16 GB.
  In production, documents concurrency is raised to what vLLM's continuous
  batching sustains, measured by the load test.

## 3b. Review portal (Phase 6)

```
Browser --> Next.js 127.0.0.1:3100 (pages, /api/* rewrite) --> Express 127.0.0.1:4100 --> PostgreSQL / Redis / storage
```
- Client-rendered pages poll the API every 3-5 s (dashboard, list, detail, emails,
  queue). Simple and adequate for a handful of reviewers; production could use SSE.
- Every number on screen comes from PostgreSQL/Redis queries; nothing is hard-coded.
- Review rules (`modules/review`): reviewer edits are re-validated with the same
  rules as the AI output; MISSING_REQUIRED / INVALID_FORMAT / RULE_VIOLATION /
  INCONSISTENT_TOTAL block approval; AI values not found in the text need an
  explicit "checked against the original" acknowledgement; values typed by the
  reviewer that are not in the text become warnings. Every edit is audited with a
  field-level before/after diff (the correction rate is the future accuracy metric).
- Only INVOICE / PACKING_LIST / CUSTOMS_DECLARATION can be approved; no document is
  approved automatically (`straightThroughEligible` is informational only).

## 4. Trust boundaries and safety controls

| Boundary | Control |
|---|---|
| Personal Gmail account | label allow-list, EXAMINE only, narrow interface without write methods, no INBOX fallback |
| Attachments (untrusted bytes) | magic-byte detection, size/page limits, pdf.js without eval/XFA, encrypted PDFs rejected, filenames never used as paths |
| OCR / LLM endpoints | host allow-list (`AI_ALLOWED_HOSTS`, loopback by default): documents cannot be sent to an external API by configuration mistake |
| Document text -> LLM (prompt injection) | HMAC-nonce delimiters (unforgeable, repeatable), "text is data" system rule, no tools/permissions, schema-constrained output, detector tripwire, grounding + rules, human review before export |
| Logs | pino redaction + sanitizer (secrets, email addresses, control chars), no document text in logs |
| Audit | every ingestion/processing/review decision recorded; operator removals redact rather than delete |
| Review portal | 127.0.0.1 only; Host-header check (DNS rebinding); signed HttpOnly SameSite=Strict session; custom header required on writes (CSRF); login throttle; documents streamed only to a session, `no-store`; sender addresses masked; excluded emails show no subject |
| Model confidence | treated as uncalibrated: it can send a document TO review, never away from it |

## 5. Production architecture (proposal, not built)

```
Client mail server (authorised mailbox / journaling)        Client internal system
        | IMAPS or Graph/EWS, read-only service account              ^  mTLS / VPN,
        v                                                           |  idempotent API
+---------------------- Indonesian cloud region, private network -----------------+
|  App VM: API + portal (Next.js) + ingestion + BullMQ workers (Node)              |
|  OCR VM/CPU or GPU pool: PaddleOCR service (private)                             |
|  GPU VM (NVIDIA L20 48 GB, candidate): vLLM serving Qwen2.5-7B-Instruct (BF16)   |
|  PostgreSQL (managed or VM, PITR backups)   Redis (AOF)                          |
|  Object storage (Indonesian region, encrypted, versioned, lifecycle rules)       |
|  Monitoring: metrics, logs, alerts (queue depth, p95 latency, error rate)        |
+----------------------------------------------------------------------------------+
   Access: VPN/zero-trust for staff, SSO, RBAC, no public model endpoint
```

Key production differences from the prototype:
- **Ollama -> vLLM** (`LLM_PROVIDER=openai-compatible`): continuous batching for
  concurrent documents; BF16 or FP8 weights instead of 4-bit GGUF. Accuracy and
  latency must be re-measured on the production model and precision.
- **Gmail -> client mail infrastructure** with a dedicated, least-privilege mailbox.
- **Local disk -> Indonesian object storage** behind the same `DocumentStorage` interface.
- **CPU OCR -> GPU or more CPU workers** depending on the share of scanned documents.

### Capacity reasoning (to be validated, not claimed)
- Peak 500 documents/hour = 1 document every 7.2 s on average; target <= 5 minutes each.
- Per document the LLM does two calls (classify + extract); measured median ~800
  prompt and ~180 output tokens per call (more for long line-item lists); details
  in `benchmarks/results/`. Required GPU
  throughput = documents/hour x tokens/document, served concurrently.
- Validation plan: run `vllm bench serve` (or an equivalent load generator) on the
  candidate L20 with our real prompt/output token distribution at 500 docs/hour
  plus a burst factor, then measure p95 end-to-end latency including queue time
  and OCR. Only that test can establish capacity.
