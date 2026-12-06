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

/** Exponential backoff with jitter: 2s, 4s, 8s ... (+ up to 1s random). */
export function backoffMs(attempt: number, baseMs = 2000, maxMs = 60_000): number {
  return Math.min(baseMs * 2 ** (attempt - 1), maxMs) + Math.floor(Math.random() * 1000);
}
