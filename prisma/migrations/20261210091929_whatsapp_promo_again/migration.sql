-- AlterTable
ALTER TABLE "WhatsAppRepostRequest" ADD COLUMN     "campaignId" TEXT;

-- CreateTable
CREATE TABLE "WhatsAppPremiumTarget" (
    "id" TEXT NOT NULL,
    "requestId" TEXT NOT NULL,
    "status" "WhatsAppPostStatus",
    "actedByUserId" TEXT,
    "actedAt" TIMESTAMP(3),

    CONSTRAINT "WhatsAppPremiumTarget_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "WhatsAppPremiumTarget_requestId_key" ON "WhatsAppPremiumTarget"("requestId");

-- CreateIndex
CREATE INDEX "WhatsAppRepostRequest_campaignId_idx" ON "WhatsAppRepostRequest"("campaignId");

-- AddForeignKey
ALTER TABLE "WhatsAppRepostRequest" ADD CONSTRAINT "WhatsAppRepostRequest_campaignId_fkey" FOREIGN KEY ("campaignId") REFERENCES "Campaign"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "WhatsAppPremiumTarget" ADD CONSTRAINT "WhatsAppPremiumTarget_requestId_fkey" FOREIGN KEY ("requestId") REFERENCES "WhatsAppRepostRequest"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "WhatsAppPremiumTarget" ADD CONSTRAINT "WhatsAppPremiumTarget_actedByUserId_fkey" FOREIGN KEY ("actedByUserId") REFERENCES "User"("id") ON DELETE SET NULL ON UPDATE CASCADE;
