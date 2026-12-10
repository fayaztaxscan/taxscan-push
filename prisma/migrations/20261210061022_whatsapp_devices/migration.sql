-- CreateEnum
CREATE TYPE "WhatsAppAdStatus" AS ENUM ('DRAFT', 'SCHEDULED', 'PAUSED', 'ENDED');

-- AlterEnum
-- This migration adds more than one value to an enum.
-- With PostgreSQL versions 11 and earlier, this is not possible
-- in a single migration. This can be worked around by creating
-- multiple migrations, each migration adding only one value to
-- the enum.


ALTER TYPE "AuditAction" ADD VALUE 'WHATSAPP_DEVICE_CREATED';
ALTER TYPE "AuditAction" ADD VALUE 'WHATSAPP_DEVICE_UPDATED';
ALTER TYPE "AuditAction" ADD VALUE 'WHATSAPP_DEVICE_MEMBERS_SET';
ALTER TYPE "AuditAction" ADD VALUE 'WHATSAPP_SENIOR_SET';
ALTER TYPE "AuditAction" ADD VALUE 'WHATSAPP_AD_CREATED';
ALTER TYPE "AuditAction" ADD VALUE 'WHATSAPP_AD_UPDATED';
ALTER TYPE "AuditAction" ADD VALUE 'WHATSAPP_AD_STATUS_CHANGED';
ALTER TYPE "AuditAction" ADD VALUE 'WHATSAPP_PLAN_SET';
ALTER TYPE "AuditAction" ADD VALUE 'WHATSAPP_REPOST_REQUESTED';
ALTER TYPE "AuditAction" ADD VALUE 'WHATSAPP_REPOST_CANCELLED';

-- CreateTable
CREATE TABLE "WhatsAppDevice" (
    "id" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "slug" TEXT NOT NULL,
    "active" BOOLEAN NOT NULL DEFAULT true,
    "articlesPerAd" INTEGER NOT NULL DEFAULT 1,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "WhatsAppDevice_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "WhatsAppDeviceMember" (
    "id" TEXT NOT NULL,
    "deviceId" TEXT NOT NULL,
    "userId" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "WhatsAppDeviceMember_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "WhatsAppSenior" (
    "userId" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "WhatsAppSenior_pkey" PRIMARY KEY ("userId")
);

-- CreateTable
CREATE TABLE "WhatsAppDevicePost" (
    "id" TEXT NOT NULL,
    "deviceId" TEXT NOT NULL,
    "articleKey" TEXT NOT NULL,
    "campaignId" TEXT NOT NULL,
    "status" "WhatsAppPostStatus" NOT NULL,
    "actedByUserId" TEXT,
    "actedAt" TIMESTAMP(3) NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "WhatsAppDevicePost_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "WhatsAppAd" (
    "id" TEXT NOT NULL,
    "title" TEXT NOT NULL,
    "advertiser" TEXT NOT NULL,
    "text" TEXT NOT NULL,
    "url" TEXT,
    "imageId" TEXT,
    "startsAt" TIMESTAMP(3) NOT NULL,
    "endsAt" TIMESTAMP(3) NOT NULL,
    "dailyCap" INTEGER,
    "windows" JSONB,
    "status" "WhatsAppAdStatus" NOT NULL DEFAULT 'DRAFT',
    "allDevices" BOOLEAN NOT NULL DEFAULT false,
    "createdByUserId" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "WhatsAppAd_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "WhatsAppAdDevice" (
    "adId" TEXT NOT NULL,
    "deviceId" TEXT NOT NULL,

    CONSTRAINT "WhatsAppAdDevice_pkey" PRIMARY KEY ("adId","deviceId")
);

