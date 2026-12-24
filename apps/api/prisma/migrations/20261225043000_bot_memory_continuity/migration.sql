-- Память бота после смены агента, заявки, Корзины и привязки карточки (поток V, 24.12.2026). Только добавляет:
-- новая таблица, новые триггеры записи, новый рубильник. Триггеры ревизий (customer_native_revisions,
-- customer_client_binding_revisions, customer_profile_binding_revisions) и сверки перед отправкой не меняются.
--
-- Ревизия привязки (bindingRevision) растёт при смене агента, заявке, Корзине, привязке, замене или слиянии карточки
-- и досье. Читатели памяти берут только реплики ЭТОГО чата с ЭТИМ собеседником (endpointScopeId, peer, тема), поэтому
-- смена карточки или досье чужих слов не подмешивает и памяти не рвёт. Разрыв (прошлые реплики с ревизией ниже
-- последнего разрыва боту не показываются, apps/api/src/lib/customerMemoryContinuity.ts) пишется только когда
-- сменился сам собеседник/канал/аккаунт/тема или карточку удалили насовсем. Права на действия, согласия и отправку
-- по-прежнему требуют точного равенства ревизий.

-- 1. Рубильник (ВКЛ по умолчанию). Выключен — память как до 24.12: только при той же ревизии привязки.
ALTER TABLE "Settings" ADD COLUMN "botMemoryAcrossCardChangesEnabled" BOOLEAN NOT NULL DEFAULT true;

-- 2. Разрывы памяти: только вставка (UPDATE запрещён), удаляются вместе с обращением.
CREATE TABLE "CustomerMemoryBreak" (
  "id" TEXT NOT NULL DEFAULT gen_random_uuid()::text,
  "inquiryId" TEXT NOT NULL,
  "bindingRevision" BIGINT NOT NULL,
  "reason" TEXT NOT NULL,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "CustomerMemoryBreak_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "CustomerMemoryBreak_reason_check" CHECK ("reason" IN ('baseline','native_rebound','client_deleted')),
  CONSTRAINT "CustomerMemoryBreak_revision_check" CHECK ("bindingRevision" >= 0)
);
CREATE INDEX "CustomerMemoryBreak_inquiryId_bindingRevision_idx" ON "CustomerMemoryBreak"("inquiryId", "bindingRevision");
ALTER TABLE "CustomerMemoryBreak" ADD CONSTRAINT "CustomerMemoryBreak_inquiryId_fkey"
  FOREIGN KEY ("inquiryId") REFERENCES "CustomerInquiry"("id") ON DELETE CASCADE ON UPDATE CASCADE;

CREATE FUNCTION customer_memory_break_append_only() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN RAISE EXCEPTION 'customer memory break is append-only'; END $$;
CREATE TRIGGER customer_memory_break_append_only BEFORE UPDATE ON "CustomerMemoryBreak"
  FOR EACH ROW EXECUTE FUNCTION customer_memory_break_append_only();

-- 3. Сменился сам собеседник, канал, аккаунт или тема чата — разрыв сразу.
--    Имя триггера сортируется ПОСЛЕ customer_native_revisions: запись читает уже поднятую ревизию.
CREATE FUNCTION customer_native_memory_breaks() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE oldrow jsonb := to_jsonb(OLD); newrow jsonb := to_jsonb(NEW); anchor text;
BEGIN
  anchor := CASE TG_TABLE_NAME WHEN 'BotConversation' THEN 'conversationId' WHEN 'TelegramConversation' THEN 'telegramConversationId' ELSE 'telegramDirectConversationId' END;
  IF ROW(newrow->'endpointScopeId',newrow->'channel',newrow->'subscriberId',newrow->'accountId',newrow->'chatId',newrow->'topicId')
     IS DISTINCT FROM ROW(oldrow->'endpointScopeId',oldrow->'channel',oldrow->'subscriberId',oldrow->'accountId',oldrow->'chatId',oldrow->'topicId') THEN
    EXECUTE format('INSERT INTO "CustomerMemoryBreak" ("inquiryId","bindingRevision","reason") SELECT i."id",i."bindingRevision",''native_rebound'' FROM "CustomerInquiry" i WHERE i.%I=$1', anchor)
      USING OLD."id";
  END IF;
  RETURN NEW;
