-- Память бота после смены агента, заявки, Корзины и привязки карточки (поток V, 24.12.2026). Только добавляет:
-- новая таблица, новые триггеры записи, новый рубильник. Триггеры ревизий (customer_native_revisions,
-- customer_client_binding_revisions, customer_profile_binding_revisions) и сверки перед отправкой не меняются.
--
-- Ревизия привязки (bindingRevision) растёт и когда тот же человек получил другого агента / карточку / вернулся из
-- Корзины, и когда чат перепривязан к ДРУГОМУ человеку. По одной ревизии их не отличить, поэтому здесь записывается
-- причина только второго случая — «разрыв памяти»: прошлые реплики с ревизией привязки ниже последнего разрыва
-- боту не показываются (apps/api/src/lib/customerMemoryContinuity.ts). Права на действия, согласия и отправку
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
  CONSTRAINT "CustomerMemoryBreak_reason_check" CHECK ("reason" IN ('baseline','client_rebound','profile_rebound','native_rebound','profile_merged')),
  CONSTRAINT "CustomerMemoryBreak_revision_check" CHECK ("bindingRevision" >= 0)
);
CREATE INDEX "CustomerMemoryBreak_inquiryId_bindingRevision_idx" ON "CustomerMemoryBreak"("inquiryId", "bindingRevision");
ALTER TABLE "CustomerMemoryBreak" ADD CONSTRAINT "CustomerMemoryBreak_inquiryId_fkey"
  FOREIGN KEY ("inquiryId") REFERENCES "CustomerInquiry"("id") ON DELETE CASCADE ON UPDATE CASCADE;

CREATE FUNCTION customer_memory_break_append_only() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN RAISE EXCEPTION 'customer memory break is append-only'; END $$;
CREATE TRIGGER customer_memory_break_append_only BEFORE UPDATE ON "CustomerMemoryBreak"
  FOR EACH ROW EXECUTE FUNCTION customer_memory_break_append_only();

-- 3. Чат перепривязан к другому человеку: карточка или досье сменились с непустого на другое (или убраны),
--    либо сменился сам собеседник/канал. Пустое → карточка (заявка, ручная привязка) — НЕ разрыв.
--    Имя триггера сортируется ПОСЛЕ customer_native_revisions: запись читает уже поднятую ревизию.
CREATE FUNCTION customer_native_memory_breaks() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE oldrow jsonb := to_jsonb(OLD); newrow jsonb := to_jsonb(NEW); anchor text; reason text;
BEGIN
  anchor := CASE TG_TABLE_NAME WHEN 'BotConversation' THEN 'conversationId' WHEN 'TelegramConversation' THEN 'telegramConversationId' ELSE 'telegramDirectConversationId' END;
  IF ROW(newrow->'endpointScopeId',newrow->'channel',newrow->'subscriberId',newrow->'accountId',newrow->'chatId',newrow->'topicId')
     IS DISTINCT FROM ROW(oldrow->'endpointScopeId',oldrow->'channel',oldrow->'subscriberId',oldrow->'accountId',oldrow->'chatId',oldrow->'topicId') THEN
    reason := 'native_rebound';
  ELSIF oldrow->>'clientId' IS NOT NULL AND (newrow->>'clientId') IS DISTINCT FROM (oldrow->>'clientId') THEN
    reason := 'client_rebound';
  ELSIF oldrow->>'contactProfileId' IS NOT NULL AND (newrow->>'contactProfileId') IS DISTINCT FROM (oldrow->>'contactProfileId') THEN
    reason := 'profile_rebound';
  END IF;
  IF reason IS NOT NULL THEN
    EXECUTE format('INSERT INTO "CustomerMemoryBreak" ("inquiryId","bindingRevision","reason") SELECT i."id",i."bindingRevision",$1 FROM "CustomerInquiry" i WHERE i.%I=$2', anchor)
      USING reason, OLD."id";
  END IF;
  RETURN NEW;
END $$;
-- Только при записи полей привязки (а не каждого добавления реплики в messages): дешево на горячей таблице.
CREATE TRIGGER customer_native_revisions_memory_break AFTER UPDATE OF "endpointScopeId","channel","subscriberId","accountId","clientId","contactProfileId"
  ON "BotConversation" FOR EACH ROW EXECUTE FUNCTION customer_native_memory_breaks();
CREATE TRIGGER customer_native_revisions_memory_break AFTER UPDATE OF "endpointScopeId","chatId","clientId","contactProfileId"
  ON "TelegramConversation" FOR EACH ROW EXECUTE FUNCTION customer_native_memory_breaks();
CREATE TRIGGER customer_native_revisions_memory_break AFTER UPDATE OF "endpointScopeId","chatId","topicId","clientId","contactProfileId"
  ON "TelegramDirectConversation" FOR EACH ROW EXECUTE FUNCTION customer_native_memory_breaks();

-- 4. Досье чата слито с другим: тот же разрыв (не знаем, чужое ли оно). После customer_profile_binding_revisions.
CREATE FUNCTION customer_profile_memory_breaks() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NEW."mergedIntoId" IS DISTINCT FROM OLD."mergedIntoId" THEN
    INSERT INTO "CustomerMemoryBreak" ("inquiryId","bindingRevision","reason")
    SELECT i."id",i."bindingRevision",'profile_merged' FROM "CustomerInquiry" i
    WHERE EXISTS (SELECT 1 FROM "BotConversation" c WHERE c."id"=i."conversationId" AND c."contactProfileId"=NEW."id") OR
      EXISTS (SELECT 1 FROM "TelegramConversation" c WHERE c."id"=i."telegramConversationId" AND c."contactProfileId"=NEW."id") OR
      EXISTS (SELECT 1 FROM "TelegramDirectConversation" c WHERE c."id"=i."telegramDirectConversationId" AND c."contactProfileId"=NEW."id");
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER customer_profile_binding_revisions_memory_break AFTER UPDATE OF "mergedIntoId" ON "ContactProfile" FOR EACH ROW EXECUTE FUNCTION customer_profile_memory_breaks();

-- 5. Прошлое до выката: какие перепривязки были раньше, неизвестно — память переживает только ревизии, поднятые
--    после выката. Данные обращений не меняются.
INSERT INTO "CustomerMemoryBreak" ("inquiryId","bindingRevision","reason")
  SELECT "id","bindingRevision",'baseline' FROM "CustomerInquiry" WHERE "bindingRevision" > 0;
