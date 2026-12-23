-- AlterEnum
ALTER TYPE "AuditAction" ADD VALUE 'CAMPAIGN_CANCELLED';

-- AlterEnum
ALTER TYPE "CampaignStatus" ADD VALUE 'CANCELLED';

-- AlterTable
ALTER TABLE "Campaign" ADD COLUMN     "notSentReason" TEXT;
