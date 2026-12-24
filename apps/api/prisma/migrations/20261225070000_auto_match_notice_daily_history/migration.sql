-- Автоподбор больше не топит историю клиента (поток Q, 25.12.2026, lib/autoMatchHistory.ts).
--
-- 1. Дедуп «этому клиенту этот объект уже предлагали» уходит из хронологии в свою таблицу
--    AutoMatchNotice (одна строка на пару клиент+объект, цена последнего уведомления).
-- 2. В хронологии вместо строки на каждый объект — одна строка на клиента в день по Душанбе
--    (Interaction.autoMatchDay + autoMatchItems), обновляется в течение дня.
-- 3. Старые построчные записи автоподбора НЕ удаляются и НЕ меняются. Миграция только
--    добавляет: строки AutoMatchNotice (последняя запись на пару, в том числе старые строки без
--    цены с префиксом «Автоподбор:») и по одной суточной строке на каждый прошлый день, в
--    который у клиента были старые записи. Читатели истории прячут старые записи без задачи
--    (lib/autoMatchHistory.ts::foldAutoMatchHistory), суточная строка показывает их свёрнуто.

ALTER TABLE "Interaction" ADD COLUMN "autoMatchDay" DATE;
ALTER TABLE "Interaction" ADD COLUMN "autoMatchItems" JSONB;
CREATE INDEX "Interaction_clientId_autoMatchDay_idx" ON "Interaction"("clientId", "autoMatchDay");

CREATE TABLE "AutoMatchNotice" (
    "id" TEXT NOT NULL,
    "clientId" TEXT NOT NULL,
    "propertyId" TEXT NOT NULL,
    "priceTjs" DECIMAL(65,30),
    "notifiedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "AutoMatchNotice_pkey" PRIMARY KEY ("id")
);
CREATE UNIQUE INDEX "AutoMatchNotice_clientId_propertyId_key" ON "AutoMatchNotice"("clientId", "propertyId");
CREATE INDEX "AutoMatchNotice_propertyId_idx" ON "AutoMatchNotice"("propertyId");
ALTER TABLE "AutoMatchNotice" ADD CONSTRAINT "AutoMatchNotice_clientId_fkey" FOREIGN KEY ("clientId") REFERENCES "Client"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "AutoMatchNotice" ADD CONSTRAINT "AutoMatchNotice_propertyId_fkey" FOREIGN KEY ("propertyId") REFERENCES "Property"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- Дедуп: последняя запись автоподбора на пару — то же условие, что читал старый код
-- (matchNotifiedPriceTjs IS NOT NULL ИЛИ префикс «Автоподбор:»), та же сортировка (новые первыми).
INSERT INTO "AutoMatchNotice" ("id", "clientId", "propertyId", "priceTjs", "notifiedAt")
SELECT DISTINCT ON (i."clientId", i."propertyId")
       gen_random_uuid()::text, i."clientId", i."propertyId", i."matchNotifiedPriceTjs", i."createdAt"
  FROM "Interaction" i
 WHERE i."type" = 'SYSTEM'
   AND i."propertyId" IS NOT NULL
   AND (i."matchNotifiedPriceTjs" IS NOT NULL OR i."notes" LIKE 'Автоподбор:%')
 ORDER BY i."clientId", i."propertyId", i."createdAt" DESC, i."id" DESC;

