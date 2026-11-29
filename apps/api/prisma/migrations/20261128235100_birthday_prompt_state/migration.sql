-- Вопрос про день рождения (28.11.2026): состояние у сотрудника и рубильник (по умолчанию ВКЛ).
ALTER TABLE "Agent" ADD COLUMN "birthdayOnboardedAt" TIMESTAMP(3);
ALTER TABLE "Agent" ADD COLUMN "birthdayPromptDeclined" BOOLEAN NOT NULL DEFAULT false;
ALTER TABLE "Agent" ADD COLUMN "birthdayPromptAsks" INTEGER NOT NULL DEFAULT 0;
ALTER TABLE "Agent" ADD COLUMN "birthdayPromptNextAt" TIMESTAMP(3);
ALTER TABLE "Settings" ADD COLUMN "birthdayPromptEnabled" BOOLEAN NOT NULL DEFAULT true;
