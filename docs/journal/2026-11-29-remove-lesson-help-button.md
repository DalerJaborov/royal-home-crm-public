# 29.11.2026 — убрана кнопка «?» из шапки (уроки по экрану)

**Что:** удалены `components/lessons/LessonHelpButton.tsx`, её вызовы в `Topbar.tsx` и `look/shell/RoyalTopbarRow.tsx`, таблица `LESSONS_BY_ROUTE`/`lessonNumbersForPath` в `lib/lessons.ts`, их тесты и исключение в `loadErrorGuard.test.ts`.
**Почему:** решение владельца 29.11: «мне не нравится кнопка вопросительный знак в шапке. Удали его». Вкладка «Уроки», плеер и строка новичка на главной остаются.
**Проверено:** облачный precheck и тесты в `npm run ship`.