-- Суточные строки за прошлые дни. Текст — тот же, что строит autoMatchDigestNotes() в
-- lib/autoMatchHistory.ts (тест auto-match-history.test.ts сверяет их на одних данных).
WITH legacy AS (
  SELECT i."id", i."clientId", i."propertyId", i."createdAt", i."subjectAgentId",
         (i."createdAt" + interval '5 hours')::date AS "day",
         (i."notes" LIKE 'Автоподбор: снижена цена%') AS "isDrop",
         COALESCE(p."shortId", NULLIF(substring(i."notes" from 'объект[а-я]* №([0-9]+)'), '')::int) AS "shortId"
    FROM "Interaction" i
    LEFT JOIN "Property" p ON p."id" = i."propertyId"
   WHERE i."type" = 'SYSTEM'
     AND (i."matchNotifiedPriceTjs" IS NOT NULL OR i."notes" LIKE 'Автоподбор:%')
),
items AS (
  SELECT "clientId", "day", "propertyId", "shortId",
         bool_or("isDrop") AS "drop", MIN("createdAt") AS "firstAt"
    FROM legacy
   WHERE "shortId" IS NOT NULL
   GROUP BY "clientId", "day", "propertyId", "shortId"
),
days AS (
  SELECT l."clientId", l."day", MIN(l."createdAt") AS "createdAt",
         (ARRAY_AGG(l."subjectAgentId" ORDER BY l."createdAt" DESC, l."id" DESC))[1] AS "subjectAgentId"
    FROM legacy l
   GROUP BY l."clientId", l."day"
),
lists AS (
  SELECT it."clientId", it."day",
         jsonb_agg(jsonb_build_object('id', it."propertyId", 'shortId', it."shortId", 'drop', it."drop")
                   ORDER BY it."firstAt", it."shortId") AS "items",
         COUNT(*) FILTER (WHERE NOT it."drop") AS "nFresh",
         COUNT(*) FILTER (WHERE it."drop") AS "nDrop",
         (ARRAY_AGG('№' || it."shortId" ORDER BY it."firstAt", it."shortId") FILTER (WHERE NOT it."drop")) AS "fresh",
         (ARRAY_AGG('№' || it."shortId" ORDER BY it."firstAt", it."shortId") FILTER (WHERE it."drop")) AS "drops"
    FROM items it
   GROUP BY it."clientId", it."day"
),
texts AS (
  SELECT ls.*,
    CASE WHEN ls."nFresh" > 0 THEN
      'за день ' ||
      CASE WHEN ls."nFresh" % 10 = 1 AND ls."nFresh" % 100 <> 11 THEN 'подошёл ' ELSE 'подошло ' END ||
      ls."nFresh" || ' ' ||
      CASE WHEN ls."nFresh" % 10 = 1 AND ls."nFresh" % 100 <> 11 THEN 'объект'
           WHEN ls."nFresh" % 10 BETWEEN 2 AND 4 AND (ls."nFresh" % 100 < 10 OR ls."nFresh" % 100 >= 20) THEN 'объекта'
           ELSE 'объектов' END ||
      ': ' || array_to_string(ls."fresh"[1:3], ', ') ||
      CASE WHEN ls."nFresh" > 3 THEN ' и ещё ' || (ls."nFresh" - 3) ELSE '' END
    END AS "freshPart",
    CASE WHEN ls."nDrop" > 0 THEN
      CASE WHEN ls."nFresh" > 0 THEN '' ELSE 'за день ' END ||
      CASE WHEN ls."nDrop" % 10 = 1 AND ls."nDrop" % 100 <> 11 THEN 'подешевел ' ELSE 'подешевели ' END ||
      ls."nDrop" || ' ' ||
      CASE WHEN ls."nDrop" % 10 = 1 AND ls."nDrop" % 100 <> 11 THEN 'объект'
           WHEN ls."nDrop" % 10 BETWEEN 2 AND 4 AND (ls."nDrop" % 100 < 10 OR ls."nDrop" % 100 >= 20) THEN 'объекта'
           ELSE 'объектов' END ||
      ': ' || array_to_string(ls."drops"[1:3], ', ') ||
      CASE WHEN ls."nDrop" > 3 THEN ' и ещё ' || (ls."nDrop" - 3) ELSE '' END
    END AS "dropPart"
    FROM lists ls
)
INSERT INTO "Interaction" ("id", "clientId", "actorKind", "agentId", "subjectAgentId", "type", "notes", "createdAt",
                           "autoMatchDay", "autoMatchItems")
SELECT gen_random_uuid()::text, d."clientId", 'AI', NULL, d."subjectAgentId", 'SYSTEM',
       'Автоподбор: ' || concat_ws('; ', t."freshPart", t."dropPart"),
       d."createdAt", d."day", t."items"
  FROM days d
  JOIN texts t ON t."clientId" = d."clientId" AND t."day" = d."day";
