-- AlterEnum
-- This migration adds more than one value to an enum.
-- With PostgreSQL versions 11 and earlier, this is not possible
-- in a single migration. This can be worked around by creating
-- multiple migrations, each migration adding only one value to
-- the enum.


ALTER TYPE "AuditAction" ADD VALUE 'DIGEST_LIST_ALLOWED';
ALTER TYPE "AuditAction" ADD VALUE 'DIGEST_LIST_OFF';
ALTER TYPE "AuditAction" ADD VALUE 'DIGEST_LIST_ON';
ALTER TYPE "AuditAction" ADD VALUE 'DIGEST_LIST_SEND_PRESSED';

-- CreateTable
CREATE TABLE "DigestAllowedList" (
    "id" TEXT NOT NULL,
    "portal" TEXT NOT NULL DEFAULT 'taxscan',
    "mcListId" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "active" BOOLEAN NOT NULL DEFAULT true,
    "offReason" TEXT,
    "addedByUserId" TEXT,
    "addedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "DigestAllowedList_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "DigestListSend" (
    "id" TEXT NOT NULL,
    "portal" TEXT NOT NULL DEFAULT 'taxscan',
    "runId" TEXT NOT NULL,
    "runDate" DATE NOT NULL,
    "state" "DigestSendState" NOT NULL DEFAULT 'PENDING',
    "segmentId" TEXT NOT NULL,
    "mcCampaignName" TEXT NOT NULL,
    "mcCampaignId" TEXT,
    "subject" TEXT NOT NULL,
    "listNames" TEXT[],
    "counted" INTEGER NOT NULL,
    "targeted" INTEGER,
    "reached" INTEGER,
    "unsubscribes" INTEGER,
    "bounces" INTEGER,
    "complaints" INTEGER,
    "complaintBrakeAt" TIMESTAMP(3),
    "createAttemptedAt" TIMESTAMP(3),
    "createSentAt" TIMESTAMP(3),
    "scheduleAttemptedAt" TIMESTAMP(3),
    "stepClaimedAt" TIMESTAMP(3),
    "scheduledAt" TIMESTAMP(3),
    "sentConfirmedAt" TIMESTAMP(3),
    "nextAttemptAt" TIMESTAMP(3),
    "attempts" INTEGER NOT NULL DEFAULT 0,
    "stepAttempts" INTEGER NOT NULL DEFAULT 0,
    "stepFirstFailureAt" TIMESTAMP(3),
    "lastError" TEXT,
    "lastErrorKind" "SenderErrorKind",
    "pressedByUserId" TEXT,
    "pressedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "DigestListSend_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "DigestListSendList" (
    "id" TEXT NOT NULL,
    "sendId" TEXT NOT NULL,
    "portal" TEXT NOT NULL,
    "runDate" DATE NOT NULL,
    "mcListId" TEXT NOT NULL,
    "name" TEXT NOT NULL,

    CONSTRAINT "DigestListSendList_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "DigestAllowedList_portal_mcListId_key" ON "DigestAllowedList"("portal", "mcListId");

-- CreateIndex
CREATE UNIQUE INDEX "DigestListSend_mcCampaignName_key" ON "DigestListSend"("mcCampaignName");

-- CreateIndex
CREATE UNIQUE INDEX "DigestListSend_mcCampaignId_key" ON "DigestListSend"("mcCampaignId");

-- CreateIndex
CREATE INDEX "DigestListSend_portal_runDate_idx" ON "DigestListSend"("portal", "runDate");

-- CreateIndex
CREATE INDEX "DigestListSend_state_nextAttemptAt_idx" ON "DigestListSend"("state", "nextAttemptAt");

-- CreateIndex
CREATE INDEX "DigestListSend_runId_idx" ON "DigestListSend"("runId");

-- CreateIndex
CREATE INDEX "DigestListSendList_sendId_idx" ON "DigestListSendList"("sendId");

-- CreateIndex
CREATE UNIQUE INDEX "DigestListSendList_portal_runDate_mcListId_key" ON "DigestListSendList"("portal", "runDate", "mcListId");

-- AddForeignKey
ALTER TABLE "DigestListSend" ADD CONSTRAINT "DigestListSend_runId_fkey" FOREIGN KEY ("runId") REFERENCES "DigestRun"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "DigestListSendList" ADD CONSTRAINT "DigestListSendList_sendId_fkey" FOREIGN KEY ("sendId") REFERENCES "DigestListSend"("id") ON DELETE CASCADE ON UPDATE CASCADE;
