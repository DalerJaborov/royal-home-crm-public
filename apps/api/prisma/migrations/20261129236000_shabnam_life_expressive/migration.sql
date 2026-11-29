-- «Жизнь Шабнам», выразительность (29.11.2026): гифки, реакции, мемы, наборы стикеров, ключ GIPHY. Только колонки
-- с константным DEFAULT или NULL: мгновенно, данные не трогаются.
ALTER TABLE "Settings" ADD COLUMN "shabnamLifeGifsEnabled" BOOLEAN NOT NULL DEFAULT true;
ALTER TABLE "Settings" ADD COLUMN "shabnamLifeReactionsEnabled" BOOLEAN NOT NULL DEFAULT true;
ALTER TABLE "Settings" ADD COLUMN "shabnamLifeMemesEnabled" BOOLEAN NOT NULL DEFAULT true;
ALTER TABLE "Settings" ADD COLUMN "giphyApiKey" TEXT;
ALTER TABLE "Settings" ADD COLUMN "shabnamStickerSets" TEXT[] DEFAULT ARRAY[]::TEXT[];
