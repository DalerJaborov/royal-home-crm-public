import { customerPropertyFactKindSchema, type CustomerPropertyFactKind } from "@royal-home/shared";
import { customerPropertyUrl } from "./customerPropertyUrls.js";
import { PER_SQM_SOURCE } from "./customerPropertyPerSqm.js";
import { PROPERTY_OBJECT_STEM } from "../ai/propertyObjectWord.js";
import { BW, EW } from "../ai/wordBoundary.js";
import { OBJECT_CODE_NUMBER_SOURCE, WEAK_PROPERTY_NUMBER_SOURCE, schemelessPropertyUrls, stripSchemelessPropertyUrls } from "./customerPropertyReferenceText.js";

const words = (alternatives: string) => new RegExp(`(?<![\\p{L}\\p{N}])(?:${alternatives})(?![\\p{L}\\p{N}])`, "giu");
const PRICE = words("цен[ауеы]|стоимость|стоит|стоят|нархшчансумай|нарх(?:ашон|аша|аш|ша|ш|и)?|чандпул|чансумай|чандсумай|чанд\\s+(?:сомонӣ|сомони|сум)");
// "район" alone is a location question about the object already shown ("а район?"); a district inside a search wording stays with the search.
const ADDRESS = words("адрес(?:а|у|е)?|расположен[аы]?|находится|находятся|где|куҷо(?:ст|ай)?|кучо(?:ст|ай)?|район(?:а|е|у|ом)?|микрорайон(?:е|а)?|ноҳия(?:и|аш|ро)?|ноҳияаш|ноҳияи");
const BUILDER = words("застройщик(?:а|у|е)?|строит|сохтмонч[ӣи]|ширкати\\s+сохтмон[ӣи]|к[ӣи]\\s+сохтааст");
const CHARACTERISTICS = words("площад[ьию]|этаж(?:е|а|ей|ность)?|комнат(?:а|ы|у)?|ремонт(?:ом|а)?|состояние|характеристик(?:и|а)|планировк(?:а|и)|масо[ҳх]ат(?:аш|и)?|ош[ёе]на(?:аш|и)?|таъмир(?:аш)?|[ҳх]у[ҷч]ра(?:г[ӣи]|аш)?");
const AVAILABILITY = words("ещ[её]\\s+есть|не\\s+продан(?:а|о|ы)?|доступ(?:ен|на|но|ны)|актуальн(?:а|о|ы)?|в\\s+наличии|[ҳх]оло\\s+(?:[ҳх]ам\\s+)?[ҳх]аст");
const DETAILS = words("подробнее|подробности|детали|маълумоти\\s+бештар|маълумот|муфассал");
const COURTESY = words("здравствуйте|здравствуй|привет|добрый\\s+(?:день|вечер)|доброе\\s+утро|салом(?:ат)?|ассалому\\s+алейкум|пожалуйста|лутфан|спасибо|рахмат|раҳмат");
// Only neutral framing is removable. Actions, negation, contact numbers, dates,
// budgets and unfamiliar words remain and send the turn to the existing path.
const FRAMING = words("а|и|или|но|да|ну|это|этот|эта|эту|этой|этом|этого|тот|та|ту|той|того|там|тут|в|во|на|по|о|об|у|для|мне|пожалуй|можно|ли|узнать|уточнить|скажите|подскажите|сообщите|расскажите|какая|какой|какие|какую|каком|кто|сколько|нужна|нужен|нужны|интересует|интересуют|квартир[аыуе]|дом(?:а|у|е)?|участ(?:ок|ка|ке)|объект(?:а|у|е|ом|ы|ов)?|ин|ҳамин|ҳамон|хона(?:и|ро)?|квартира(?:и|ро)?|объект(?:и|ро)?|дар|аз|ба|ва|ё|чанд|чӣ|чи|аст|ҳаст|мумкин|мешавад|метавонам|гирифта|донистан|гуед|гӯед|фаҳмам|кадом(?:е|аш)?");

/**
 * Deliberately narrow fast path, not a general intent classifier. Every word
 * must be a known fact question or neutral framing. Mixed requests stay with
 * the existing qualifier so this renderer cannot consume a requested action.
 * Evidence/permissions/offerability are resolved separately by server code.
 */
