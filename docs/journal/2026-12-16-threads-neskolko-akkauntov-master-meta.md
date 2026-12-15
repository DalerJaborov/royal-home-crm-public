# 2026-12-16 — Threads на несколько аккаунтов, защиты Threads, мастер «Подключить Meta» (этап 2)

Продолжение этапа 1 (`2026-12-15-svobodnye-roliki-bezopasnaya-publikaciya.md`, PR 609). Только СВОБОДНЫЕ ролики; ролики объектов и монтажёра (`lib/videoHandoff.ts`) не менялись.

## Как было
ФАКТ (код): Threads — один аккаунт из `Settings.threads*`, адрес только `THREADS`; сдвиг/потолок/автопауза работали лишь для Instagram (`SOCIAL_VIDEO_STAGGERED_CHANNELS = ["INSTAGRAM"]`, `result.channel === "INSTAGRAM"` у паузы); `publishThreadsVideo` не отдавал код отказа Meta (`graphError`), поэтому автопаузе нечего было читать.

## Что сделано
- Таблица `ThreadsAccount` (миграция `20261216100000`): второй и далее аккаунты (адрес `THREADS:<id>`), ключ шифруется. Основной остаётся в Настройках (адрес `THREADS`, `accountId: null`) — так публикуют объекты и старые ролики. Логика — `lib/threadsAccounts.ts` (`resolveThreadsTarget`, `saveThreadsLogin`, продление ключей).
- Вход: тот же OAuth Threads. Если основной уже есть и вошли другим аккаунтом — он сохраняется дополнительным; тот же человек обновляет свою запись (дубля нет). Настройки → Каналы связи → Threads: список, «Добавить аккаунт», «Выключить», «Убрать».
- `publishApprovedPost` принимает `threadsTargets` (как `instagramTargets`); исход каждого аккаунта — со своим `destinationKey`. `publishThreadsVideo` теперь отдаёт `graphError` (код Meta).
- Защиты Instagram распространены на Threads через `SOCIAL_VIDEO_STAGGERED_CHANNELS = ["INSTAGRAM","THREADS"]`: сдвиг 90–240 мин между аккаунтами, потолок роликов/аккаунт/сутки, автопауза одного аккаунта (368/190/spam), «Снять паузу». Набор «Arvan» подхватывает аккаунт Threads с «Arvan» в названии/нике; «Royal Home» — основной Threads.
- Снятие поста Threads допаккаунта — ключом этого аккаунта (`socialVideoRemoval.ts`). Ключи дополнительных аккаунтов продлевает тот же шаг cron, что и основной.
- Экран «Свободные ролики» не менялся по сути: выбор аккаунтов универсальный; предупреждение о сдвиге теперь называет сеть.
- Мастер «Подключить Meta» (Настройки → Каналы связи): 4 шага простыми словами + «Проверить» (`GET /settings/meta-eternal/connect-check`, право `settings.manage`): только чтение — Instagram (остаток публикаций), Страница Facebook, Threads (`/me`, срок ключа, пауза), адрес CRM. Ошибки Meta переводятся человеческой фразой (190 / 368 / права), ключи на экран не попадают. Вход и ключи — прежние блоки («Войти через Facebook», вечный ключ), мастер их не дублирует.

## Все потоки публикации (аудит)
Все публикации идут через один блок Threads в `socialPublish.ts::publishApprovedPost` (вызывают: `socialVideoPosts` свободные ролики, `videoHandoff` ролики объектов/монтажёра, `routes/properties/videos.ts` ручная публикация объекта, повторы `jobs/socialPublishRetry.ts` и `tiktokPublishRetry.ts`) — путь один. Защиты сдвига/потолка/паузы живут только в свободных роликах.

## Вопросы владельцу
- Ролики объектов и монтажёра публикуют в основной Instagram/Threads без потолка и автопаузы. Нужны ли им те же защиты (`videoHandoff.ts`)? Без решения не менял.

## Не делали
Facebook/YouTube/TikTok мультиаккаунт — у них по-прежнему один аккаунт из Настроек. Фото-посты в Threads (их нет и в Instagram-публикаторе Threads).

## Тесты
`apps/api/tests/social-video-threads-accounts.test.ts`.

## Остаток (передача в новый чат)
Сделано и проверено: сборка API, тесты `social-video-threads-accounts` (6) + `social-video-safe-publish` (24) зелёные на portable Postgres (база rh_threads_stage2).
Осталось: результат `build:web` не просмотрен; `npm run map` + `map:check`; `npm run gen:typeset` не нужен; `npm run precheck`; `test:web`; кадры ПК/телефон блока Threads и мастера (SendUserFile); ревью агентом architect; push + черновой PR; запись в docs/JOURNAL.md и docs/TASKS.md; тест на `plainMetaError`/`runMetaConnectCheck`; ship — только из основной папки/своего worktree.
