# Smart Document Intake (prototype)

Working prototype: logistics documents arrive by email, are parsed
(PDF text / OCR), classified and extracted by a **self-hosted** LLM, reviewed by
staff, then sent to the client's internal system.

> Prototype only. Gmail and Ollama are local stand-ins. Gmail is **not** evidence
> of Indonesian data-residency compliance.

## Layout

```
apps/api/                 API, pipeline and workers (modular monolith, TypeScript)
  prisma/schema.prisma    Data model
  src/config/env.ts       Validated configuration + mailbox safety guard
  src/lib/                Logger, sanitizer, Prisma client
  src/modules/ingestion/  Gmail IMAP ingestion (Phase 1)
  src/modules/storage/    Storage interface + local implementation
  src/modules/text-extraction/  pdf.js text layer + OCR fallback (Phase 2)
  src/modules/ai/         LlmProvider: Ollama (local) / OpenAI-compatible (vLLM) (Phase 3)
  src/modules/extraction/ Schemas, prompts, grounding, rules, decisions (Phase 4)
  src/modules/pipeline/   One document end to end (Phase 4)
  scripts/                CLI entry points (check, ingest, report)
  test/                   Unit tests
services/ocr/             PaddleOCR sidecar (Python 3.12 venv, 127.0.0.1:8868)
datasets/synthetic/       Synthetic EN/JA documents + ground truth (all fictitious)
benchmarks/results/       Raw measurement files (JSON)
docker-compose.yml        Dedicated Postgres (55432) + Redis (56379), localhost only
storage/attachments/      Stored documents (git-ignored)
```

## Dedicated ports

| Service    | Port  |
|------------|-------|
| PostgreSQL | 55432 |
| Redis      | 56379 |
| API        | 4100  |
| OCR sidecar (PaddleOCR) | 8868 |
| Ollama | 11534 |
| Web portal | 3100 (Phase 6) |
| Mock logistics system | 4200 (Phase 7) |

## Setup

```bash
pnpm install
cp .env.example .env              # then enter IMAP_USER / IMAP_PASSWORD yourself
docker compose up -d              # Docker Desktop must be running
pnpm api exec prisma migrate dev --name init
pnpm api test
pnpm api imap:check               # read-only: counts only, writes nothing
pnpm api ingest:once              # one poll
pnpm api ingest:report            # what is in the database
pnpm api ingest:once --rescan     # re-examine everything: proves idempotency
```

## Phases 2-4: local OCR and LLM

```bash
# OCR sidecar (first start downloads PP-OCRv5 weights once)
cd services/ocr && uv venv --python 3.12 .venv && uv pip install --python .venv/bin/python \
  paddlepaddle==3.3.1 paddleocr==3.8.0 pypdfium2 pillow
.venv/bin/python -I ocr_server.py                      # 127.0.0.1:8868

# Local LLM
OLLAMA_HOST=127.0.0.1:11534 ollama serve
OLLAMA_HOST=127.0.0.1:11534 ollama pull qwen2.5:7b

# Dataset, pipeline, measurements
pnpm api exec tsx scripts/dataset/generate-synthetic.ts && services/ocr/.venv/bin/python -I services/ocr/make_scans.py .
pnpm api exec tsx scripts/register-local.ts datasets/synthetic/docs/*   # manual-upload test path
pnpm api exec tsx scripts/process-pending.ts                            # text -> AI -> validation -> DB
pnpm api exec tsx scripts/bench/text-extraction.ts --runs 2
pnpm api exec tsx scripts/bench/llm-latency.ts
pnpm api exec tsx scripts/bench/eval-extraction.ts --modes two-step,combined
```

See ARCHITECTURE.md, DECISIONS.md, STATUS.md and LEARNING_LOG.md.
