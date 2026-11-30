-- Шабнам управляет сотрудниками и настройками: общий рубильник (вкл по умолчанию) и исходная фраза карточки.
ALTER TABLE "Settings" ADD COLUMN "directorShabnamAdminEnabled" BOOLEAN NOT NULL DEFAULT true;
ALTER TABLE "AssistantAction" ADD COLUMN "sourceText" TEXT;
