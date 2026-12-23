# 24.12.2026 — Чаты «Без имени»: подпись по интересу, одно название на все экраны

- Что было (замер прода 24.12, только чтение): за 30 дней 908 чатов без имени и без карточки. Подпись по интересу
  (`lib/chatInterest.ts`, решение 26.11) читала только `leadDraft` и досье, а бот с ноября пишет собранное в
  `BotConversation.leadOnlyPending` (роль, детали, место, объект). У 549 из 908 там было что показать.
  Плоский список (блоки «Сегодня» на главной), шапка переписки и плашки «ждёт человека» подписи не считали вовсе.
- Что изменилось:
  - `lib/chatInterest.ts` читает память оператора без срока годности: «Ищет 2к · Сино» + «до 650 тыс.»,
    «Продаёт 3к · Шохмансур», «Продаёт · Хисор», «Ищет аренду», «Ищет работу»; объект разговора
    (память оператора → узнанный фокус → объект рекламы) — «Спрашивает №256 · 2к · ориентир» (иначе район).
    В подписи объекта нет ни продавца, ни телефона, ни точного адреса; объект из Корзины не показывается.
  - `lib/chatTitle.ts` — одна дверь названия: имя → интерес → номер WhatsApp по праву на телефон (маской без
    права, не показывается без права на источник) → «Instagram, 24 дек» (канал и день первого сообщения;
    без права на источник «Клиент, 24 дек»). Данные страницы — `loadChatRowFacts`: три запроса по ключу и один
    по объектам страницы, без N+1.
  - `routes/conversations.ts`: `conversationTitle` зовут сгруппированный и плоский список, `GET /:id`,
    `GET /groups/:id` и плашки инбокса. Карточка-заглушка («Продавец из Instagram») уступает имени из канала
    и подписи по интересу.
  - Вложения словами — `chatPreviewText` / `humanizeAttachmentMarkers` в `packages/shared/serviceMarkers.ts`
    (одна таблица на превью, пузырь, push). Хранимый текст не меняется.
  - Веб: `lib/chatName.ts` вместо `c.name ?? "Без имени"` в шести местах; превью везде через `chatPreviewText`.
- Сторожа: `tests/chat-title-one-door.test.ts` (одно название в четырёх ответах для директора и менеджера,
  «Без имени» не набран в маршруте и экранах), `tests/chat-interest-operator.test.ts`,
  `conversation-property-door.test.ts` (`lib/chatTitle.ts` в списке, max 1: только показ).
- Скорость (локально, 3000 безымянных чатов, медиана 15 запросов): сгруппированный список 63 → 66 мс,
  плоский 30 → 47 мс (добавлен один параллельный набор запросов по странице).

## Имя собеседника в чатах ядра (п. 2)
- Корень: имя писал только старый путь вебхука; сообщения ядра (`lane === "CORE"`) уходили `continue` раньше.
- Одна дверь `lib/chatPeerName.ts` (`rememberChatPeerName`): WhatsApp — имя из вебхука, Instagram/Messenger —
  профиль один раз на чат за жизнь процесса; `normalizeClientName`, иначе @ник; только `BotConversation.name` и только
  в пустое поле; свой аккаунт не пишется; ничего не бросает. Вызов — `rememberCorePeerName` в фоне после ACK
  (`routes/webhooks.ts`), чат по точной тройке канал + собеседник + наш аккаунт. `contactProfileId` и поля привязки
  не трогаются (их смена посреди хода — HELD). Отвечающий бот `name` не читает.
- Тест: `tests/chat-peer-name.test.ts`. `bot-answers-itself-core-postgres.test.ts` красный (11) и на базе 0755b365f
  без правок — окружение, не эта правка.

