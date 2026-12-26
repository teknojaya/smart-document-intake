-- AlterEnum
ALTER TYPE "DocumentStatus" ADD VALUE 'REJECTED';

-- AlterTable
ALTER TABLE "Document" ADD COLUMN     "attempts" INTEGER NOT NULL DEFAULT 0,
ADD COLUMN     "forcedType" "DocumentType",
ADD COLUMN     "processingMs" INTEGER,
ADD COLUMN     "queueWaitMs" INTEGER,
ADD COLUMN     "queuedAt" TIMESTAMP(3),
ADD COLUMN     "reviewIssues" JSONB,
ADD COLUMN     "reviewNote" TEXT,
ADD COLUMN     "reviewedAt" TIMESTAMP(3),
ADD COLUMN     "reviewedBy" TEXT,
ADD COLUMN     "reviewedFields" JSONB;

-- CreateTable
CREATE TABLE "PollRun" (
    "id" TEXT NOT NULL,
    "startedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "finishedAt" TIMESTAMP(3),
    "ok" BOOLEAN NOT NULL DEFAULT false,
    "skipped" TEXT,
    "error" TEXT,
    "candidates" INTEGER NOT NULL DEFAULT 0,
    "newEmails" INTEGER NOT NULL DEFAULT 0,
    "documents" INTEGER NOT NULL DEFAULT 0,
    "durationMs" INTEGER,

    CONSTRAINT "PollRun_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "PollRun_startedAt_idx" ON "PollRun"("startedAt");