END $$;
-- Только при записи полей собеседника (а не каждого добавления реплики в messages): дешево на горячей таблице.
CREATE TRIGGER customer_native_revisions_memory_break AFTER UPDATE OF "endpointScopeId","channel","subscriberId","accountId"
  ON "BotConversation" FOR EACH ROW EXECUTE FUNCTION customer_native_memory_breaks();
CREATE TRIGGER customer_native_revisions_memory_break AFTER UPDATE OF "endpointScopeId","chatId"
  ON "TelegramConversation" FOR EACH ROW EXECUTE FUNCTION customer_native_memory_breaks();
CREATE TRIGGER customer_native_revisions_memory_break AFTER UPDATE OF "endpointScopeId","chatId","topicId"
  ON "TelegramDirectConversation" FOR EACH ROW EXECUTE FUNCTION customer_native_memory_breaks();

-- 4. Карточку удалили насовсем: ссылка чата обнулена, а к концу транзакции самой карточки нет. Проверка ОТЛОЖЕНА до
--    фиксации: штатное удаление (routes/clients/card.ts) сначала обнуляет ссылку, потом стирает карточку в той же
--    транзакции; внешний ключ ON DELETE SET NULL — тот же случай. Корзина (карточка жива, deletedAt) и отвязка
--    старым путём (messengers/conversation.ts, telegram/bot.ts) — НЕ разрыв: тот же собеседник, тот же чат.
CREATE FUNCTION customer_client_memory_breaks() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE anchor text;
BEGIN
  IF NOT EXISTS (SELECT 1 FROM "Client" c WHERE c."id" = OLD."clientId") THEN
    anchor := CASE TG_TABLE_NAME WHEN 'BotConversation' THEN 'conversationId' WHEN 'TelegramConversation' THEN 'telegramConversationId' ELSE 'telegramDirectConversationId' END;
    EXECUTE format('INSERT INTO "CustomerMemoryBreak" ("inquiryId","bindingRevision","reason") SELECT i."id",i."bindingRevision",''client_deleted'' FROM "CustomerInquiry" i WHERE i.%I=$1', anchor)
      USING OLD."id";
  END IF;
  RETURN NULL;
END $$;
CREATE CONSTRAINT TRIGGER customer_client_memory_break AFTER UPDATE OF "clientId" ON "BotConversation"
  DEFERRABLE INITIALLY DEFERRED FOR EACH ROW WHEN (OLD."clientId" IS NOT NULL AND NEW."clientId" IS NULL)
  EXECUTE FUNCTION customer_client_memory_breaks();
CREATE CONSTRAINT TRIGGER customer_client_memory_break AFTER UPDATE OF "clientId" ON "TelegramConversation"
  DEFERRABLE INITIALLY DEFERRED FOR EACH ROW WHEN (OLD."clientId" IS NOT NULL AND NEW."clientId" IS NULL)
  EXECUTE FUNCTION customer_client_memory_breaks();
CREATE CONSTRAINT TRIGGER customer_client_memory_break AFTER UPDATE OF "clientId" ON "TelegramDirectConversation"
  DEFERRABLE INITIALLY DEFERRED FOR EACH ROW WHEN (OLD."clientId" IS NOT NULL AND NEW."clientId" IS NULL)
  EXECUTE FUNCTION customer_client_memory_breaks();

-- 5. Прошлое до выката: какие перепривязки были раньше, неизвестно — память переживает только ревизии, поднятые
--    после выката. Данные обращений не меняются.
INSERT INTO "CustomerMemoryBreak" ("inquiryId","bindingRevision","reason")
  SELECT "id","bindingRevision",'baseline' FROM "CustomerInquiry" WHERE "bindingRevision" > 0;
