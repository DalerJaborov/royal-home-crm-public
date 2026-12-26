-- 26.12.2026. Поиск карточки по номеру (входящий звонок, сообщение, проверка «номер занят») перебирал всю
-- таблицу клиентов: номер сверяется по последним девяти цифрам, а индекса по ним не было.
--
-- Функция отдаёт девятизначные окончания всех номеров карточки (главный, WhatsApp, запасные) — по тому же
-- правилу, что phoneTail в lib/clientPhones.ts: только цифры, последние девять, короче девяти не номер.
-- Индекс построен по этому выражению: новой колонки нет, заполнять нечего, прежний код рядом работает как раньше,
-- существующие дубли номеров индексу не мешают (он не уникальный).
--
-- Обычный CREATE INDEX, а не CONCURRENTLY: миграция идёт в транзакции. Чтение он не останавливает, запись в
-- "Client" ждёт только на время построения (замер: 50 тысяч карточек — около трёх секунд на загруженном компьютере).
CREATE OR REPLACE FUNCTION "client_phone_tails"(phone text, whatsapp text, extra text[])
  RETURNS text[]
  LANGUAGE sql
  IMMUTABLE
  PARALLEL SAFE
AS $$
  SELECT coalesce(array_agg(right(d.digits, 9)), ARRAY[]::text[])
  FROM (
    SELECT regexp_replace(p, '[^0-9]', '', 'g') AS digits
    FROM unnest(ARRAY[phone, whatsapp] || coalesce(extra, ARRAY[]::text[])) AS p
  ) AS d
  WHERE length(d.digits) >= 9
$$;

CREATE INDEX IF NOT EXISTS "Client_phone_tails_idx"
  ON "Client" USING GIN ("client_phone_tails"("phone", "whatsappPhone", "extraPhones"));
