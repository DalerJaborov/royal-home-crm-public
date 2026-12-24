-- Счётчик СМС, не ушедших из-за запаса остатка для кодов входа (по дням и видам СМС).
CREATE TABLE "SmsReserveRefusal" (
    "day" TEXT NOT NULL,
    "purpose" TEXT NOT NULL,
    "count" INTEGER NOT NULL DEFAULT 0,

    CONSTRAINT "SmsReserveRefusal_pkey" PRIMARY KEY ("day","purpose")
);
