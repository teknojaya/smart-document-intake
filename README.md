# Smart Document Intake (prototype)

Working prototype: logistics documents arrive by email, are parsed
(PDF text / OCR), classified and extracted by a **self-hosted** LLM, reviewed by
staff, then sent to the client's internal system.

> Prototype only. Gmail and Ollama are local stand-ins. Gmail is **not** evidence
> of Indonesian data-residency compliance.

## Layout

```
apps/api/                 Express + workers (modular monolith)
  prisma/schema.prisma    Data model
  src/config/env.ts       Validated configuration + mailbox safety guard
  src/lib/                Logger, sanitizer, Prisma client
  src/modules/ingestion/  Gmail IMAP ingestion (Phase 1)
  src/modules/storage/    Storage interface + local implementation
  scripts/                CLI entry points (check, ingest, report)
  test/                   Unit tests
docker-compose.yml        Dedicated Postgres (55432) + Redis (56379), localhost only
storage/attachments/      Stored documents (git-ignored)
```

## Dedicated ports

| Service    | Port  |
|------------|-------|
| PostgreSQL | 55432 |
| Redis      | 56379 |
| API        | 4100  |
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

See ARCHITECTURE.md, DECISIONS.md, STATUS.md and LEARNING_LOG.md.
