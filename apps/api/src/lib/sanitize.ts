/**
 * Removes secrets and personal data from text before it is logged or stored.
 * Used for every error message that leaves a module boundary.
 */
const secrets = new Set<string>();

/** Register a runtime secret (e.g. the IMAP password) so it is masked everywhere. */
export function registerSecret(value: string | undefined): void {
  if (value && value.length >= 4) {
    secrets.add(value);
    // App Passwords are often typed with or without spaces; mask both forms.
    const compact = value.replace(/\s+/g, "");
    if (compact.length >= 4) secrets.add(compact);
  }
}

const EMAIL_RE = /([A-Za-z0-9._%+-])[A-Za-z0-9._%+-]*@([A-Za-z0-9.-]+\.[A-Za-z]{2,})/g;

export function maskEmail(address: string | undefined | null): string {
  if (!address) return "";
  return address.replace(EMAIL_RE, (_m, first: string, domain: string) => `${first}***@${domain}`);
}

export function sanitizeText(input: string, maxLength = 500): string {
  let out = input;
  for (const s of secrets) out = out.split(s).join("[REDACTED]");
  out = maskEmail(out);
  // Strip control characters (log injection) and cap the length.
  out = out.replace(/[\u0000-\u0008\u000B-\u001F\u007F]/g, " ");
  return out.length > maxLength ? `${out.slice(0, maxLength)}...` : out;
}

export function sanitizeError(err: unknown): string {
  if (err instanceof Error) return sanitizeText(`${err.name}: ${err.message}`);
  return sanitizeText(String(err));
}
