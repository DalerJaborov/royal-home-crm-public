# 28.11.2026 — Прод: Страницы Facebook подписаны на ответы сотрудников, рубильник «вне Душанбе» включён

Прод-операция по «да» владельца 28.11 (дословно: «Говорю да на проде чтобы подписывать сообщения от сотрудников.
Везде.» и «рубильник включить, что мы работаем только по Душанбе»). Код не менялся, выкатов не было (main 25afa228).

## Шаг 0 — остановит ли подписка бота при выключенном рубильнике «Ответ сотрудника останавливает бота»

ФАКТ (код main 25afa228): да, пауза на эхо из Meta Business Suite от этого рубильника НЕ зависит.
- `routes/webhooks.ts:2096-2097` — эхо идёт в `handleOutgoingEcho`; дедуп по mid раньше, `:2071`.
- `routes/webhooks.ts:1690-1691` — `applyDeliveryPause(..., keepLonger=true)` БЕЗ `byAgentId`.
- `lib/deliveryPause.ts:101-102` — рубильник `botPauseOnStaffReplyEnabled` проверяется только при `byAgentId`
  (ответ из CRM); комментарий `:10`: «пауза по эхо из приложения Meta рубильником не затронуты».
- Срок: в режиме «только заявки» — `staffQuietMinutes` (по умолчанию 180 мин, `lib/deliveryPause.ts:39-53`),
  вне режима — 12 ч (`OPERATOR_ECHO_PAUSE_MS`).
- Пауза держит ответ бота: `lib/customerState.ts:148-149` (ограда ядра) и `lib/conversationState.ts:168-181`.
- Оговорки (ОЦЕНКА): бот замолкает с момента эха; если бот уже ответил раньше человека — это не отменить.
  Эхо самого бота отсекается по mid/тексту/app_id (`webhooks.ts:1588-1645`); риск, что своё эхо примут за
  человека, есть только в гонке «эхо раньше ответа Graph» — смотреть журнал на «ответ вручную из мессенджера (app …)».

## Шаг 1 — подписка Страниц (штатная функция `subscribePageMessaging`, та же, что кнопка «Подписать Страницу»)

Разовый скрипт внутри `royalhome-crm-api-1` (ssh rh-vps, stdin), маркеры не печатались и не сохранялись.
Подключённые Страницы Messenger: основная `873975375804470` (Royal.home.tj, Settings.metaPageId; к ней же привязан
Instagram Royal Home) и `1480983168421170` (Arvan estate, MessengerAccount FACEBOOK). Других Страниц в CRM нет
(Instagram Royal Home Info и Arvan Estate — без Страницы). Подписано одно приложение — Royal Home Reels 1684679092586215
(оно же приложение ключа компании, тот же адрес вебхука).

| Страница | До | После |
|---|---|---|
| Royal.home.tj | feed, messages, messaging_postbacks | + message_echoes, messaging_referrals |
| Arvan estate | messages, messaging_postbacks | + message_echoes, messaging_referrals |

Проверка той же функцией `pageMessagingSubscribed`: false → true на обеих. `metaEternalStatus`: subscribed=true.
`messaging_referrals` добавила сама штатная функция (`PAGE_MESSAGING_FIELDS`): клик по рекламе в начатом разговоре.
В AuditLog — по строке `SETTINGS_UPDATE / FacebookPageSubscription` на каждую Страницу.

## Шаг 2 — рубильник `botOutOfAreaRefusalEnabled`

Штатный путь (PATCH настроек) требует входа — в обход формы нельзя, поэтому SQL по рецепту:
копия строки Settings — на сервере `/root/claude-prod-backups/settings-singleton-before-outOfArea-20261128T174359Z.json`
(chmod 600); `UPDATE "Settings" SET "botOutOfAreaRefusalEnabled" = true WHERE id='singleton' AND ... = false` → UPDATE 1.
До: false, после: true. Через дверь `automationSwitchOn` в api и worker — true. Кэша нет
(`lib/automationSwitches.ts`: findUnique на каждый вызов), перезапуск не нужен.
Рубильник «Ответ сотрудника останавливает бота» не тронут: false.

## Наблюдение после
17:42–17:58 UTC (суббота, 22:42–22:58 Душанбе): в журналах api и worker ни одной строки FACEBOOK, эха, повтора или
дубля; в BotTurnTrace за окно только WHATSAPP (31 завершённых, 7 blocked). Ошибок нет, но и живого Messenger-трафика
не было — двойные ответы и эхо в бою этим окном НЕ проверены (НЕТ ДАННЫХ). Дедуп эха — `isDuplicateDelivery` по mid
(`routes/webhooks.ts:2071`), подписано одно приложение, второго пути доставки нет.

## Что осталось
- Живая проверка: сотрудник отвечает клиенту в Messenger из Meta Business Suite → в журнале API
  «ответ вручную из мессенджера (app 263902037430900)», бот на паузе; при другом app_id — дописать его по замеру.
- Откат подписки — кнопкой нельзя (только добавляет поля); откат рубильника — Настройки → «Бот клиентов».
