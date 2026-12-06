/**
 * "Approved local AI endpoints": OCR and LLM calls may only go to hosts on an
 * allow-list (default: loopback only). This prevents a configuration mistake
 * (or a malicious .env change) from silently sending client documents to an
 * external service. Production adds the private vLLM / OCR hostnames here.
 */
const DEFAULT_ALLOWED = ["127.0.0.1", "localhost", "::1"];

export function allowedHosts(): string[] {
  const extra = (process.env.AI_ALLOWED_HOSTS ?? "").split(",").map((h) => h.trim().toLowerCase()).filter(Boolean);
  return [...DEFAULT_ALLOWED, ...extra];
}

export function assertApprovedEndpoint(url: string, purpose: string): void {
  let host: string;
  try {
    host = new URL(url).hostname.toLowerCase().replace(/^\[|\]$/g, "");
  } catch {
    throw new Error(`${purpose} endpoint is not a valid URL`);
  }
  if (!allowedHosts().includes(host)) {
    throw new Error(`${purpose} endpoint host "${host}" is not on the approved list (AI_ALLOWED_HOSTS).`);
  }
}
