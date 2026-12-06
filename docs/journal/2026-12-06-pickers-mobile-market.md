# 06.12.2026 — «Рынок» на телефоне агента и родные списки выбора → RoyalPicker

- Что изменилось:
  - Карточка клиента на телефоне (`MobileClientCard`): блок «С площадок» вынесен из «Коротко» в отдельный раздел «Рынок» (как вкладка `?tab=market` на ПК, PR #584), тот же `MarketBuyerListings`. `?tab=market` на телефоне прокручивает к разделу (`openMarketOnMount`). Не-покупателю и непринятой заявке раздела нет (как на ПК: пусто/закрыто).
  - Новый `components/look/shell/RoyalSelect.tsx`: `<option>` как были, `onChange(value)`, `name` (скрытое поле для FormData), `required`, `disabled`, `buttonProps`. Внутри — `RoyalPicker` (у него добавлен `disabled` у варианта). Правило `.ry-picker-field` в `theme-look-royal.css` — поле на всю ширину для форм на страницах.
  - Родные `<select>` в pages/*, mobile/*, PropertyFormModal, настройках, финансах, безопасности и т.д. заменены на `RoyalSelect` (43 файла). Исключения (причины) — в `lib/__tests__/noNativeSelect.test.ts`: `FormField.tsx` (SelectInput, общий), `ScreenTabs.tsx` (запасная ветка не-royal), `PropertyDetail.tsx` (чужая пачка).
  - `ContactProfilePanel`: вместо «Исправить» → родной список теперь сразу выбор категории (RoyalSelect).
- Почему: бриф redesign-spec §0/§C — родной список серый и чужой в «Новом виде»; на телефоне агента (старая оболочка) вкладки «Рынок» не было.
- Чем проверено: см. отчёт сессии (tsc/eslint/test:web, новые тесты MobileClientCard и noNativeSelect).
- Что осталось: SelectInput (FormField) и PropertyDetail — отдельными пачками; кадры ПК+телефон не сняты; RoyalPicker в окне и Tab — ловушка фокуса уже на main (`useFocusTrap` на шторке списка).
