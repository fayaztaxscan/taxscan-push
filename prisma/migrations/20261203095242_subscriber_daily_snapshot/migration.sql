-- CreateTable
CREATE TABLE "SubscriberDailySnapshot" (
    "id" TEXT NOT NULL,
    "portal" TEXT NOT NULL,
    "day" DATE NOT NULL,
    "active" INTEGER,
    "gainedRecapture" INTEGER NOT NULL DEFAULT 0,
    "gainedSoftPrompt" INTEGER NOT NULL DEFAULT 0,
    "gainedRotation" INTEGER NOT NULL DEFAULT 0,
    "gainedOther" INTEGER NOT NULL DEFAULT 0,
    "lost" INTEGER NOT NULL DEFAULT 0,
    "unsubscribed" INTEGER NOT NULL DEFAULT 0,
    "takenAt" TIMESTAMP(3) NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "SubscriberDailySnapshot_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "SubscriberDailySnapshot_portal_day_key" ON "SubscriberDailySnapshot"("portal", "day");
