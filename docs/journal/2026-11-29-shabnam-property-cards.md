# 2026-11-29: Шабнам присылает объекты карточками

Ветка `feat/shabnam-property-cards-29-11`. Просьба владельца 29.11: «длинный текстовый список как из 95-го года, нужны красивые карточки».

**Что изменилось.** Подпись карточки вынесена в один модуль `telegram/assistantPropertyCardText.ts` (`renderPropertyCard`, вид `album` без изменений и новый `card`). `sendStaffPropertyCard` умеет вид `card`: одно сообщение с фото, подписью и кнопками «Открыть», «Клиенту», агент объекта. `assistantPropertyPages.ts`: результаты `find_properties_by_place` (в них добавлен `id`) тоже становятся карточками; остаток выдачи хранится в очереди страницы; общая кнопка «Ещё N» одним сообщением (callback `shp:more:ru|tg`, только личка, `handlePropertyMoreCallback`). Рубильник `shabnamPropertyCardsEnabled`, число за раз `Settings.shabnamPropertyCardsCount`, миграция `20261130090000`.

**Почему.** Список текстом нечитаем, альбом не даёт кнопок; отдельные карточки дают кнопки и по-человечески читаются.

**Телефон собственника.** Не показывается нигде (правило владельца 29.11): в выборке нет `ownerContact`, нет кнопки звонка, номера из свободного текста вырезаются (`stripPhoneRuns`). Права на номер остаются там же: `lib/ownerContact.ts`.

**Проверено.** `tsc` api чисто; новый `shabnam-property-cards-29-11.test.ts` (18 тестов) и соседи (`assistant-staff-property-card`, `assistant-telegram`, `assistant-group-callback-gate`, `assistant-staff-rights`, `ai-assistant-*`, `automation-switches`) зелёные. В тестах `assistant-telegram` и `assistant-group-callback-gate` обновлены ожидания под шестой аргумент и новую функцию. Полный `test:api`, `precheck`, e2e и живой прогон в Telegram НЕ делались.

**Осталось.** Мини-приложение с галереей (нужна страница на сайте), экран «Карточек за раз», живая проверка в Telegram.
