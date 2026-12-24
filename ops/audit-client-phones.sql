-- АУДИТ НОМЕРОВ КЛИЕНТОВ (24.12.2026, класс «+992 и восемь цифр»). ТОЛЬКО ЧТЕНИЕ.
--
-- Что ищет:
--   1. карточки, номер которых нельзя набрать по длине: у таджикского (992) не ровно девять цифр после
--      кода, у иностранного меньше 10 или больше 15 цифр вместе с кодом (то же правило, что
--      isPlausibleClientPhone в packages/shared/src/tajikPhone.ts; кодов операторов не проверяем);
--   2. то же для запасных номеров, номера WhatsApp и контакта собственника объекта;
--   3. карточки, где клиент в переписке ПОСЛЕ появления карточки написал номер, которого в карточке нет
--      (ни основного, ни запасного, ни WhatsApp) — кандидаты «клиент поправил номер, а карточка старая».
-- Номеров не печатает: только номер карточки (ПК-/ПР-), вид ошибки и счётчики.
--
-- Запуск (прод, только чтение):
--   ssh rh-vps "docker exec -i royalhome-crm-postgres-1 sh -c 'psql -q -t -U \$POSTGRES_USER -d \$POSTGRES_DB -P pager=off'" < ops/audit-client-phones.sql
SET default_transaction_read_only = on;
SET statement_timeout = '50s';

\echo '== 1. Основной номер карточки нельзя набрать по длине'
WITH c AS (
  SELECT x.*, regexp_replace(x.phone, '\D', '', 'g') AS g FROM "Client" x WHERE x."deletedAt" IS NULL
), n AS (
  SELECT c.*, CASE
      WHEN length(g) = 9 THEN '992' || g
      WHEN length(g) = 10 AND g LIKE '0%' THEN '992' || substr(g, 2)
      WHEN length(g) = 11 AND g LIKE '8%' THEN '7' || substr(g, 2)
      WHEN length(g) = 13 AND g LIKE '9920%' THEN '992' || substr(g, 5)
      WHEN length(g) > 2 AND g LIKE '00%' THEN substr(g, 3)
      ELSE g END AS f
  FROM c
)
SELECT CASE WHEN kind = 'SELLER' THEN 'ПР-' ELSE 'ПК-' END || lpad("shortId"::text, 6, '0') AS card,
       CASE WHEN f LIKE '992%' THEN 'tj:' || (length(f) - 3) || ' цифр после 992'
            WHEN length(f) < 10 THEN 'иностранный: мало цифр (' || length(f) || ')'
            ELSE 'иностранный: много цифр (' || length(f) || ')' END AS problem,
       source, to_char("createdAt", 'YYYY-MM-DD') AS created
FROM n
WHERE phone NOT LIKE '%•%' AND ((f LIKE '992%' AND length(f) <> 12) OR (f NOT LIKE '992%' AND (length(f) < 10 OR length(f) > 15)))
ORDER BY "createdAt" DESC;

\echo '== 2a. Запасные номера и номер WhatsApp'
WITH x AS (
  SELECT c.kind, c."shortId", 'extra' AS field, regexp_replace(e, '\D', '', 'g') AS g FROM "Client" c, unnest(c."extraPhones") e WHERE c."deletedAt" IS NULL
  UNION ALL
  SELECT c.kind, c."shortId", 'whatsapp', regexp_replace(c."whatsappPhone", '\D', '', 'g') FROM "Client" c WHERE c."deletedAt" IS NULL AND c."whatsappPhone" IS NOT NULL
)
SELECT CASE WHEN kind = 'SELLER' THEN 'ПР-' ELSE 'ПК-' END || lpad("shortId"::text, 6, '0') AS card, field, length(g) AS digits
FROM x
WHERE (g LIKE '992%' AND length(g) <> 12 AND NOT (length(g) = 13 AND g LIKE '9920%')) OR (g NOT LIKE '992%' AND length(g) NOT IN (9, 10) AND (length(g) < 10 OR length(g) > 15));

\echo '== 2b. Контакт собственника объекта'
SELECT 'ОБ-' || "shortId" AS property, length(regexp_replace("ownerContact", '\D', '', 'g')) AS digits
FROM "Property"
WHERE "deletedAt" IS NULL AND coalesce("ownerContact", '') <> '' AND "ownerContact" NOT LIKE '%•%'
  AND regexp_replace("ownerContact", '\D', '', 'g') LIKE '992%'
  AND length(regexp_replace("ownerContact", '\D', '', 'g')) <> 12
  AND NOT (length(regexp_replace("ownerContact", '\D', '', 'g')) = 13 AND regexp_replace("ownerContact", '\D', '', 'g') LIKE '9920%');

\echo '== 3. Клиент в переписке написал номер, которого нет в карточке (после появления карточки)'
WITH card AS (
  SELECT c.id, c.kind, c."shortId", c."createdAt",
         array_remove(ARRAY[right(regexp_replace(c.phone, '\D', '', 'g'), 9), right(regexp_replace(coalesce(c."whatsappPhone", ''), '\D', '', 'g'), 9)]
           || ARRAY(SELECT right(regexp_replace(e, '\D', '', 'g'), 9) FROM unnest(c."extraPhones") e), '') AS tails
  FROM "Client" c WHERE c."deletedAt" IS NULL
), said AS (
  SELECT card.id, card.kind, card."shortId", card.tails, m->>'content' AS content
  FROM card
  JOIN "BotConversation" b ON b."clientId" = card.id
  CROSS JOIN LATERAL jsonb_array_elements(CASE WHEN jsonb_typeof(b.messages) = 'array' THEN b.messages ELSE '[]'::jsonb END) m
  WHERE m->>'role' = 'user' AND (m->>'at') ~ '^\d{4}-' AND (m->>'at')::timestamptz >= card."createdAt"
), typed AS (
  -- Кандидат в номер: девять-тринадцать цифр с разделителями; рядом со словом о деньгах — цена, не номер.
  SELECT s.kind, s."shortId", s.tails, regexp_replace(r[1], '\D', '', 'g') AS digits
  FROM said s
  CROSS JOIN LATERAL regexp_matches(s.content, '(\+?\d[\d \-().]{7,16}\d)(?!\d)(?!\s*(?:сом|tjs|\$|долл|ҳазор|тыс))', 'gi') r
)
SELECT CASE WHEN kind = 'SELLER' THEN 'ПР-' ELSE 'ПК-' END || lpad("shortId"::text, 6, '0') AS card,
       count(*) AS other_numbers_typed
FROM typed
WHERE length(digits) BETWEEN 9 AND 13 AND (digits LIKE '992%' OR length(digits) IN (9, 10))
  AND NOT (right(digits, 9) = ANY(tails))
GROUP BY 1
ORDER BY 2 DESC;
