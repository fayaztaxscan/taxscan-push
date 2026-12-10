-- CreateTable
CREATE TABLE "WhatsAppAdLink" (
    "campaignId" TEXT NOT NULL,
    "listKey" TEXT NOT NULL,
    "code" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "WhatsAppAdLink_pkey" PRIMARY KEY ("campaignId","listKey")
);

-- CreateTable
CREATE TABLE "WhatsAppAdClick" (
    "campaignId" TEXT NOT NULL,
    "listKey" TEXT NOT NULL,
    "day" DATE NOT NULL,
    "clicks" INTEGER NOT NULL DEFAULT 0,

    CONSTRAINT "WhatsAppAdClick_pkey" PRIMARY KEY ("campaignId","listKey","day")
);

-- CreateIndex
CREATE UNIQUE INDEX "WhatsAppAdLink_code_key" ON "WhatsAppAdLink"("code");

-- CreateIndex
CREATE INDEX "WhatsAppAdClick_campaignId_day_idx" ON "WhatsAppAdClick"("campaignId", "day");

-- AddForeignKey
ALTER TABLE "WhatsAppAdLink" ADD CONSTRAINT "WhatsAppAdLink_campaignId_fkey" FOREIGN KEY ("campaignId") REFERENCES "Campaign"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "WhatsAppAdClick" ADD CONSTRAINT "WhatsAppAdClick_campaignId_fkey" FOREIGN KEY ("campaignId") REFERENCES "Campaign"("id") ON DELETE CASCADE ON UPDATE CASCADE;
