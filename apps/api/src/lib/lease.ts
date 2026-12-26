import crypto from "node:crypto";
import type { PrismaClient } from "../generated/prisma/client";

/**
 * Exclusive, expiring lease stored in PostgreSQL.
 * Acquisition is a single conditional UPDATE, so two processes can never both
 * win: PostgreSQL row locking serialises the updates.
 */
export async function tryAcquireLease(prisma: PrismaClient, name: string, ttlMs: number): Promise<string | undefined> {
  const owner = crypto.randomUUID();
  const now = new Date();
  // A new lease row starts already expired (epoch), so the first caller can claim it.
  await prisma.jobLease.upsert({ where: { name }, create: { name, expiresAt: new Date(0) }, update: {} });
  const { count } = await prisma.jobLease.updateMany({
    where: { name, expiresAt: { lt: now } },
    data: { owner, expiresAt: new Date(now.getTime() + ttlMs) },
  });
  return count === 1 ? owner : undefined;
}

export async function releaseLease(prisma: PrismaClient, name: string, owner: string): Promise<void> {
  // Only the owner may release; an expired-and-retaken lease is left alone.
  await prisma.jobLease.updateMany({ where: { name, owner }, data: { owner: null, expiresAt: new Date(0) } });
}

/** Extends a lease the caller still owns. Returns false if it was lost (expired and retaken). */
export async function renewLease(prisma: PrismaClient, name: string, owner: string, ttlMs: number): Promise<boolean> {
  const { count } = await prisma.jobLease.updateMany({ where: { name, owner }, data: { expiresAt: new Date(Date.now() + ttlMs) } });
  return count === 1;
}

/**
 * Holds a short lease and renews it every ttl/3 while `work` runs. If the process
 * dies, the lease expires within `ttlMs`, so a crashed poller blocks others for at
 * most about a minute instead of the full worst-case job duration.
 */
export async function withRenewedLease<T>(prisma: PrismaClient, name: string, ttlMs: number, work: () => Promise<T>): Promise<T | undefined> {
  const owner = await tryAcquireLease(prisma, name, ttlMs);
  if (!owner) return undefined;
  const timer = setInterval(() => void renewLease(prisma, name, owner, ttlMs).catch(() => undefined), Math.max(1000, Math.floor(ttlMs / 3)));
  try {
    return await work();
  } finally {
    clearInterval(timer);
    await releaseLease(prisma, name, owner);
  }
}

/** Exponential backoff with jitter: 2s, 4s, 8s ... (+ up to 1s random). */
export function backoffMs(attempt: number, baseMs = 2000, maxMs = 60_000): number {
  return Math.min(baseMs * 2 ** (attempt - 1), maxMs) + Math.floor(Math.random() * 1000);
}