export function classifyCustomerPropertyFactIntent(text: string, options: { hasPropertyContext?: boolean } = {}): CustomerPropertyFactKind[] | null {
  if (!text || text.length > 600) return null;
  // The cost of renovation is not the property's asking price.
  if (/(?:стоит|стоимость|цена)\s+(?:на\s+)?ремонт|нархи\s+таъмир/iu.test(text)) return null;
  // NFKC turns № into the letters "No", losing the public-selector marker.
  let rest = text.replace(/№/g, "#").normalize("NFKC").toLowerCase();
  let unsupportedUrl = false;
  let explicitProperty = false;
  const readUrl = (raw: string) => {
    const parsed = customerPropertyUrl(raw.replace(/[),.;!?]+$/, ""));
    if (parsed.kind === "denied" || parsed.kind === "unsupported") unsupportedUrl = true;
    else if (parsed.kind === "site") explicitProperty = true;
    return " ";
  };
  rest = rest.replace(/https?:\/\/[^\s<>"']+/giu, readUrl);
  // The same link typed without "https://".
  for (const raw of schemelessPropertyUrls(rest)) readUrl(raw);
  rest = stripSchemelessPropertyUrls(rest);
  // A contact, vacancy or arbitrary URL may carry the actual requested action.
  if (unsupportedUrl) return null;
  const consumeSelector = () => { explicitProperty = true; return " "; };
  rest = rest.replace(words(`${PROPERTY_OBJECT_STEM}(?:а|у|е|ом|ы|ов|и|ро)?\\s*[№#]?\\s*[1-9]\\d{0,8}`), consumeSelector);
  rest = rest.replace(/(?<![\p{L}\p{N}])[№#]\s*[1-9]\d{0,8}(?!\d)/gu, consumeSelector);
  rest = rest.replace(new RegExp(WEAK_PROPERTY_NUMBER_SOURCE, "giu"), consumeSelector);
  rest = rest.replace(new RegExp(OBJECT_CODE_NUMBER_SOURCE, "giu"), consumeSelector);
  const found = new Set<CustomerPropertyFactKind>();
  const consume = (pattern: RegExp, kinds: CustomerPropertyFactKind[]) => {
    rest = rest.replace(pattern, () => {
      for (const kind of kinds) found.add(kind);
      return " ";
    });
  };
  consume(PRICE, ["price"]);
  // Price per square metre is a price question; the renderer derives it from price and area.
  consume(words(PER_SQM_SOURCE), ["price"]);
  consume(ADDRESS, ["address"]);
  consume(BUILDER, ["builder"]);
  consume(CHARACTERISTICS, ["characteristics"]);
  consume(AVAILABILITY, ["availability"]);
  // A generic ad opener may concern a vacancy or service. It only implies
  // property facts when a subject is established independently of its wording.
  consume(DETAILS, options.hasPropertyContext || explicitProperty ? ["price", "address"] : []);
  rest = rest.replace(COURTESY, " ").replace(FRAMING, " ").replace(words("фаҳмем|фахмем|бо|без|с"), " ")
    .replace(/[.,!?;:…()[\]{}"'«»—–-]/gu, " ").trim();
  if (rest || !found.size) return null;
  return customerPropertyFactKindSchema.options.filter((kind) => found.has(kind));
}

/**
 * ВОПРОС ОБ ОБЪЕКТЕ ПОД ПОСТОМ — ОДНА ДВЕРЬ (охота 22.12.2026, 27 случаев за 10 дней: на «Салом», молитву, шутку,
 * «Старый дом🤦», «Ай потолог об намечака» уходила карточка «цена, этаж, Бале, ҳоло дастрас аст»).
 *
 * Узкий разбор выше молчит (null), если в тексте есть хоть одно незнакомое слово: «Сино да кучоай ва чанд сум»,
 * «Хамияхушру фахмоне сино куохай». Тогда список спрошенного был пуст, и показчик выводил ВСЕ виды фактов, какие
 * выбрала модель. Теперь пусто = «об объекте не спросили»: показчик под постом факты объекта не печатает вовсе
 * (`ai/customerAgentRenderer.ts`), а здесь ищутся слова самого вопроса — цена, где, этаж/комнаты, продан ли,
 * застройщик — среди любых других слов. Оценка цены («қимат», «дорого», «бехад кимат») вопросом о цене не считается.
 * Читают ядро комментариев (lib/customerPublicAgentTurn.ts) и комментарии YouTube на ядре (lib/customerChannelCore.ts).
 */
const LOOSE = (source: string) => new RegExp(`${BW}(?:${source})${EW}`, "iu");
const LOOSE_PRICE = LOOSE(`цен[аеуы]|ценник|стоимост\\p{L}*|стоит|стоят|почем|почём|нарх\\p{L}*|нарҳ\\p{L}*|чанпул|чандпул` +
  `|дешевл\\p{L}*|дешевш\\p{L}*|арзон\\p{L}*|чансум\\p{L}*|чандсум\\p{L}*|чанд(?:\\s+(?:пул|сум|сомон\\p{L}*|доллар\\p{L}*|\\$))|narx\\p{L}*|narh\\p{L}*|narkh\\p{L}*`);
// «Чанд?», «Сколько за неё?» — вопрос о цене; «чанд ошёна», «сколько комнат» — о характеристиках, цену не добавляют.
const LOOSE_COUNT = LOOSE(`чанд|сколько|скока|chand|skolko`);
const COUNT_BEFORE_CHARACTERISTIC = new RegExp(`${BW}(?:чанд|сколько|скока|chand|skolko)\\s+(?:\\p{L}+\\s+)?(?:этаж|комнат|площад|квадрат|метр|ош[её]н|ҳуҷра|хучра|хуҷра|хонага|сот[иы])`, "iu");
const LOOSE_ADDRESS = LOOSE(`где|адрес\\p{L}*|район\\p{L}*|ориентир\\p{L}*|расположен\\p{L}*|находит\\p{L}*|куҷо\\p{L}*|кучо\\p{L}*|куо\\p{L}*` +
  `|кичо\\p{L}*|киҷо\\p{L}*|гичо\\p{L}*|кисм\\p{L}*|сурога\\p{L}*|суроға\\p{L}*|мавзе\\p{L}*|ма[хҳ]ал+\\p{L}*|ноҳия\\p{L}*|нохия\\p{L}*|kucho|kuja|kujo|gicho|adres`);
const LOOSE_CHARACTERISTICS = LOOSE(`этаж\\p{L}*|комнат\\p{L}*|площад\\p{L}*|квадрат\\p{L}*|метр\\p{L}*|ремонт\\p{L}*|планировк\\p{L}*` +
  `|ош[её]н\\p{L}*|ҳуҷра\\p{L}*|хучра\\p{L}*|хуҷра\\p{L}*|хонага\\p{L}*|масоҳат\\p{L}*|масохат\\p{L}*|таъмир\\p{L}*|сот[иы][хкқ]\\p{L}*|санузел|ҳаммом\\p{L}*|хаммом\\p{L}*`);
const LOOSE_AVAILABILITY = LOOSE(`продан\\p{L}*|актуальн\\p{L}*|в\\s+наличии|ещ[её]\\s+есть|есть\\s+ещ[её]|фур[уӯ]хта(?:\\s+шуд\\p{L}*)?|доступ\\p{L}*|дастрас\\p{L}*`);
const LOOSE_BUILDER = LOOSE(`застройщик\\p{L}*|сохтмонч\\p{L}*`);
// «Есть?», «Хаст?», «Хона хануз хаст?» — свободна ли (ревью 23.12.2026).
const LOOSE_STILL_THERE = /^\s*(?:(?:хона|квартира|ин|эта|она)\s+)?(?:(?:хан[уӯ]з|ҳан[уӯ]з|ҳоло|холо|ещ[её]|пока)\s+)?(?:хаст|ҳаст|есть)\s*[?!.]*\s*$/iu;
// Интерес к объекту поста без названного вида (ревью 23.12.2026: «Интересует», «Хочу эту квартиру», «Мехарам», «Маълумот
// дихед», «Подробнее») — ответ нужен: цена, адрес, характеристики, как отвечали до двери «только спрошенное».
const LOOSE_INTEREST = LOOSE(`интересует|интересно|хочу\\s+(?:эту|этот|её|ее|его|такую|такой|купить|посмотреть)|подробн\\p{L}*|детали|инфо\\p{L}*` +
  `|мехарам|мехарем|харидан\\s+мехо[хҳ]\\p{L}*|маълумот\\p{L}*|малумот\\p{L}*|муфассал\\p{L}*|тафсил\\p{L}*|batafsil|malumot`);
// «Хуб хона, нархаш баланд», «Дорого» — оценка цены, а не вопрос (ревью 23.12.2026): без вопроса цену не добавляем.
const PRICE_JUDGEMENT = LOOSE(`баланд|гарон|қимат|кимат|qimmat|дорог\\p{L}*|дорогов\\p{L}*`);
const PRICE_QUESTION_MARK = /[?؟]|(?:^|[^\p{L}])(?:чанд|сколько|скока|почем|почём|какая|какой|кадом|чи\s*қадар|чӣ\s*қадар|chand)(?=$|[^\p{L}])/iu;
export function customerPublicRequestedFacts(text: string, options: { hasPropertyContext?: boolean } = {}): CustomerPropertyFactKind[] {
  const strict = classifyCustomerPropertyFactIntent(text, options);
  if (strict) return strict;
  if (!text || text.length > 600) return [];
  const own = text.normalize("NFKC").replace(/@[\p{L}\p{N}_.-]+/gu, " ");
  const found = new Set<CustomerPropertyFactKind>();
  const characteristics = LOOSE_CHARACTERISTICS.test(own);
  const priceJudgedOnly = PRICE_JUDGEMENT.test(own) && !PRICE_QUESTION_MARK.test(own);
  // «Продается 3 комн 5 этаж сколько» — «сколько» без слова характеристики СРАЗУ после — вопрос о цене (ревью 23.12.2026);
  // «сколько комнат», «чанд ошёна» — о характеристиках.
  const countAsksPrice = LOOSE_COUNT.test(own) && (!characteristics || !COUNT_BEFORE_CHARACTERISTIC.test(own));
  if ((LOOSE_PRICE.test(own) || countAsksPrice) && !priceJudgedOnly) found.add("price");
  if (LOOSE_ADDRESS.test(own)) found.add("address");
  if (characteristics) found.add("characteristics");
  if (LOOSE_AVAILABILITY.test(own)) found.add("availability");
  if (LOOSE_BUILDER.test(own)) found.add("builder");
  if (LOOSE_STILL_THERE.test(own)) found.add("availability");
  if (found.size === 0 && LOOSE_INTEREST.test(own)) for (const kind of ["price", "address", "characteristics"] as const) found.add(kind);
  return customerPropertyFactKindSchema.options.filter((kind) => found.has(kind));
}
