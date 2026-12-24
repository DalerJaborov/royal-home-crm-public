# 24.12.2026 — Бот помнит переписку после смены агента, заявки, Корзины и привязки карточки

Охота на ошибки 22.12, поток V. Ветка `fix/bot-memory-24-12`.

## Доказано до правки (красные тесты, `apps/api/tests/bot-memory-binding-change-postgres.test.ts`)
Настоящий ход ядра (подписанный вход Instagram → билет → `customerDmAgentTurn` → ответ в P12), модель подменена, проверяется
ВХОД модели. Контроль без смены привязки — зелёный (прошлые слова доходят). Красные до правки, все четыре:
- (а) бот показал два варианта, клиенту назначили другого агента, клиент пишет «второй» — во входе модели нет ни прошлых
  слов, ни показанного списка; выбор не срабатывает (показанные варианты сверялись по равенству `bindingRevision`).
- (б) заявка живым путём `acceptLead` (задание режима «только заявки», «номер одним сообщением», сторож лидов; `new_lead`
  на проде 0: подтверждено координатором чтением прод-базы 24.12) — прошлые слова клиента пропали.
- (в) карточка в Корзине, клиент пишет по делу, карточка возвращается в начале хода — бот не помнит переписку.
- (г) сотрудник вручную привязал чат к карточке — то же.

Причина: триггеры `customer_client_binding_revisions` / `customer_native_revisions` поднимают `bindingRevision`
(и `ownershipEpoch`), а память сверяла их на равенство. Мостик `customerOwnedIntakeContinuity` ждал `new_lead` и в памяти
не срабатывал никогда.

Состояние оператора (режим «только заявки», `BotConversation.leadOnlyPending`): ревизиями не огорожено — роль, район,
комнаты, «номер уже просили» и уже сказанные фразы (`readCustomerLeadOnlySentTexts`) переживают смену. Теряются
`recent` — прошлые слова клиента для понимания. Поиска и «второй» в режиме нет. ОЦЕНКА: в режиме заявок клиент почти не
замечает, в обычном ядре замечает сразу (переспрос). Включён ли режим на проде — НЕТ ДАННЫХ (прод не читали).

## Что сделано
- Одна дверь `apps/api/src/lib/customerMemoryContinuity.ts`: для ТЕКСТА прошлого (то же обращение, чат, канал, аккаунт,
  собеседник, токен хозяина, scope и policy) ревизии привязки и владения могут вырасти; не может — пересечь «разрыв памяти».
- Разрыв памяти — новая таблица `CustomerMemoryBreak` (миграция `20261225010000_bot_memory_continuity`, только добавляет).
  Пишут новые триггеры (старые не тронуты) только в двух случаях: сменился сам собеседник / канал / аккаунт / тема
  (`native_rebound`, сразу) и карточку удалили насовсем (`client_deleted`: ссылка чата обнулена, а к фиксации транзакции
  карточки нет; триггер отложенный, потому что `routes/clients/card.ts` обнуляет ссылку ДО удаления). Для старых
  обращений — `baseline` на текущей ревизии: прошлое до выката не открывается.

## Второй круг (ревью координатора 24.12)
Ревью нашло: живая ручная привязка (`conversationClientLink.ts`: досье чата сливается в досье карточки, ссылка чата
меняется), слияние карточек (`clientMerge.ts`, `duplicateReview.ts`) и слияние досье (`contactProfiles.ts`) писали
`profile_rebound` / `client_rebound` / `profile_merged` — память всё равно стиралась. Доказано красными тестами на живых
функциях (`linkConversationClient` при `chatDossierEnabled` и своём досье у карточки, `mergeClients`,
`mergeContactProfilesInTransaction`, `trashClient` + отвязка старым путём + `restoreClientFromTrash`), потом исправлено.
- Почему замена карточки или досье — не разрыв: все читатели памяти (verifiedContext, searchHistory, searchSelection,
  recruitmentRecoveryMemory, recruitmentAnsweredFact) берут реплики только ЭТОГО чата (`conversationId`, `endpointScopeId`,
  `scopeKey`, peer) и `inquiryId`; по `clientId` / `contactProfileId` ни один не читает (проверено поиском и чтением).
  Досье в промпте — отдельный читатель текущего состояния, он на точной сверке (`customer-dossier-core-postgres`).
- Корзина: отвязка `clientId → NULL` в `messengers/conversation.ts` (старый путь) для чатов ядра ДОСТИЖИМА: реплика
  сотрудника со своего аккаунта (`fromStaff`) и политика не ACTIVE идут в старый путь. Поэтому `X → NULL` рвёт память
  только если к фиксации карточки X нет; Корзина (карточка жива) — нет.
