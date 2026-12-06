# Learning Log

## Phase 1 - IMAP concepts

- **IMAP vs POP3:** IMAP leaves mail on the server and lets clients search and fetch
  parts. Gmail exposes labels as IMAP folders.
- **SELECT vs EXAMINE:** SELECT opens read-write; EXAMINE opens read-only. We use
  EXAMINE and check the server confirmed it.
- **BODY.PEEK[]:** fetching `BODY[]` sets `\Seen`; `BODY.PEEK[]` does not. ImapFlow
  uses PEEK for `source`, and EXAMINE blocks flag changes anyway (two safeguards).
- **UID and UIDVALIDITY:** UIDs are per-mailbox and ascending. If the server
  renumbers, UIDVALIDITY changes and old UIDs are invalid.
- **`N:*` quirk:** a UID range `N:*` always returns the highest UID even if it is
  below N, so results are filtered in code.
- **Message-ID:** sender-generated header, normally unique but not guaranteed and can
  be missing - which is why it is one layer, not the only layer.
- **MIME:** an email is a tree of parts. mailparser flattens attachments and marks
  `related` parts (cid images embedded in HTML, e.g. signature logos).
- **App Password:** a 16-character password for IMAP when 2-step verification is on.
  It is account-wide: it cannot be scoped to one label.

## Phase 1 - lessons from the live test
- **CONDSTORE / MODSEQ:** every change to a message (flags, labels) gives it a new
  modification sequence number. Comparing per-message MODSEQ before and after is
  strong evidence nothing was modified. Gmail's mailbox HIGHESTMODSEQ is shared
  across the account, so it is not proof on its own.
- **Fail-safe is not the same as diagnosable:** the first version hid the server's
  reason for "mailbox unavailable". Fail closed, but keep a sanitised cause.
- **Provider limits matter:** Gmail throttles frequent new IMAP connections.
