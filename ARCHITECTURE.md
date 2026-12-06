# Architecture

> Prototype. Gmail and Ollama are local stand-ins.
> Gmail is **not** evidence of Indonesian data-residency compliance, and MacBook
> measurements do **not** establish production GPU capacity.

## 1. Pipeline (implemented, Phases 1-4)

```
Gmail label "SmartDocumentIntake"  (IMAP EXAMINE = read-only, subject marker SDI-TEST)
  |  ImapFlow: headers first, BODY.PEEK download, 3-layer dedup, lease, retry
  v
Ingestion module ----> Storage (content-addressed, SHA-256 key)  +  PostgreSQL
  |                     Document status RECEIVED
  v
Pipeline (claim RECEIVED -> PROCESSING with one atomic UPDATE)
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
Document status: NEEDS_REVIEW (supported/unknown) | UNSUPPORTED (clearly unrelated) | FAILED
  |                      retryable failure (AI/OCR down) -> back to RECEIVED, text kept
  v
[Phase 5] BullMQ queue/workers   [Phase 6] Review portal   [Phase 7] Mock client system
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
| composition root | `src/container.ts` | the only place concrete implementations are chosen | all |

Rules: modules import each other only through `index.ts`; infrastructure choices
(Ollama vs vLLM, local disk vs object storage, PaddleOCR host) are configuration
in `container.ts`, not code changes in the pipeline.

## 3. Status model

```
RECEIVED --claim--> PROCESSING --ok--> NEEDS_REVIEW --approve--> APPROVED --export--> EXPORTED
    ^                   |         \--> UNSUPPORTED (OTHER, confident)
    |                   |--retryable error (LLM/OCR down, timeout)--> RECEIVED (text kept)
    |                   \--non-retryable (encrypted PDF, page limit)--> FAILED
  QUEUED (Phase 5)
```

`EXCLUDED` exists at email level (operator removal), with a SHA-256 blocklist.

## 4. Trust boundaries and safety controls

| Boundary | Control |
|---|---|
| Personal Gmail account | label allow-list, EXAMINE only, narrow interface without write methods, no INBOX fallback |
| Attachments (untrusted bytes) | magic-byte detection, size/page limits, pdf.js without eval/XFA, encrypted PDFs rejected, filenames never used as paths |
| OCR / LLM endpoints | host allow-list (`AI_ALLOWED_HOSTS`, loopback by default): documents cannot be sent to an external API by configuration mistake |
| Document text -> LLM (prompt injection) | random-nonce delimiters, "text is data" system rule, no tools/permissions, schema-constrained output, detector tripwire, grounding + rules, human review before export |
| Logs | pino redaction + sanitizer (secrets, email addresses, control chars), no document text in logs |
| Audit | every ingestion/processing decision recorded; operator removals redact rather than delete |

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
