# 24.12.2026 — клиент исправил сообщение в мессенджере

## Живой случай
Клиент в Instagram написал «+992» и восемь цифр, карточка завелась с этим номером. Через минуту он исправил то же сообщение
на верный номер. CRM правки не разбирала вовсе (ни `message_edit`, ни подписки на него), карточка осталась с неверным
номером, агенты 11 дней звонили в пустоту. Правило длины номера — отдельная правка (#647); эта — про саму правку.

## Что сделано
- **Одна дверь правок** — `apps/api/src/lib/messageEdits.ts` (`applyClientMessageEdit`). Входы:
  - вебхук Meta (`messengers/messageEditEvents.ts`): Instagram `message_edit`, Messenger `message_edits` (`messaging[].message_edit {mid, text, num_edit}`),
    WhatsApp `messages[].type = "edit"` (`edit.original_message_id`, `edit.message`); правка WhatsApp — служебное событие мимо бота;
  - Telegram `edited_message` из личного чата (у реплик клиента теперь хранится `mid = message_id`);
  - сверка переписок раз в 10 минут (`metaInboxReconcile.ts`): Graph отдаёт текст по тому же mid — отличается от сохранённого → та же дверь.
- **Переписка**: реплика по mid получает новый текст (маска запасных номеров та же), прежний — в `edits` (до 5), `editedAt` →
  в чате «· изменено». Склеенная реплика — правка дописывается строкой «✎». Переписка целиком в память не читается (jsonb_set по номеру).
- **Номер**: карточный меняется, только если прежний текст этого сообщения содержал номер карточки, прежний номер не остался в новом
  тексте и по номеру ещё ни разу не поговорили. Иначе — запасной. Номер другой карточки, сотрудника, агентства — не пишется.
  Агенту — уведомление «Клиент исправил номер» и строка в истории. Клиенту бот ничего не пишет.
- **Повторы и порядок**: таблица `MessageEditEvent` (уникально channel+mid+версия+отпечаток текста). Поздняя старая правка (`num_edit` / время)
  не перетирает новую. Правка раньше сообщения ждёт 2 минуты и применяется проходом сверки; не нашлось — номер всё равно ложится запасным.
- **Подписка**: `message_edit` (Instagram) и `message_edits` (Страница) — желательные поля, отдельным запросом после обязательных.
  Отказ Meta не делает подписку неудачной; повтор не чаще раза в сутки.

## Что проверяется только вживую
1. Отдаёт ли Graph `/conversations?fields=messages{message}` исправленный текст (сеть безопасности C).
2. Даёт ли Meta нашему приложению поле `message_edit` для Instagram (оба вида входа, по changelog от 03.11.2025 — да).
3. WhatsApp: по документации правки приходят только для WhatsApp Business app (Coexistence), в течение 15 минут.

## Источники
- developers.facebook.com/docs/messenger-platform/reference/webhook-events/message-edits
- developers.facebook.com/documentation/instagram-platform/webhooks/examples; Instagram Messaging changelog (03.11.2025)
- developers.facebook.com/documentation/business-messaging/whatsapp/webhooks/reference/messages/edit
