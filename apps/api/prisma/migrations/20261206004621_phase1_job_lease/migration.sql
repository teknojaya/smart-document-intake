/*
  Warnings:

  - You are about to drop the column `leaseOwner` on the `MailboxCursor` table. All the data in the column will be lost.
  - You are about to drop the column `leaseUntil` on the `MailboxCursor` table. All the data in the column will be lost.

*/
-- AlterTable
ALTER TABLE "MailboxCursor" DROP COLUMN "leaseOwner",
DROP COLUMN "leaseUntil";

-- CreateTable
CREATE TABLE "JobLease" (
    "name" TEXT NOT NULL,
    "owner" TEXT,
    "expiresAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "JobLease_pkey" PRIMARY KEY ("name")
);
