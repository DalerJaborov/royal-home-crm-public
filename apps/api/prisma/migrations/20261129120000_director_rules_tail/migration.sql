-- Хвосты ревью #525 (29.11.2026, docs/journal/2026-11-29-director-rules-tail.md). Только добавляет: две колонки
-- с умолчанием и один индекс. Существующие данные не меняются.

-- п.6: рубильник «Поправка директора перестала действовать: сообщить» (ВКЛ) и отпечаток уже сказанной поломки поправки.
ALTER TABLE "Settings" ADD COLUMN "botDirectorRuleBrokenAlertEnabled" BOOLEAN NOT NULL DEFAULT true;
ALTER TABLE "BotDirectorRule" ADD COLUMN "brokenSignalKey" TEXT;

-- п.7: поиск переписки по словам со скриншота (lib/botConversationExplain.ts::MESSAGE_CONTENT_SEARCH_EXPR) — триграммы
-- по словам сообщений, ILIKE '%…%' идёт по индексу. Выражение в запросе обязано совпадать с этим буква в букву.
-- Prisma выражений в индексах не описывает (как и частичных): индекс живёт только здесь, его наличие и то, что запрос
-- им пользуется, сторожит tests/bot-director-rules-tail.test.ts.
--
-- Обычный CREATE INDEX, не CONCURRENTLY: миграция Prisma идёт одной транзакцией, CONCURRENTLY в ней нельзя.
-- Замер прода 29.11.2026 (только чтение): "BotConversation" — 3276 строк, 14 МБ вместе с индексами, слова сообщений
-- всех переписок — около 2 МБ, в переписке не больше 40 сообщений. Построение — доли секунды; всё это время запись в
-- таблицу ждёт (замок SHARE), чтение идёт. Если к выкату строк станет за сто тысяч — построить заранее руками
-- CREATE INDEX CONCURRENTLY с тем же именем (IF NOT EXISTS ниже тогда ничего не делает).
CREATE EXTENSION IF NOT EXISTS pg_trgm;
CREATE INDEX IF NOT EXISTS "BotConversation_message_content_trgm_idx_mut" ON "BotConversation"
  USING GIN ((jsonb_path_query_array("messages", '$[*].content')::text) gin_trgm_ops);
