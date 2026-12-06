-- AlterEnum
ALTER TYPE "AttachmentOutcome" ADD VALUE 'BLOCKED';

-- AlterEnum
ALTER TYPE "EmailStatus" ADD VALUE 'EXCLUDED';

-- AlterTable
ALTER TABLE "MailboxCursor" ADD COLUMN     "leaseOwner" TEXT,
ADD COLUMN     "leaseUntil" TIMESTAMP(3);

-- CreateTable
CREATE TABLE "BlockedContent" (
    "sha256" TEXT NOT NULL,
    "reason" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "BlockedContent_pkey" PRIMARY KEY ("sha256")
);
