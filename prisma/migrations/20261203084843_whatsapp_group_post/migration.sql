-- CreateTable
CREATE TABLE "WhatsAppGroupPost" (
    "id" TEXT NOT NULL,
    "articleKey" TEXT NOT NULL,
    "campaignId" TEXT NOT NULL,
    "status" "WhatsAppPostStatus" NOT NULL,
    "actedByUserId" TEXT,
    "actedAt" TIMESTAMP(3) NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "WhatsAppGroupPost_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "WhatsAppGroupPost_articleKey_key" ON "WhatsAppGroupPost"("articleKey");

-- AddForeignKey
ALTER TABLE "WhatsAppGroupPost" ADD CONSTRAINT "WhatsAppGroupPost_actedByUserId_fkey" FOREIGN KEY ("actedByUserId") REFERENCES "User"("id") ON DELETE SET NULL ON UPDATE CASCADE;
