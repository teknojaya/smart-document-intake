-- CreateEnum
CREATE TYPE "DocumentType" AS ENUM ('INVOICE', 'PACKING_LIST', 'CUSTOMS_DECLARATION', 'OTHER', 'UNKNOWN');

-- AlterTable
ALTER TABLE "Document" ADD COLUMN     "documentType" "DocumentType",
ADD COLUMN     "lastError" TEXT,
ADD COLUMN     "processedAt" TIMESTAMP(3),
ADD COLUMN     "processingStartedAt" TIMESTAMP(3);

-- CreateTable
CREATE TABLE "Extraction" (
    "id" TEXT NOT NULL,
    "documentId" TEXT NOT NULL,
    "mode" TEXT NOT NULL,
    "promptVersion" TEXT NOT NULL,
    "model" TEXT NOT NULL,
    "documentType" "DocumentType" NOT NULL,
    "classification" JSONB,
    "fields" JSONB,
    "issues" JSONB NOT NULL,
    "reviewReasons" JSONB NOT NULL,
    "injectionSuspected" BOOLEAN NOT NULL,
    "straightThroughEligible" BOOLEAN NOT NULL,
    "outcome" TEXT NOT NULL,
    "classifyMs" INTEGER NOT NULL,
    "extractMs" INTEGER NOT NULL,
    "analysisMs" INTEGER NOT NULL,
    "calls" JSONB NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "Extraction_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "Extraction_documentId_createdAt_idx" ON "Extraction"("documentId", "createdAt");

-- AddForeignKey
ALTER TABLE "Extraction" ADD CONSTRAINT "Extraction_documentId_fkey" FOREIGN KEY ("documentId") REFERENCES "Document"("id") ON DELETE CASCADE ON UPDATE CASCADE;
