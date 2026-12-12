-- Таджикская версия файла кампании лид-магнита: две nullable-колонки, ничего не меняют у существующих строк.
ALTER TABLE "LeadMagnetCampaign" ADD COLUMN "filePathTg" TEXT;
ALTER TABLE "LeadMagnetCampaign" ADD COLUMN "fileNameTg" TEXT;