- Чтение порога внутри транзакции: ложный `catch` убран. Сбой роняет ход, ход повторяется штатно.
- Обратный сторож: двери памяти зовут только 5 читателей из явного списка; подмена `{...fence, bindingRevision: …}` и
  `fence.bindingRevision = …` запрещена везде, кроме редьюсера состояния. Проверен внесённой поломкой.
- Тестовая база приведена к новой миграции без удаления таблиц и базы (снятие лишних триггеров и функций, замена CHECK,
  удалены тестовые строки со старыми причинами, обновлена контрольная сумма).
- `customerMemoryFenceMatches` теперь принимает порог памяти; прежняя строгая сверка переименована в
  `customerExactFenceMatches` (текущий вход, перенос пачки, соседнее фото). Мостик `new_lead` убран из памяти (остался в
  журнале действий).
- Рубильник «Бот помнит переписку после смены агента или карточки» (`botMemoryAcrossCardChangesEnabled`, ВКЛ, группа
  «Бот клиентов»). Выключен — прежнее равенство; сбой чтения не глушится (ход повторяется).
- Сторож класса `apps/api/tests/customer-memory-continuity-guard.test.ts`: читатели памяти (и любой новый файл lib с
  Memory/History в имени) не сверяют эти ревизии на равенство сами. Проверен внесённой поломкой (красный), возвращено.

## Таблица «память или право» (все сверки `bindingRevision` / `ownershipEpoch`)
| Место | Решение |
|---|---|
| `customerAgentVerifiedContext` — прошлые слова клиента, доставленные ответы бота | ПАМЯТЬ → дверь памяти |
| `customerAgentVerifiedContext` — сверка текущего входа | ПРАВО → точная |
| `customerSearchHistory` — показанные варианты, «не показывать снова» | ПАМЯТЬ |
| `customerSearchSelection.assertSourceCurrent` — «второй» из показанного списка | ПАМЯТЬ (объект перечитывается дверью фокуса) |
| `customerRecruitmentRecoveryMemory` — принятая поправка бота по вакансии | ПАМЯТЬ |
| `recruitmentAnsweredFact` — на какой вопрос бота отвечает клиент | ПАМЯТЬ (сохранение факта — через действие, строго) |
| `customerDeferredInput`, `customerAdjacentVisualObservation` — исполнение прошлых входов пачки | ПРАВО → точная |
| `customerAcceptedCallbackQuestion`, `customerAcceptedNameQuestion`, `customerStateReducer` (согласия) | ПРАВО |
| `customerActionJournal`, `customerNewLeadBridge`, `customerOwnedIntakeContinuity`, `customerActionEffects` | ПРАВО |
| `customerAgentClaim`, `customerAgentContinuation`, `customerAgentRevision`, `customerOutbox`, `customerDeliveryDispatcher` | ПРАВО (ход и отправка) |
| `customerIngressAuthority`, `customerQualifierLedger`, `customerShieldPause`, `outboundShield` | ПРАВО |
| `customerCallbackLifecycle`, `callbackRequests`, `customerHandoverAck` (+ shared), `customerShowing`, `customerShowingNotify` | ПРАВО |
| `ownerQuestion*`, `propertyChatReply`, `propertyInterestNotice` | ПРАВО |
| `customerState`, `customerStateReducer`, триггеры базы | источник ревизий, не менялись |
| Досье в промпте (`customer-dossier-core`) | ТЕКУЩЕЕ СОСТОЯНИЕ → точная (читает по `contactProfileId`) |

## Не делалось и риски
- Отдельной «удалите мои данные» в коде нет (поиск по репозиторию): удаление чата закрывает обращение, новое — без памяти.
  «Не пишите мне» — отказ от рассылок, не удаление; память не рвёт.
- Пауза бота после ответа сотрудника тоже поднимает `ownershipEpoch` — теперь бот после паузы помнит переписку ДО паузы,
  но не видит слов сотрудника (их память не читала и раньше). ОЦЕНКА: лучше полного забывания; откат — рубильник.
- Смена агента у карточки с несколькими чатами: каждый чат продолжает СВОЮ память, чужие чаты не подмешиваются (тест
  «два собеседника одной карточки»).
- Чат отвязан старым путём (Корзина), потом карточку удалили насовсем: ссылки уже нет, разрыв не пишется. ОЦЕНКА: редкий
  путь; прошлое остаётся словами этого же собеседника.
- Ошибочная привязка чата к чужой карточке: память чата остаётся (слова того же собеседника), чужих слов нет.
- Проверено: 9 тестов нового файла, сторож, `customer-agent-verified-context(-postgres)`, `customer-dossier-core-postgres`,
  `customer-showcase-core-postgres`, `customer-deferred-input-postgres`, `recruitment-recovery-storage-postgres`,
  `automation-switches`, `bot-bugs-sweep-28-11`, `tsc`. Полный `test:api`, `precheck`, `test:web` — у сборщика.
