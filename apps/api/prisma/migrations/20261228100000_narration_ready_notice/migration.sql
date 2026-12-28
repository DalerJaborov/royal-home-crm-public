ALTER TABLE "PropertyNarrationVersion" ADD COLUMN "readyNoticeAt" TIMESTAMP(3);
-- Старое не трогаем: сообщение «озвучка готова» касается только версий, одобренных за последние сутки.
UPDATE "PropertyNarrationVersion" SET "readyNoticeAt" = CURRENT_TIMESTAMP
WHERE "approvedAt" IS NOT NULL AND "approvedAt" < CURRENT_TIMESTAMP - INTERVAL '1 day';
