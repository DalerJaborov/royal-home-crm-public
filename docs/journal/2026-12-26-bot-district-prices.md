# 26.12.2026. Бот: «какие цены в Сино?» отвечает ценами из каталога

**Случай.** Клиент Instagram спросил «Нархҳои манзил дар ноҳияи Сино чӣ аст?», объект в разговоре неизвестен; бот ответил «Инро аниқ
мутахассиси мо мегӯяд». Корень: у вопроса о ценах была одна полка, «цена этого объекта»; цен района в понимании не было.

**Решение.**
- Вопрос узнаёт код: `ai/operator/turnAsks.ts::operatorDistrictPricesAsk` (русский, таджикский, латиница). Слово цены и жильё; без слова о жилье в предложении не должно остаться ничего, кроме цены и района («какие цены в Сино?»). Без района или с Душанбе нужно множественное число: «сколько стоит квартира?» остаётся вопросом об одном объекте.
- Цены даёт та же дверь (`lib/operatorCatalogAnswer.ts::operatorCatalogFacts`, запрос `prices: true`): тот же подбор и та же проверка цены. Только карточки в сомони: пересчитанные доллары были бы цифрой, которой нет в карточке. Меньше трёх объектов: «от», без «до».
- Вид назван («манзил», «квартиры», «дома», «участки») — только он. Не назван («хонаҳо», «цены в Сино») — жильё; участки и коммерция в эту вилку не входят.
- Порядок хода тот же, что у районов: понимание меняется, только когда каталог назвал цены (`understand.ts::pricesTurn`). Пусто, сбой, выключен `botCatalogAnswerEnabled`: прежний ответ. Следом один вопрос: комнаты, а если названы, то сумма.
- Объект разговора известен (реклама, карточка, память): прежний ответ с его ценой. Продавец, своё жильё, аренда, другой город, Рудаки, комиссия, цена метра, два района сразу: как раньше.
- Пересланный пост не узнан, а вопрос о ценах района: сначала ответ, а не «пришлите номер объекта».
- Фразы `catalog_prices`, `catalog_prices_from` уходят готовыми, без пересказа моделью.
- Общий разбор комнат понимает «2 хонага».

**Пересланная реклама не узнавалась.** `lib/customerPropertyRegistry.ts` искал номер публикации в карточке и журналах постов, но не в
рекламе: у креатива своя публикация, её номер лежит только в `Ad`. Старый путь (`messengers/sharedMedia.ts`) рекламу смотрел. Теперь
ядро, когда свои публикации промолчали, смотрит `Ad` (номер, материалы креатива, код поста), а по ссылке ещё повторы, фото-посты и
подборки. Несколько объектов у объявления: не угадываем. Чужая реклама (`excluded`) не считается. Были ли те самые два случая рекламой, по
коду не доказать: нужен запрос к рабочей базе (сверить номер из `customerPropertyFocus` с `Ad`).

Запрос (только чтение; `ads` не пусто: причина доказана; пусто везде: номера публикации в наших данных нет):

```sql
WITH r AS (
  SELECT left(c."id", 6) AS chat, c."customerPropertyFocus"->>'status' AS status, e->>'kind' AS kind, e->>'reference' AS ref
  FROM "BotConversation" c CROSS JOIN LATERAL jsonb_array_elements(c."customerPropertyFocus"->'evidence') e
  WHERE c."id" LIKE '7cfdcd%' OR c."id" LIKE '435a54%')
SELECT r.*,
  (SELECT string_agg(a."externalId" || ' prop=' || COALESCE(a."propertyId", '-') || ' links=' || (SELECT count(*) FROM "AdProperty" x WHERE x."adId" = a."id") || ' excl=' || a."excluded", '; ')
     FROM "Ad" a WHERE a."mediaId" = r.ref OR a."creativeAssets"::text LIKE '%"' || r.ref || '"%') AS ads,
  (SELECT string_agg(p."shortId"::text, ',') FROM "Property" p WHERE p."publishedPostIds"::text LIKE '%' || r.ref || '%') AS cards,
  (SELECT count(*) FROM "PropertyPhotoPost" WHERE r.ref IN ("mediaId", "secondaryId")) AS photo_posts,
  (SELECT count(*) FROM "PropertySocialRepost" WHERE r.ref IN ("mediaId", "secondaryId")) AS reposts,
  (SELECT count(*) FROM "SocialDigestPost" WHERE r.ref IN ("mediaId", "secondaryId")) AS digests
FROM r;
```

**Голосовое не открылось.** Просьба «напишите текстом» и раньше звучала один раз. Теперь о голосовом знает и сотрудник: строка в заметке
заявки, а после заявки пометка в карточку.

**Проверка.** `tests/bot-operator-district-prices-26-12.test.ts` (на прежнем коде красные 19), `tests/customer-shared-ad-26-12-postgres.test.ts`.
