import crypto from "node:crypto";

/**
 * Minimal session handling for a single local reviewer account.
 * Cookie value = base64url(JSON {u, exp}) + "." + HMAC-SHA256(SESSION_SECRET).
 * The cookie is HttpOnly + SameSite=Strict; state-changing requests also need a
 * custom header (see server.ts), which a cross-site form cannot send.
 * Production would use SSO (OIDC) with per-user roles instead.
 */
export const SESSION_COOKIE = "sdi_session";

export interface Session {
  u: string;
  role: "reviewer";
  exp: number;
}

const b64 = (s: string) => Buffer.from(s).toString("base64url");
const sign = (payload: string, secret: string) => crypto.createHmac("sha256", secret).update(payload).digest("base64url");

export function createSessionToken(user: string, secret: string, hours: number): string {
  const payload = b64(JSON.stringify({ u: user, role: "reviewer", exp: Date.now() + hours * 3600_000 } satisfies Session));
  return `${payload}.${sign(payload, secret)}`;
}

export function verifySessionToken(token: string | undefined, secret: string): Session | null {
  if (!token || !secret) return null;
  const [payload, sig] = token.split(".");
  if (!payload || !sig) return null;
  const expected = Buffer.from(sign(payload, secret));
  const got = Buffer.from(sig);
  if (expected.length !== got.length || !crypto.timingSafeEqual(expected, got)) return null;
  try {
    const s = JSON.parse(Buffer.from(payload, "base64url").toString()) as Session;
    return typeof s.exp === "number" && s.exp > Date.now() ? s : null;
  } catch {
    return null;
  }
}

/** Constant-time comparison (hash first so lengths are equal). */
export function safeEqual(a: string, b: string): boolean {
  const ha = crypto.createHash("sha256").update(a).digest();
  const hb = crypto.createHash("sha256").update(b).digest();
  return crypto.timingSafeEqual(ha, hb);
}

/** Simple in-memory login throttle: max `limit` failures per window. */
export class LoginThrottle {
  private failures: number[] = [];
  constructor(
    private readonly limit = 10,
    private readonly windowMs = 15 * 60_000,
  ) {}
  blocked(): boolean {
    const now = Date.now();
    this.failures = this.failures.filter((t) => now - t < this.windowMs);
    return this.failures.length >= this.limit;
  }
  fail(): void {
    this.failures.push(Date.now());
  }
  reset(): void {
    this.failures = [];
  }
}

export function parseCookies(header: string | undefined): Record<string, string> {
  const out: Record<string, string> = {};
  for (const part of (header ?? "").split(";")) {
    const i = part.indexOf("=");
    if (i > 0) out[part.slice(0, i).trim()] = decodeURIComponent(part.slice(i + 1).trim());
  }
  return out;
}
