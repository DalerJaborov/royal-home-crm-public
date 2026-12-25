-- Автопродвижение роликов: потолок трат, честная остановка, итог последнего прохода (25.12.2026).
-- Свои настройки денег лежат отдельной строкой, а не новыми колонками Settings; существующие значения не меняются.
CREATE TABLE "ReelAutoBoostControl" (
    "id" TEXT NOT NULL DEFAULT 'singleton',
    "dailyCapUsd" DECIMAL(10,2) NOT NULL DEFAULT 10,
    "monthlyCapUsd" DECIMAL(10,2) NOT NULL DEFAULT 100,
    "maxNewPerRun" INTEGER NOT NULL DEFAULT 2,
    "maxCostPerConversationUsd" DECIMAL(10,2) NOT NULL DEFAULT 4,
    "lastRunAt" TIMESTAMP(3),
    "lastRunNote" VARCHAR(500),
    "spentTodayUsd" DECIMAL(12,2),
    "spentMonthUsd" DECIMAL(12,2),
    "spendReadAt" TIMESTAMP(3),
    "adSetDailyBudgetUsd" DECIMAL(12,2),
    "spendByGroup" JSONB,
    "spendUnreadSince" TIMESTAMP(3),
    "accountTimezone" VARCHAR(64),
    "foreignAds" INTEGER NOT NULL DEFAULT 0,
    "updatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "ReelAutoBoostControl_pkey" PRIMARY KEY ("id")
);
INSERT INTO "ReelAutoBoostControl" ("id") VALUES ('singleton') ON CONFLICT DO NOTHING;

-- Без внешнего ключа на объект: запись нужна именно после удаления объекта навсегда.
CREATE TABLE "ReelAutoBoostReleasedAd" (
    "metaAdId" TEXT NOT NULL,
    "metaAdSetId" TEXT,
    "releasedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "confirmedAt" TIMESTAMP(3),

    CONSTRAINT "ReelAutoBoostReleasedAd_pkey" PRIMARY KEY ("metaAdId")
);
CREATE INDEX "ReelAutoBoostReleasedAd_confirmedAt_idx" ON "ReelAutoBoostReleasedAd"("confirmedAt");

ALTER TABLE "ReelAutoBoostAd" ADD COLUMN "metaAdSetId" TEXT;
ALTER TABLE "ReelAutoBoostAd" ADD COLUMN "activationPending" BOOLEAN NOT NULL DEFAULT false;
ALTER TABLE "ReelAutoBoostAd" ADD COLUMN "stopRequestedAt" TIMESTAMP(3);
ALTER TABLE "ReelAutoBoostAd" ADD COLUMN "pausedByCap" BOOLEAN NOT NULL DEFAULT false;

-- Объявления, созданные до этой правки, живут в группе, указанной сейчас в Настройках.
UPDATE "ReelAutoBoostAd" SET "metaAdSetId" = (SELECT "reelsAutoBoostAdSetId" FROM "Settings" WHERE "id" = 'singleton')
 WHERE "metaAdId" IS NOT NULL;
