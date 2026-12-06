-- CreateEnum
CREATE TYPE "TextMethod" AS ENUM ('DIGITAL', 'OCR', 'MIXED');

-- CreateTable
CREATE TABLE "DocumentText" (
    "id" TEXT NOT NULL,
    "documentId" TEXT NOT NULL,
    "method" "TextMethod" NOT NULL,
    "pageCount" INTEGER NOT NULL,
    "charCount" INTEGER NOT NULL,
    "text" TEXT NOT NULL,
    "pages" JSONB NOT NULL,
    "parseMs" INTEGER NOT NULL,
    "ocrMs" INTEGER NOT NULL,
    "ocrEngine" TEXT,
    "ocrConfidence" DOUBLE PRECISION,
    "warnings" JSONB NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "DocumentText_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "DocumentText_documentId_key" ON "DocumentText"("documentId");

-- AddForeignKey
ALTER TABLE "DocumentText" ADD CONSTRAINT "DocumentText_documentId_fkey" FOREIGN KEY ("documentId") REFERENCES "Document"("id") ON DELETE CASCADE ON UPDATE CASCADE;
