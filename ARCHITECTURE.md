# Architecture

## Prototype pipeline (target)

```
Gmail label (EXAMINE, read-only)
  -> ingestion (ImapFlow + mailparser, attachment policy, dedup)
  -> storage (content-addressed) + PostgreSQL records       [Phase 1]
  -> BullMQ queue -> worker: text extraction / OCR          [Phases 2, 5]
  -> AI provider (Ollama now, vLLM later) + Zod + rules     [Phases 3, 4]
  -> review portal (Next.js)                                [Phase 6]
  -> mock internal system (idempotent API)                  [Phase 7]
```

## Phase 1 components

| File | Responsibility |
|------|----------------|
| `apps/api/src/config/env.ts` | Zod-validated config, mailbox safety guard |
| `apps/api/src/modules/ingestion/readonly-mailbox.ts` | Only IMAP surface: connect, EXAMINE, search, fetch |
| `apps/api/src/modules/ingestion/attachment-policy.ts` | Pure rules: inline images, size, magic bytes |
| `apps/api/src/modules/ingestion/ingestion.service.ts` | Poll flow, dedup layers, single transaction per email |
| `apps/api/src/modules/storage/*` | Storage interface + local content-addressed impl |
| `apps/api/prisma/schema.prisma` | EmailMessage, EmailAttachment, Document, AuditEvent, MailboxCursor |

Production architecture is described after Phase 9.
