// Public surface of the ingestion module. Other modules import from here only.
export { IngestionService } from "./ingestion.service";
export type { PollSummary, MessageResult, AttachmentResult, PollOptions } from "./ingestion.service";
export { ImapAuthError, ImapConnectionError, MailboxUnavailableError, isRetryableImapError, withReadOnlyMailbox } from "./readonly-mailbox";
