# 24.12.2026 — Бот помнит переписку после смены агента, заявки, Корзины и привязки карточки

Охота на ошибки 22.12, поток V. Ветка `fix/bot-memory-24-12`.

## Доказано до правки (красные тесты, `apps/api/tests/bot-memory-binding-change-postgres.test.ts`)
Настоящий ход ядра (подписанный вход Instagram → билет → `customerDmAgentTurn` → ответ в P12), модель подменена, проверяется
ВХОД модели. Контроль без смены привязки — зелёный (прошлые слова доходят). Красные до правки, все четыре:
- (а) бот показал два варианта, клиенту назначили другого агента, клиент пишет «второй» — во входе модели нет ни прошлых
  слов, ни показанного списка; выбор не срабатывает (показанные варианты сверялись по равенству `bindingRevision`).
- (б) заявка живым путём `acceptLead` (задание режима «только заявки», «номер одним сообщением», сторож лидов; `new_lead`
  на проде не бывает) — прошлые слова клиента пропали.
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
  Пишут новые триггеры (старые не тронуты): карточка или досье чата сменились С НЕПУСТОГО (`client_rebound`,
  `profile_rebound`), сменился собеседник / канал / аккаунт (`native_rebound`), досье слито (`profile_merged`). Пустое →
  карточка (заявка, ручная привязка), смена агента, Корзина и возврат — не разрыв. Для старых обращений — `baseline` на
  текущей ревизии: прошлое до выката не открывается.
- `customerMemoryFenceMatches` теперь принимает порог памяти; прежняя строгая сверка переименована в
  `customerExactFenceMatches` (текущий вход, перенос пачки, соседнее фото). Мостик `new_lead` убран из памяти (остался в
  журнале действий).
- Рубильник «Бот помнит переписку после смены агента или карточки» (`botMemoryAcrossCardChangesEnabled`, ВКЛ, группа
  «Бот клиентов»). Выключен или база не ответила — прежнее равенство.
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
| `customerState`, триггеры базы | источник ревизий, не менялись |

## Не делалось и риски
- Отдельной «удалите мои данные» в коде нет (поиск по репозиторию): удаление чата закрывает обращение, новое — без памяти.
  «Не пишите мне» — отказ от рассылок, не удаление; память не рвёт.
- Пауза бота после ответа сотрудника тоже поднимает `ownershipEpoch` — теперь бот после паузы помнит переписку ДО паузы,
  но не видит слов сотрудника (их память не читала и раньше). ОЦЕНКА: лучше полного забывания; откат — рубильник.
- Смена агента у карточки с несколькими чатами: все её чаты продолжают память (тот же человек) — так и задумано.
- Проверено: 9 тестов нового файла, сторож, `customer-agent-verified-context(-postgres)`, `customer-dossier-core-postgres`,
  `customer-showcase-core-postgres`, `customer-deferred-input-postgres`, `recruitment-recovery-storage-postgres`,
  `automation-switches`, `bot-bugs-sweep-28-11`, `tsc`. Полный `test:api`, `precheck`, `test:web` — у сборщика.
