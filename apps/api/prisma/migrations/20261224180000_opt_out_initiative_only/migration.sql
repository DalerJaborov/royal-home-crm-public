-- «Не пишите мне» = отказ от НАШЕЙ инициативы, а не от ответов (поток O, 24.12.2026; audit/parity-24-12 п.1).
-- 1. Рубильник поведения (одна фраза в ответ, отметка ставится и снимается сама). ВКЛ по умолчанию.
ALTER TABLE "Settings" ADD COLUMN "botOptOutReplyEnabled" BOOLEAN NOT NULL DEFAULT true;

-- 2. optedOutAt больше не часть «кто ведёт разговор»: ядро отвечает человеку и после отметки, поэтому её запись
--    и снятие не должны сдвигать ownershipEpoch/stateRevision обращения (иначе ход, начатый до отметки, устаревал
--    и клиент оставался без ответа). Тело функции — то же, что в 20261014190000_customer_foundation_expand,
--    без optedOutAt в owner_changed. Данные не меняются; триггеры остаются прежними.
CREATE OR REPLACE FUNCTION customer_native_revisions() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE oldrow jsonb := to_jsonb(OLD); newrow jsonb := to_jsonb(NEW); anchor text;
  binding_changed boolean; owner_changed boolean; focus_changed boolean;
BEGIN
  anchor := CASE TG_TABLE_NAME WHEN 'BotConversation' THEN 'conversationId' WHEN 'TelegramConversation' THEN 'telegramConversationId' ELSE 'telegramDirectConversationId' END;
  binding_changed := ROW(newrow->'endpointScopeId',newrow->'channel',newrow->'subscriberId',newrow->'accountId',newrow->'chatId',newrow->'topicId',newrow->'clientId',newrow->'contactProfileId')
    IS DISTINCT FROM ROW(oldrow->'endpointScopeId',oldrow->'channel',oldrow->'subscriberId',oldrow->'accountId',oldrow->'chatId',oldrow->'topicId',oldrow->'clientId',oldrow->'contactProfileId');
  owner_changed := ROW(newrow->'pausedUntil',newrow->'botPausedAt',newrow->'propertyChatAgentId',newrow->'propertyChatAgentAt')
    IS DISTINCT FROM ROW(oldrow->'pausedUntil',oldrow->'botPausedAt',oldrow->'propertyChatAgentId',oldrow->'propertyChatAgentAt');
  focus_changed := ROW(newrow->'customerPropertyFocus',newrow->'customerPropertyFocusRevision') IS DISTINCT FROM ROW(oldrow->'customerPropertyFocus',oldrow->'customerPropertyFocusRevision');
  IF binding_changed OR owner_changed OR focus_changed THEN
    EXECUTE format('UPDATE "CustomerInquiry" SET "bindingRevision"="bindingRevision"+$1, "ownershipEpoch"="ownershipEpoch"+$2, "stateRevision"="stateRevision"+1,"updatedAt"=now() WHERE %I=$3',anchor)
      USING binding_changed::int,owner_changed::int,OLD."id";
  END IF;
  RETURN NEW;
END $$;
