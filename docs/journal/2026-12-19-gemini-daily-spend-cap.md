# 19.12.2026 — Дневной предел расходов на ИИ для всех фоновых вызовов и поле в Настройках

Продолжение разбора отказа карты Google и месячного Spend cap — запись
`2026-12-19-gemini-billing-card-declined-and-spend-caps.md` (другая ветка, там причина и
решение владельца). Коротко: у Google есть только МЕСЯЧНЫЙ предел трат, дневного нет,
поэтому «один плохой день не съест весь месяц» держит только сама CRM.

- **Что изменилось.**
  - Правило вынесено в одно место — `apps/api/src/ai/dailySpendCap.ts`. Расход за сутки по
    Душанбе = `SUM(COALESCE("settledUsd","costUsd"))` по `AiLog` (двумя агрегатами: строки с
    `settledUsd` и без него, без двойного счёта). Пусто / 0 — без предела. Ошибка базы —
    без предела (проверка не должна ронять работу) + одна запись в сутки.
  - `callAiText` (`ai/client.ts`) перед вызовом Google спрашивает предел, если НЕТ
    `providerOperation` и НЕТ пометки `customerCritical`. Исчерпан — `null`, без повтора и без
    «Gemini не ответил». Первая блокировка за сутки — одна запись в «Здоровье системы»
    (`dedupKey: ai-daily-cap:<день>`) с суммой, пределом и первым остановленным вызовом.
    Решение кэшируется на минуту (иначе +3 запроса к базе на каждый вызов ИИ).
  - `lib/insightJudge.ts::checkDailyBudget` больше не считает сам — зовёт общую функцию
    (свежую, без кэша). Прежняя копия считала только `costUsd`.
  - Настройки: `aiDailyCostCapUsd` в схеме PATCH `/settings` (0…100 000, `null`), уходит через
    `...rest`, секретом не является; GET отдаёт поле как было (весь объект). Новый раздел
    «Деньги → Расходы на ИИ» (`AiDailySpendCapSection` в `pages/settings/MoneyTab.tsx`) и в
    старом виде вкладки «Деньги»; поиск по настройкам находит его.
- **Почему.** Поле существовало с 02.09.2026, но его читал только разбор «Инсайтов», а задать
  можно было лишь SQL-ом — на проде `null`.
- **Чем проверено.** `npm run build:shared && build:api && build:web`; тесты API
  `ai-daily-spend-cap`, `ai-client-daily-cap`, `ai-daily-spend-cap-exempt-callers`,
  `insight-judge`, `ai-client-retry`; фронт `npm run test:web`. Сторожа проверены нарочной
  поломкой: убранная пометка в `shortAgentReply.ts` и выключенная проверка в `client.ts` дают
  красное (4 падения), снятое исключение для `providerOperation`/`customerCritical` — 2 падения.
  `npm run precheck`: все шаги зелёные, кроме `test:scripts` — шесть тестов `docker compose config`
  (`scripts/bot-turn-trace-compose.test.mjs` и соседи): на этой машине нет Docker, к правке не относится.
  Полный `test:api` здесь не прогонялся (27 тыс. тестов, его гоняет `ship`); вместо него 249 файлов тестов,
  задевающих тронутые модули (3359 прошли). Упали 4 теста в 3 файлах (`customer-public-agent-postgres`,
  `stuck-conversations-retry`, `instagram-dead-personal-key-page-route`) — ровно так же падают на коде
  до правки (сверено на той же базе), то есть это окружение Windows, не правка.

## Проверено: какие пути НЕ гейтятся и почему

Читал код сам; граф импортов строил скриптом от `customerDmAgentTurn.ts`,
`customerPublicAgentTurn.ts`, `customerChannelCore.ts`, `customerOutbox.ts`,
`messengers/conversation.ts`, `lib/telephony/liveVoiceBridge.ts`.

