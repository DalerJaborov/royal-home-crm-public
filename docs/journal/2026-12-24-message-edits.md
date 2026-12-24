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

## Ревью #651 (24.12.2026)
1. **Выключатель** «Клиент исправил сообщение» (`Settings.clientMessageEditsEnabled`, группа «Бот клиентов», по умолчанию ВЫКЛ,
   отдельная миграция `20261225041600_client_message_edits_switch`). Выключен — полный no-op: вебхук правок, Telegram `edited_message`,
   отложенные правки и сверка правок через Graph ничего не пишут; `ensureInstagramSubscription` и `subscribePageWithToken`
   поля правок у Meta не просят. Подписка меняется только после включения руководителем (нужно «да» владельца).
2. **Новый лид** (карточки нет, номер был неверный): применённая правка сдвигает `watchdogAttemptedAt` на миг раньше
   исправленного сообщения — сторож лидов (`phoneLeadWatchdog`) перечитывает его обычным приёмом заявок. Своей двери нет.
3. **Одно правило номера**: `clientPhoneCapture.clientOwnPhoneFact` — им пользуются и дверь номера, и правка. Номер третьего лица
   («жены», «мужа», «хозяина»), агентства, Telegram без «мой номер» — не пишутся. Номер, убранный из текста, ничего не меняет;
   карточный меняется только при явном исправлении (прежний номер был в этом сообщении и исчез, новый — свой номер клиента).
4. **Аккаунт компании**: путь «сообщение не нашлось» берёт переписку того аккаунта, куда пришла правка (WhatsApp: два наших номера);
   нет такой — старую переписку без аккаунта; незнакомый аккаунт при заведённых — ничего не угадываем.
5. **Сверка Graph** не считает правкой пробелы, переносы, невидимые символы, форму Unicode и совпадение с частью склеенной реплики.

## Что проверяется только вживую
1. Отдаёт ли Graph `/conversations?fields=messages{message}` исправленный текст (сеть безопасности C).
2. Даёт ли Meta нашему приложению поле `message_edit` для Instagram (оба вида входа, по changelog от 10.09.2025 — да, но в таблице полей его нет).
3. WhatsApp: по документации правки приходят только для WhatsApp Business app (Coexistence), в течение 15 минут.

## Источники (сверено 24.12.2026)
- Messenger: поле подписки `message_edits`, событие `messaging[].message_edit {mid, text, num_edit}` —
  developers.facebook.com/docs/messenger-platform/reference/webhook-events/message-edits и список полей
  developers.facebook.com/docs/messenger-platform/webhooks («Only available for Messenger conversations»).
- Instagram: поле `message_edit` — changelog developers.facebook.com/docs/instagram-platform/changelog (запись от 10.09.2025:
  Business Login for Instagram и Facebook Login for Business); пример тела — developers.facebook.com/documentation/instagram-platform/webhooks/examples.
  В таблице полей developers.facebook.com/documentation/instagram-platform/webhooks/fields `message_edit` НЕ указан — доступность
  для нашего приложения: НЕТ ДАННЫХ до живой проверки.
- WhatsApp: `messages[].type = "edit"`, `edit.original_message_id`; только WhatsApp Business app (Coexistence), правка в течение
  15 минут — developers.facebook.com/docs/whatsapp/cloud-api/webhooks/reference/messages/edit.
- Отдаёт ли Graph `/conversations … messages{message}` исправленный текст — в справке conversation/messages об этом ничего нет:
  НЕТ ДАННЫХ, только живая проверка.
