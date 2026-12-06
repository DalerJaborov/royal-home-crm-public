# 06.12.2026 — Шапка и боковое меню как матовое стекло, общий облик окон, выбор списком вместо родного select

- Что изменилось:
  - Пачка B. Новый файл `apps/web/src/theme-look-royal-glass.css`: шапка и боковое меню — матовое стекло (день и ночь). Стекло рисуют только `::before` шапки и `::before` оболочки: `backdrop-filter` на самом элементе унёс бы fixed-бренд и меню внутрь шапки. Запасные режимы: браузер без поддержки, `prefers-reduced-transparency`, тумблер «Эффект стекла» (`fx-no-glass`), `prefers-contrast: more`. Умолчание тумблера выключено ещё и при `deviceMemory <= 4` (`store/uiPrefs.ts`). ПК: шапка-островок и отдельная панель меню; телефон и планшет: шапка во всю ширину, рейка планшета того же материала.
  - У свёрнутого «Ещё» вместо суммы «99+» точка `.ry-nav-dot` с подписью для чтения с экрана (`NavItem.badgeSources` в `lib/navigation.ts`, `NavDot` в `CleanShell.tsx`).
  - В `theme-look-royal.css` комментарий «никакого backdrop-filter» заменён ссылкой на решение 06.12.2026.
  - Пачка C. Новый `apps/web/src/theme-look-royal-sheet.css`: общий облик окон `Rh2Sheet` без привязки к разделу (радиус, поля 48 px, подписи, ошибка, кнопки футера). Раньше окна вне разделов с правилами (главная, «+» в шапке, «Быстрые действия») рисовал старый прототип.
  - Родной `<select>` заменён на `RoyalPicker` в окнах (около 40 штук в 20 файлах: клиент, взаимодействие, передача, вакансии, финансы, подбор, расследования и др.). `RoyalPicker` получил `disabled`, `buttonProps`, а Esc и Tab внутри окна не конфликтуют с обработчиками окна.
- Почему: решение владельца 06.12.2026 (стекло хочет; «Новый клиент» открывался серыми полями и родным select).
- Чем проверено: сторожа `shellGlass.test.ts`, `royalSheetGlobal.test.ts`, `uiPrefsGlassDefault.test.ts`, `theme-look-royal.test.ts`; тесты `RoyalPicker`, `MatchPanel`, `ClaudeFounders`, `vacanciesResumeRendering`, `navigation`; сборка, lint, `gen:typeset`, `audit:typeset`, `map`, `precheck` (коды в описании PR). Кадры и e2e не гонялись.
- Что осталось: кадры ПК/телефон обе темы; e2e (`one-shell`, `client-card-workspace` обновлены, не запускались); select в страничных экранах и окнах со своим оверлеем (`RecurringSection`, `ClientChatPanel`, `ClaudeExpenseTable`, `PropertyFormModal`, `ClaudeExpenseSheet`, `mobile/*`); чистка дублей общих правил в файлах разделов отдельным коммитом; `PropertyDetail`, `ClientDetail`, `MarketBlock`, `SiteChanges`, `Dashboard`, Рынок не трогались по условию задачи.

## Свод с уборкой карточек (06.12.2026)

После слияния с `feat/crm-cleanup-cards-06-12` `audit:look` краснел на `theme-look-royal-glass.css`
(13 литералов: цвета и тени стекла, радиусы 20 и 24). Цвета и тень материала стекла перенесены токенами в
`theme-look-royal.css` (день и ночь), радиусы шапки и панели меню: `var(--rh-r-lg)` (шапка-островок 20 -> 24 px,
шкала радиусов закрытая: sm/md/lg/full). Тест `shellGlass.test.ts` читает токены из файла токенов.
