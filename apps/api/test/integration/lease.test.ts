import { afterAll, describe, expect, it } from "vitest";
import { backoffMs, releaseLease, tryAcquireLease, withRenewedLease } from "../../src/lib/lease";
import { disconnectPrisma, getPrisma } from "../../src/lib/prisma";
import { ImapAuthError, ImapConnectionError, MailboxUnavailableError, isRetryableImapError } from "../../src/modules/ingestion";

// Uses the project's own PostgreSQL container (port 55432).
const prisma = getPrisma();
afterAll(async () => {
  await prisma.jobLease.deleteMany({ where: { name: { startsWith: "test:" } } });
  await disconnectPrisma();
});

describe("JobLease (PostgreSQL)", () => {
  it("renewed lease outlives its TTL while work runs, and is released afterwards", async () => {
    const name = `test:renew-${Date.now()}`;
    const result = await withRenewedLease(prisma, name, 1500, async () => {
      await new Promise((r) => setTimeout(r, 3200)); // > 2x TTL
      expect(await tryAcquireLease(prisma, name, 1500)).toBeUndefined(); // still held thanks to renewal
      return "done";
    });
    expect(result).toBe("done");
    expect(await tryAcquireLease(prisma, name, 1500)).toBeDefined(); // released
  });
  it("a crashed holder (no renewal) blocks others only until the short TTL expires", async () => {
    const name = `test:crash-${Date.now()}`;
    expect(await tryAcquireLease(prisma, name, 1000)).toBeDefined(); // holder "dies" without releasing
    expect(await tryAcquireLease(prisma, name, 1000)).toBeUndefined();
    await new Promise((r) => setTimeout(r, 1100));
    expect(await tryAcquireLease(prisma, name, 1000)).toBeDefined();
  });
  it("first caller can acquire a brand-new lease", async () => {
    const name = `test:new:${Date.now()}`;
    expect(await tryAcquireLease(prisma, name, 10_000)).toBeTypeOf("string");
  });
  it("exactly one of 10 concurrent callers wins", async () => {
    const name = `test:race:${Date.now()}`;
    const owners = await Promise.all(Array.from({ length: 10 }, () => tryAcquireLease(prisma, name, 10_000)));
    expect(owners.filter(Boolean)).toHaveLength(1);
  });
  it("can be re-acquired after release, and after expiry", async () => {
    const name = `test:cycle:${Date.now()}`;
    const a = await tryAcquireLease(prisma, name, 10_000);
    expect(await tryAcquireLease(prisma, name, 10_000)).toBeUndefined();
    await releaseLease(prisma, name, a!);
    const b = await tryAcquireLease(prisma, name, 50);
    expect(b).toBeTypeOf("string");
    await new Promise((r) => setTimeout(r, 100)); // holder "crashed": lease expires
    expect(await tryAcquireLease(prisma, name, 10_000)).toBeTypeOf("string");
  });
  it("a non-owner cannot release someone else's lease", async () => {
    const name = `test:owner:${Date.now()}`;
    await tryAcquireLease(prisma, name, 10_000);
    await releaseLease(prisma, name, "not-the-owner");
    expect(await tryAcquireLease(prisma, name, 10_000)).toBeUndefined();
  });
});

describe("IMAP error classification and backoff", () => {
  it("retries only temporary failures", () => {
    expect(isRetryableImapError(new ImapConnectionError("ECONNRESET"))).toBe(true);
    expect(isRetryableImapError(new MailboxUnavailableError("throttled", true))).toBe(true);
    expect(isRetryableImapError(new MailboxUnavailableError("NONEXISTENT", false))).toBe(false);
    expect(isRetryableImapError(new ImapAuthError("bad password"))).toBe(false);
    expect(isRetryableImapError(new Error("database down"))).toBe(false);
  });
  it("backs off exponentially with bounded jitter", () => {
    expect(backoffMs(1)).toBeGreaterThanOrEqual(2000);
    expect(backoffMs(1)).toBeLessThan(3000);
    expect(backoffMs(3)).toBeGreaterThanOrEqual(8000);
    expect(backoffMs(20)).toBeLessThan(61_000);
  });
});