## П. 8: серая полоса под строкой ввода на iPhone (кадр владельца 440×956)
- Корень: в приложении с экрана «Домой» iOS отдаёт visualViewport и innerHeight на высоту строки состояния (62 px)
  короче экрана (WebKit bug 313800). `--rh-vv-over` (offsetTop + height − innerHeight) поэтому 0, правка 26.11 красила
  safe-area, а полоса ниже неё — это фон body (#f3f5f7).
- Одна дверь `lib/keyboardInset.ts`: `readScreenTail` (iOS standalone, портрет, клавиатура закрыта, без щипка; 2…100 px)
  → `--rh-screen-tail` и `data-screen-tail` на <html>, пересчёт на resize/scroll/orientationchange/pageshow и после
  клавиатуры. `theme-2026-mobile-shell.css` п. 9: пока открыта переписка на телефоне, нижняя шторка или ассистент,
  фон html и body = цвет слоя (`:has`), в обеих темах. При хвосте запас safe-area под строкой ввода и подвалом
  шторки 8 px. Высоту слоёв до screen.height не тянем (поле ввода ушло бы за экран). На /ui-check — хвост и признак.
- Тест: `lib/__tests__/screenTail.test.ts` (62; клавиатура, Safari-вкладка, Android, поворот, щипок — 0).

## N1.4: «Показать перевод на русский» убран (решение владельца 24.12.2026)
- Три ленты (Messages, MobileChatView, ClientChatPanel) рисуют обычный `MessageText`: всегда слова клиента.
- Удалены `components/MessageTranslateToggle.tsx`, маршрут `POST /conversations/:id/translate`,
  `messengers/translateChatMessage.ts` и его тест (других вызовов в репозитории нет — поиск по apps, packages, e2e).
- Поле `translatedRu` в данных не трогаем, миграции нет. Перевод расшифровок звонков (CallDetails/TranscriptView,
  `POST /interactions/:id/translate`) не тронут. Сторож: `chatPresentation.test.tsx` (красный при возврате кнопки).

## N1.3: переносы строк в пузыре
- Корень: пузыри Messages и MobileChatView шли с обычным `white-space`, переводы строк схлопывались (только
  ClientChatPanel держал pre-wrap). Одно правило `.bub { white-space: pre-line }` (theme-2026-clean-messages.css),
  текст прибирает `tidyMessageLines` внутри `humanizeAttachmentTags` (пачка пустых строк → одна, края, \r\n).
- Тест: `lib/__tests__/messageLines.test.ts`.

## N1.1–N1.2: слои экрана переписки
- «К последним сообщениям»: обёртка высотой 0 и без касаний, кнопка `position: absolute` над низом ленты
  (theme-2026-clean-messages.css); старый отступ полосы в theme-2026-clean.css убран. Лента больше не прыгает.
- Значок канала на круглой кнопке: `z-index: 7` (у `.vr-mic` — 6), белая обводка. Сторож: `chatScreenLayers.test.ts`.

## N1.5: полоса «объект продавца»
- Корень: полоса читала только фоновый разбор `sellerFacts`, а чаты ядра пишут то, что сказал продавец, в память
  оператора (`leadOnlyPending`). `GET /clients/:id/seller-object` теперь отдаёт `chatSummary` — ту же подпись, что
  у чата в списке (`loadChatRowFacts`, один запрос на до пяти диалогов; номер по праву). Полоса показывает её,
  если разбор фактов пуст. Тесты: `chat-title-one-door` (API), `SellerObjectStrip.test.tsx`.

## Сторожа
- `audit:rules`: серверная `chatTitle` совпала по имени с `chatTitle` сайта (chatThread.ts, другое правило — разбор
  кода заглушки) → серверная переименована в `chatDisplayName`.
- `audit:property-text-mask`: ориентир объекта в подписи («Спрашивает №256 · 2к · ориентир») закрыт
  `hidePhonesCompletely` (lib/chatTitle.ts при загрузке и lib/chatInterest.ts); `interest.title` в chatTitle.ts и
  clients/sellerObject.ts — подпись чата, не поле объекта, записана в базу с причиной; conversations.ts 3 → 2.
- `map:gate`: пропал `POST /conversations/:id/translate` — НАМЕРЕННО (решение владельца 24.12): в CI нужна метка
  «карта-убрано-намеренно».

## Ревью 24.12 (первая часть)
- Номер в подписи: место, район, ориентир с номером внутри `buildChatInterest` выкидывает целиком (`placeText` →
  `textHasPhone`), а не маскирует до «тел ***». Тест «номер в месте…».
- «Спрашивает №…» только у покупателя: роль считается до выбора объекта (память оператора, черновик, категория досье).
  Полоса продавца берёт только подпись с `kind === "sell"`.
- Бюджет больше 50 млн («931234567») не показывается.
- Без права на источник ник канала не превращает название в «Клиент»: `chatDisplayName` сам убирает ник и показывает
  подпись интереса (или «Клиент, 24 дек»).
- Покраска фона под слоем — только при `data-screen-tail` (iPhone с экрана «Домой»), остальные телефоны не тронуты.
- Ник сотрудникам: пуши и колокольчик (`phoneLeadWatchdog`, `clientWaitingAlert`, `customerHeldMessage`), сводка
  «попросили номер» и Шабнам (`botConversationExplain`) берут имя чата через `chatNameForStaff` (lib/clientOrigin.ts):
  «@ник» → прежний запасной текст. Сторож — tests/chat-name-for-staff.test.ts. Не трогал: `JobApplication.contactName`
  («имя профиля» кандидата по замыслу схемы) и сводку сверки Meta (там имя из Meta, не из чата).
- Имя ядра пишет воркер после FINAL (`customerDmCoreContext` → `rememberCorePeerNameForConversation`, в отрыве);
  вебхук кладёт только подсказку WhatsApp в память и больше не зовёт `resolveIncomingAccount` ради имени.
- Имя ядра уходит в карточку через `acceptLead` (lib/customerLeadOnlyCore.ts): так и нужно; ник — в `socialUsername`,
  не в `fullName` (тест accept-lead-stuck-claim «ник Instagram не становится именем карточки»).

## Перед выкладкой 24.12
- Имя WhatsApp берётся из сохранённого конверта приёма (`displayName`), а не из памяти: вебхук принимает api, а ход
  ведёт отдельный процесс worker. Подсказка в памяти удалена. Заодно имя получает и чат из одного сообщения.
- Стартовый CSS не упоминает метку раздела чатов: облачная сборка сайта падала на стороже ленивых слоёв. Быстрый тест
  на это — `chatScreenLayers.test.ts`.
