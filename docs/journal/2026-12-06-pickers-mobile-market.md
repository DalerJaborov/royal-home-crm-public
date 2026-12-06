# 06.12.2026 — «Рынок» на телефоне агента и родные списки выбора → RoyalPicker

- Что изменилось:
  - Карточка клиента на телефоне (`MobileClientCard`): блок «С площадок» вынесен из «Коротко» в отдельный раздел «Рынок» (как вкладка `?tab=market` на ПК, PR #584), тот же `MarketBuyerListings`. `?tab=market` на телефоне прокручивает к разделу (`openMarketOnMount`). Не-покупателю и непринятой заявке раздела нет (как на ПК: пусто/закрыто).
  - Новый `components/look/shell/RoyalSelect.tsx`: `<option>` как были, `onChange(value)`, `name` (скрытое поле для FormData), `required`, `disabled`, `buttonProps`. Внутри — `RoyalPicker` (у него добавлен `disabled` у варианта). Правило `.ry-picker-field` в `theme-look-royal.css` — поле на всю ширину для форм на страницах.
  - Родные `<select>` в pages/*, mobile/*, PropertyFormModal, настройках, финансах, безопасности и т.д. заменены на `RoyalSelect` (43 файла). Исключения (причины) — в `lib/__tests__/noNativeSelect.test.ts`: `FormField.tsx` (SelectInput, общий), `ScreenTabs.tsx` (запасная ветка не-royal), `PropertyDetail.tsx` (чужая пачка).
  - `ContactProfilePanel`: вместо «Исправить» → родной список теперь сразу выбор категории (RoyalSelect).
- Почему: бриф redesign-spec §0/§C — родной список серый и чужой в «Новом виде»; на телефоне агента (старая оболочка) вкладки «Рынок» не было.
- Чем проверено: см. отчёт сессии (tsc/eslint/test:web, новые тесты MobileClientCard и noNativeSelect).
- Что осталось: SelectInput (FormField) и PropertyDetail — отдельными пачками; кадры ПК+телефон не сняты; RoyalPicker в окне и Tab — ловушка фокуса уже на main (`useFocusTrap` на шторке списка).

## Дополнение по ревью (тот же день)

- P0 слой: подложка и шторка списка раньше жили на z 40/41 прототипа и открывались ПОД окнами (расход 100, чат телефона 45, окно ориентира 50). Теперь токены `--rh-z-picker-back: 2000` / `--rh-z-picker: 2001` в `theme-look-royal-sheet.css`, у подложки класс `ry-picker-back`. Сторож `lib/__tests__/ryPickerLayer.test.ts` собирает все z-index в src и требует слой выше любого. Проверено на стенде: шторка поверх окна «Новый расход» и поверх настроек.
- P2: `useFocusTrap` не возвращает фокус на кнопку, если выбор сам увёл его на другой элемент (на стенде: «Перейти к параметрам» → фокус на заголовке раздела); корень шторки и подложка гасят click/touch/pointer/keydown (меню «Ещё», свайп переписки не видят выбор); «Рынок» по `?tab=market` следит за ростом ленты (ResizeObserver до первого касания, 5 с) + `scroll-margin-top` под шапку.
- P3: `aria-required` с кнопки убран (проп `required` у RoyalSelect удалён); день недели в `DigestScheduleFields` — локальное состояние, меняется сразу.
- e2e поправлены: clean-shell (категория, `.ry-picker`, настройки), new-look-geometry, claude-money-qa, client-card-workspace. `deal-findable` (`#deal-assign select`) остаётся: это PropertyDetail, нативный select там остаётся (чужая пачка). e2e на стенде не прогнаны: вход по коду упёрся в ограничение числа кодов.
- Не удалось снять: чат телефона с «Куда отправить» (в сиде нет переписок).