-- CreateTable
CREATE TABLE "WhatsAppAdPost" (
    "id" TEXT NOT NULL,
    "adId" TEXT NOT NULL,
    "deviceId" TEXT NOT NULL,
    "actedByUserId" TEXT,
    "postedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "WhatsAppAdPost_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "WhatsAppDevicePlan" (
    "id" TEXT NOT NULL,
    "deviceId" TEXT NOT NULL,
    "day" TEXT NOT NULL,
    "note" TEXT NOT NULL,
    "updatedByUserId" TEXT,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "WhatsAppDevicePlan_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "WhatsAppRepostRequest" (
    "id" TEXT NOT NULL,
    "articleKey" TEXT NOT NULL,
    "headline" TEXT NOT NULL,
    "url" TEXT NOT NULL,
    "note" TEXT,
    "postFrom" TIMESTAMP(3) NOT NULL,
    "requestedByUserId" TEXT,
    "cancelledAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "WhatsAppRepostRequest_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "WhatsAppRepostTarget" (
    "id" TEXT NOT NULL,
    "requestId" TEXT NOT NULL,
    "deviceId" TEXT NOT NULL,
    "status" "WhatsAppPostStatus",
    "actedByUserId" TEXT,
    "actedAt" TIMESTAMP(3),

    CONSTRAINT "WhatsAppRepostTarget_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "WhatsAppDevice_slug_key" ON "WhatsAppDevice"("slug");

-- CreateIndex
CREATE INDEX "WhatsAppDeviceMember_userId_idx" ON "WhatsAppDeviceMember"("userId");

-- CreateIndex
CREATE UNIQUE INDEX "WhatsAppDeviceMember_deviceId_userId_key" ON "WhatsAppDeviceMember"("deviceId", "userId");

-- CreateIndex
CREATE INDEX "WhatsAppDevicePost_deviceId_actedAt_idx" ON "WhatsAppDevicePost"("deviceId", "actedAt");

-- CreateIndex
CREATE UNIQUE INDEX "WhatsAppDevicePost_deviceId_articleKey_key" ON "WhatsAppDevicePost"("deviceId", "articleKey");

-- CreateIndex
CREATE INDEX "WhatsAppAdPost_deviceId_postedAt_idx" ON "WhatsAppAdPost"("deviceId", "postedAt");

-- CreateIndex
CREATE INDEX "WhatsAppAdPost_adId_postedAt_idx" ON "WhatsAppAdPost"("adId", "postedAt");

-- CreateIndex
CREATE UNIQUE INDEX "WhatsAppDevicePlan_deviceId_day_key" ON "WhatsAppDevicePlan"("deviceId", "day");

-- CreateIndex
CREATE INDEX "WhatsAppRepostRequest_postFrom_idx" ON "WhatsAppRepostRequest"("postFrom");

-- CreateIndex
CREATE INDEX "WhatsAppRepostTarget_deviceId_idx" ON "WhatsAppRepostTarget"("deviceId");

-- CreateIndex
CREATE UNIQUE INDEX "WhatsAppRepostTarget_requestId_deviceId_key" ON "WhatsAppRepostTarget"("requestId", "deviceId");

-- AddForeignKey
ALTER TABLE "WhatsAppDeviceMember" ADD CONSTRAINT "WhatsAppDeviceMember_deviceId_fkey" FOREIGN KEY ("deviceId") REFERENCES "WhatsAppDevice"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "WhatsAppDeviceMember" ADD CONSTRAINT "WhatsAppDeviceMember_userId_fkey" FOREIGN KEY ("userId") REFERENCES "User"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "WhatsAppSenior" ADD CONSTRAINT "WhatsAppSenior_userId_fkey" FOREIGN KEY ("userId") REFERENCES "User"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "WhatsAppDevicePost" ADD CONSTRAINT "WhatsAppDevicePost_deviceId_fkey" FOREIGN KEY ("deviceId") REFERENCES "WhatsAppDevice"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "WhatsAppDevicePost" ADD CONSTRAINT "WhatsAppDevicePost_actedByUserId_fkey" FOREIGN KEY ("actedByUserId") REFERENCES "User"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "WhatsAppAdDevice" ADD CONSTRAINT "WhatsAppAdDevice_adId_fkey" FOREIGN KEY ("adId") REFERENCES "WhatsAppAd"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "WhatsAppAdDevice" ADD CONSTRAINT "WhatsAppAdDevice_deviceId_fkey" FOREIGN KEY ("deviceId") REFERENCES "WhatsAppDevice"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "WhatsAppAdPost" ADD CONSTRAINT "WhatsAppAdPost_adId_fkey" FOREIGN KEY ("adId") REFERENCES "WhatsAppAd"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "WhatsAppAdPost" ADD CONSTRAINT "WhatsAppAdPost_deviceId_fkey" FOREIGN KEY ("deviceId") REFERENCES "WhatsAppDevice"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "WhatsAppAdPost" ADD CONSTRAINT "WhatsAppAdPost_actedByUserId_fkey" FOREIGN KEY ("actedByUserId") REFERENCES "User"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "WhatsAppDevicePlan" ADD CONSTRAINT "WhatsAppDevicePlan_deviceId_fkey" FOREIGN KEY ("deviceId") REFERENCES "WhatsAppDevice"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "WhatsAppRepostRequest" ADD CONSTRAINT "WhatsAppRepostRequest_requestedByUserId_fkey" FOREIGN KEY ("requestedByUserId") REFERENCES "User"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "WhatsAppRepostTarget" ADD CONSTRAINT "WhatsAppRepostTarget_requestId_fkey" FOREIGN KEY ("requestId") REFERENCES "WhatsAppRepostRequest"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "WhatsAppRepostTarget" ADD CONSTRAINT "WhatsAppRepostTarget_deviceId_fkey" FOREIGN KEY ("deviceId") REFERENCES "WhatsAppDevice"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "WhatsAppRepostTarget" ADD CONSTRAINT "WhatsAppRepostTarget_actedByUserId_fkey" FOREIGN KEY ("actedByUserId") REFERENCES "User"("id") ON DELETE SET NULL ON UPDATE CASCADE;
