-- Просмотренные видеоуроки сотрудника (вкладка «Уроки»). Только новая таблица.
CREATE TABLE "LessonProgress" (
    "id" TEXT NOT NULL,
    "agentId" TEXT NOT NULL,
    "number" INTEGER NOT NULL,
    "lang" TEXT NOT NULL,
    "watchedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "LessonProgress_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX "LessonProgress_agentId_number_lang_key" ON "LessonProgress"("agentId", "number", "lang");

ALTER TABLE "LessonProgress" ADD CONSTRAINT "LessonProgress_agentId_fkey" FOREIGN KEY ("agentId") REFERENCES "Agent"("id") ON DELETE CASCADE ON UPDATE CASCADE;
