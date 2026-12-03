-- CreateEnum
CREATE TYPE "SessionVia" AS ENUM ('password', 'sso');

-- AlterEnum
-- This migration adds more than one value to an enum.
-- With PostgreSQL versions 11 and earlier, this is not possible
-- in a single migration. This can be worked around by creating
-- multiple migrations, each migration adding only one value to
-- the enum.


ALTER TYPE "AuditAction" ADD VALUE 'SSO_LOGIN';
ALTER TYPE "AuditAction" ADD VALUE 'SSO_LOGIN_REFUSED';
ALTER TYPE "AuditAction" ADD VALUE 'SSO_LINKED';
ALTER TYPE "AuditAction" ADD VALUE 'SSO_UNLINKED';
ALTER TYPE "AuditAction" ADD VALUE 'SSO_STATUS_DEACTIVATED';

-- AlterTable
ALTER TABLE "User" ADD COLUMN     "cmsActive" BOOLEAN,
ADD COLUMN     "cmsCheckedAt" TIMESTAMP(3),
ADD COLUMN     "cmsEmail" TEXT,
ADD COLUMN     "cmsIss" TEXT,
ADD COLUMN     "cmsLinkedAt" TIMESTAMP(3),
ADD COLUMN     "cmsSub" TEXT;

-- AlterTable
ALTER TABLE "UserSession" ADD COLUMN     "via" "SessionVia" NOT NULL DEFAULT 'password';

-- CreateTable
CREATE TABLE "SsoLoginAttempt" (
    "id" TEXT NOT NULL,
    "browserHash" TEXT NOT NULL,
    "state" TEXT NOT NULL,
    "nonce" TEXT NOT NULL,
    "codeVerifier" TEXT NOT NULL,
    "purpose" TEXT NOT NULL,
    "subjectId" TEXT,
    "expiresAt" TIMESTAMP(3) NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "SsoLoginAttempt_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "SsoLoginAttempt_browserHash_key" ON "SsoLoginAttempt"("browserHash");

-- CreateIndex
CREATE UNIQUE INDEX "SsoLoginAttempt_state_key" ON "SsoLoginAttempt"("state");

-- CreateIndex
CREATE INDEX "SsoLoginAttempt_expiresAt_idx" ON "SsoLoginAttempt"("expiresAt");

-- CreateIndex
CREATE UNIQUE INDEX "User_cmsIss_cmsSub_key" ON "User"("cmsIss", "cmsSub");