1. **Новый клиентский агент — не через `callAiText` вовсе.** Модель хода —
   `ai/customerAgentModel.ts:35` (`call` = `callGeminiTools` из `lib/customerAgentRuntime.ts:81`, `providerOperation: input.operation`),
   распознавание медиа — `lib/customerAgentRuntime.ts:87-89` (`callGeminiTools`, `providerOperation`).
   Ни один `lib/customer*.ts` / `ai/customerAgent*.ts` не зовёт `callAiText` — это теперь держит
   сторож (`ai-daily-spend-cap-exempt-callers.test.ts`, четвёртая проверка). Но ход агента
   дотягивается до `callAiText` через общий код, и эти места помечены `customerCritical`:
   `ai/leadOnlyIntent.ts:138` (`leadOnlyStructuredModel` — режим «только заявки» из
   `lib/customerLeadOnlyCore.ts` и оператор приёма `ai/operator/understand.ts:847`,
   `ai/operator/compose.ts:30`, который пишет ответ клиенту), `lib/newInquiryDetector.ts:113`
   (из `lib/customerQualifierLedger.ts` → `lib/inboundSideEffects.ts:221`).
2. **Живой голос — не через `callAiText`.** `lib/telephony/liveVoiceBridge.ts` говорит с Gemini
   Live по WebSocket (`:5803`, клиент `ai/liveVoiceClient.ts`); `endpoint: live-voice:…` на
   `:4966` — это запись стоимости ПОСЛЕ звонка. Из моста до `callAiText` доходят только разборы
   после звонка (`callRecordings.ts` → `call-analysis`, `card-fill`, `score-client`) — они
   гейтятся; заявка из входящего звонка (`ai/incomingCallLead.ts:331`) помечена `customerCritical`.
3. **Старый путь бота** (`messengers/conversation.ts`): основной ответ `ai/leadQualifier.ts:2079`
   (через `ai/legacyQualifyDoor.ts`), короткие фразы клиенту `ai/shortAgentReply.ts:255` (их же
   зовут `messengers/leadAcceptedReply.ts`, `lib/askCandidatePhone.ts`, `lib/ownerQuestionAnswer.ts`),
   «нужен ли ответ» `ai/replyWorthGuard.ts:46` (`ai/ackOnly.ts`), ответы и модерация под постами
   `messengers/comments.ts:1190`, `messengers/telegramGroupComments.ts:283` — все с `customerCritical`.

**Гейтится** всё остальное через `callAiText` (≈30 мест): разбор звонков, заполнение карточек,
оценка клиента, намерения клиента, разбор звонков робота (показ, продавец, собеседование),
сводки (утренняя, маркетинг, реклама, посты), тексты объявлений и SEO, инсайты, стажёр,
кнопки ИИ сотрудников (`routes/ai.ts`), вопрос директора на пульте, фото и факты продавца,
начало ролика, парсинг объявлений рынка, детектор договорённости о показе в ручной переписке.
Отказ у всех них — тот же `null`, на котором CRM жила во время 403 у Google 19.12.

## Сомнения и что осталось

- **Не покрыто пределом** (зовут Google мимо `callAiText`): помощница сотрудников
  (`ai/assistant*`, у неё свой дневной предел `ASSISTANT_GEMINI_DAILY_USD`), Шабнам
  (`lib/shabnamLife/*`, `lib/shabnamRoles/dailyTip.ts`, `telegram/assistantGroup*`), обложки и
  ролики (`lib/socialVideoAi.ts`, `ai/coverPosterStyle.ts`), озвучка (`ai/tts.ts`), улучшение
  фото, сравнение фото рынка, эмбеддинги. Их расход ВИДЕН в сумме (пишут `AiLog`), но не
  останавливается. Следующий шаг — тот же вызов `aiDailySpendCapBlocks` в этих дверях.
- В сумму входят и строки OpenAI-обложек (`logOpenAiCall`, без признака поставщика) — предел
  получается чуть строже, чем «только Google».
- Кнопки ИИ у сотрудников при исчерпанном пределе отвечают общей ошибкой «ИИ не ответил», без
  слов о пределе.
- `operatorShowingDetector` (договорённость о показе в ручной переписке агента) гейтится: агент
  переписывается сам, показ без ИИ назначается кнопкой, как до 18.08.
- Поднятый предел снимает паузу в течение минуты (кэш в каждом процессе: API и worker).
