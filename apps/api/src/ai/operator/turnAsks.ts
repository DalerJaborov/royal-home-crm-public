/**
 * ЧТО КЛИЕНТ СПРОСИЛ ИЛИ ПОПРОСИЛ В ЭТОМ ХОДЕ — СИГНАЛЫ КОДА ПОВЕРХ МОДЕЛИ (живые случаи 24.12.2026).
 *
 * Instagram, клиент с рекламы: «Можете что-нибудь порекомендовать за 400 000», «Аа можно сначала узнать есть ли у вас за
 * 400 000 / Потом номера», «Я вам номера другого человека отдам, который хочет дом купить» — бот трижды отвечал просьбой
 * номера и «Понял, спасибо». Второй: «Шумо.дом.созен» («вы строите дома?») — тот же вопрос «купить или продать?». Причина —
 * класс, а не две фразы: у понимания не было этих вопросов, а у решения не было правила «на вопрос сначала ответ».
 *
 * Здесь только чтение слов клиента (без базы): вопрос к каталогу и что именно в нём названо, «сначала ответ, потом номер»,
 * номер другого человека, «вы строите / чем занимаетесь». Текст — уже свёрнутый (ai/customerAgentRole.ts::foldCustomerText:
 * ҳ→х, қ→к, ӯ→у, точки и запятые между словами — пробел, поэтому «Шумо.дом.созен» читается как «шумо дом созен»).
 */
import { BW, EW, TAIL } from "../wordBoundary.js";
import { customerRentOnlyWords, customerSellerOrJobWords, readBuyerNeeds } from "../customerBuyerNeeds.js";
import { officialDistrictsIn } from "../../lib/searchPlace.js";
import type { OperatorCatalogQuery } from "./types.js";
import { extractAllPhones } from "../../lib/shared/phoneText.js";
import { findPhoneSpans } from "../../lib/phoneTextMask.js";
import { customerRoleSignals, foldCustomerText, foldCustomerTextForRole } from "../customerAgentRole.js";

/** Бюджет без валюты от этой суммы — сомони (квартира в Душанбе за 400 000 долларов — не наш рынок); ниже — неясно. */
export const OPERATOR_BUDGET_TJS_FROM = 150_000;

const HOUSE = `(?:хона${TAIL}|хонахо${TAIL}|хавли${TAIL}|квартир${TAIL}|дом${TAIL}|домик${TAIL}|вариант${TAIL}|объект${TAIL}|участ${TAIL}|замин${TAIL}|двушк${TAIL}|однушк${TAIL}|тр[её]шк${TAIL}|комнатн${TAIL}|хучраг${TAIL}|хонаг${TAIL})`;
/** Просьба назвать или подобрать варианты (русский). */
const CATALOG_ASK_RU = new RegExp([
  `${BW}есть\\s+ли${EW}`,
  `${BW}(?:что|чего)\\s+(?:у\\s+вас\\s+)?(?:есть|имеется|можете\\s+предлож${TAIL}|предлож${TAIL})${EW}`,
  `${BW}(?:что|чего)\\s*(?:нибудь|то)${EW}`,
  `${BW}(?:порекоменд${TAIL}|посовету${TAIL}|посоветовать|предложите|подбер[иеё]${TAIL}|подобрать)${EW}`,
  `${BW}есть\\s+(?:у\\s+вас\\s+)?(?:\\d+\\s*(?:х\\s+)?)?${HOUSE}`,
  `${BW}(?:какие|что\\s+за)\\s+(?:у\\s+вас\\s+)?(?:есть\\s+)?${HOUSE}`,
  `${BW}${HOUSE}\\s+(?:\\S+\\s+){0,3}?(?:есть|имеются|имеется|бывают)${EW}`,
].join("|"), "u");
/** То же по-таджикски (свёрнуто): «хона доред?», «хастми», «чӣ хел хона ҳаст», «хонаи орзу», «пешниҳод кунед». */
const CATALOG_ASK_TG = new RegExp([
  `${BW}${HOUSE}\\s+(?:\\S+\\s+){0,4}?(?:доред|дорен|дорет|хаст(?:ми|мин|ай|ед)?|хозир\\s+аст|мешавад|мешад|меёбад)${EW}`,
  `${BW}хаст\\s*ми${EW}`, `${BW}хастмин?${EW}`,
  `${BW}(?:чи|чй|кадом|кандай|кани)\\s+(?:хел\\s+|гуна\\s+)?${HOUSE}\\s+(?:\\S+\\s+)?(?:хаст|хозир|дорен|доред)`,
  `${BW}хонаи\\s+орзу${EW}`,
  `${BW}(?:пешниход|маслихат)\\s+(?:кун|дих|дод)${TAIL}`,
].join("|"), "u");
/** Своё жильё и конкретный объект разговора — не вопрос к каталогу («эта квартира ещё продаётся?», «у меня есть дом»). */
const NOT_CATALOG = new RegExp(`${BW}(?:эт(?:а|от|у|ой|ом|и)|ин|хамин|хамон|у\\s+меня\\s+есть|хонаи\\s+ман|ссылк${TAIL})${EW}|№|#\\d|` +
  // Вопрос о свойстве жилья («есть ли парковка», «рассрочка есть?») — не о том, что есть в продаже.
  `${BW}(?:парковк${TAIL}|лифт${TAIL}|документ${TAIL}|техпаспорт${TAIL}|рассроч${TAIL}|ипотек${TAIL}|кредит${TAIL}|скидк${TAIL}|фото${TAIL}|видео${TAIL}|адрес${TAIL}|` +
  `газ${EW}|отоплен${TAIL}|охран${TAIL}|насия${TAIL}|аксхо${TAIL}|сурог${TAIL}|хуччат${TAIL})`, "u");
const HOUSE_RE = new RegExp(`${BW}${HOUSE}`, "u");
const QUESTIONISH = /[?؟]|(?:^|\s)(?:ли|ми|хаст|хастми|доред|дорен|можно|мумкин)(?=\s|$)/u;

/**
 * РАЙОНЫ НАЛИЧИЯ (живой случай 25.12.2026, WhatsApp: «в каком районе города у вас есть» получил «работаем в Душанбе»).
 * Вопрос о том, ГДЕ ЕСТЬ объекты, а не где работаем, не где офис и не где эта квартира. Читаем по предложениям («Квартира ещё
 * есть? В каком районе?» — об объекте), в свёрнутом алфавите, латиницу тоже.
 *  · «какой район / кадом ноҳия / где / куҷо» + «есть у вас / доред / продаёте» — районы наличия всегда;
 *  · «какие районы», «где квартиры», «хонаҳо дар куҷо» (множественное) — тоже;
 *  · «дар кадом ноҳия ҳаст?» — «есть» или «находится»: `loose`, при известном объекте разговора это вопрос о нём.
 */
const WHERE_HAVE = `(?:где|кучо(?:ба|да|хо|хоба|ю|я|й)?|(?:кадом|кодом|кадум|кудом|кай|чи)(?:\\s+хел)?\\s+(?:нохи|район|раион|раен|махал|тараф|чой|чо(?!\\p{L}))${TAIL}|` +
  `как(?:ой|ом|ие|их)\\s+(?:\\S+\\s+){0,2}?(?:район|раион|раен|част|сторон|мест)${TAIL}|район${TAIL}\\s+(?:\\S+\\s+){0,2}?какие)`;
const DISTRICTS_WHERE = new RegExp(`${BW}${WHERE_HAVE}${EW}`, "u");
const DISTRICTS_PLURAL = new RegExp(`${BW}(?:как(?:ие|их)\\s+(?:\\S+\\s+){0,2}?район${TAIL}|район${TAIL}\\s+(?:\\S+\\s+){0,2}?какие|` +
  `(?:кадом|кодом|кадум|кудом)\\s+(?:нохияхо|районхо|махаллахо|тарафхо|чойхо|чохо)${TAIL})${EW}`, "u");
const HOUSES_PLURAL = new RegExp(`${BW}(?:квартиры|дома|объекты|варианты|участки|новостройки|(?:хона|хавли|квартира|вариант|объект|замин)хо${TAIL})${EW}`, "u");
const HAVE_OURS = new RegExp(`${BW}(?:есть|имеются|имеется|бывают|прода[ие]те|предлагаете|доред|дорен|дорет|мефурушед|мефурушен|фурушед)${EW}`, "u");
const HAVE_LOOSE = new RegExp(`${BW}(?:хаст(?:ми|мин|ай|анд)?|хай)${EW}`, "u");
const NOT_DISTRICTS = new RegExp(`${BW}(?:работа${TAIL}|обслужива${TAIL}|офис${TAIL}|филиал${TAIL}|агенты|агентов|агентхо|сотрудник${TAIL}|ваканс${TAIL}|кор|находит${TAIL}|` +
  `стро[ия]т${TAIL}|школ${TAIL}|садик${TAIL}|мактаб${TAIL}|богча${TAIL}|дешев${TAIL}|лучш${TAIL}|арзон${TAIL}|бехтар${TAIL}|(?:квартира|дом|вариант|объект)\\s+еще\\s+есть|актуальн${TAIL}|` +
  `рудаки|рудак${TAIL}|мой|моя|мою)${EW}`, "u");
export function operatorDistrictsAsk(own: string): "sure" | "loose" | null {
  let loose = false;
  for (const clause of own.split(/[.!?؟;\n]+/u)) {
    for (const folded of new Set([foldCustomerText(clause), foldCustomerTextForRole(clause)])) {
      if (!DISTRICTS_WHERE.test(folded) || NOT_DISTRICTS.test(folded) || NOT_CATALOG.test(folded)) continue;
      if (HAVE_OURS.test(folded) || DISTRICTS_PLURAL.test(folded) || HOUSES_PLURAL.test(folded)) {
        // «Где есть?» без слова о жилье и о районе — не о наличии.
        if (!/(?:где|кучо)/u.test(folded) || HOUSE_RE.test(folded) || /(?:район|раион|раен|нохи)/u.test(folded)) return "sure";
      } else if (HAVE_LOOSE.test(folded)) loose = true;
    }
  }
  return loose ? "loose" : null;
}

/**
 * ЦЕНЫ РАЙОНА ИЛИ ГОРОДА (живой случай 26.12.2026, Instagram: «Нархҳои манзил дар ноҳияи Сино чӣ аст?» получил «скажет специалист»).
 * Вопрос о ценах вообще, а не об одном объекте. Читаем строго: слово цены («чанд» — только «чанд пул / чанд аст» и в конце, иначе
 * это «сколько хон, сколько этажей») и либо жильё с районом, либо в предложении больше ничего нет
 * («Какие цены в Сино?»), поэтому «сколько стоит ремонт в Сино» и «ваши услуги» сюда не попадают.
 *  · район назван — достаточно и «квартира» в единственном числе;
 *  · места нет или назван Душанбе — только множественное («цены на квартиры», «нархи хонаҳо»): «сколько стоит квартира?» — об одной;
 *  · другое место, два района сразу, сумма, «есть у вас / доред» — прежний путь.
 */
const PRICES_WORD = new RegExp(`${BW}(?:цен(?:а|у|ы|е|ам|ах)?|(?<!не\\s)стоит(?!\\s+ли)|стоят|стоимост${TAIL}|почем|нарх(?!ам|ат)${TAIL}|(?:ба\\s+)?чанд(?=\\s*(?:пул|сомон|доллар|аст|мешав|мешад|$))(?:\\s*пул${TAIL})?)${EW}`, "u");
const PRICES_HOUSE = new RegExp(`${BW}(?:квартир${TAIL}|дом(?:а|ов|ик${TAIL})?|хона(?!м|т|ш)${TAIL}|хавли${TAIL}|манзил(?!ам|ат)${TAIL}|участ(?:ок|ка|ки|ков)|замин${TAIL}|новостро${TAIL}|` +
  `жиль[ея]|недвижимост${TAIL}|двушк${TAIL}|однушк${TAIL}|тр[её]шк${TAIL}|вариант${TAIL}|объект(?:ы|ов|хо${TAIL})|офис(?:ы|ов|хо${TAIL})|магазин(?:ы|ов|хо${TAIL}))${EW}`, "u");
const PRICES_PLURAL = new RegExp(`${BW}(?:квартир(?:ы|й|ам|ах)?|дома|домов|жиль[ея]|недвижимост${TAIL}|участки|участков|новостройк[иа]${TAIL}|новостроек|двушки|однушки|трешки|(?:хона|хавли|квартира|манзил|замин)хо${TAIL})${EW}`, "u");
const PRICES_DISTRICT = new RegExp(`${BW}(?:син(?:о|ою|е|ой|ого|оги|ои)|фирдавс${TAIL}|ш[оа]хманс[уо]р${TAIL}|(?:исмоил${TAIL}|и)\\s+сомони${TAIL})${EW}`, "gu");
/** Слова, с которыми «цены в Сино» остаётся вопросом только о ценах. */
const PRICES_FILLER = new RegExp(`${BW}(?:как(?:ие|ая|ова|овы|ой)|сколь?ко|скажите|подскажите|напишите|пожалуйста|можно|узнать|а|и|у|вас|в|на|по|там|сейчас|примерно|район(?:е|а|у|и)?|нохия(?:и|аш)?|дар|аз|` +
  `\\d|комнатн${TAIL}|хучраг${TAIL}|хонаг${TAIL}|душанб${TAIL}|шахр${TAIL}|город${TAIL}|чи|чй|чист|аст|хаст|чихел|хел|хели|кадом|хозир|холо|гуед|салом|ассалому?|алейкум|алайкум|здравствуйте|добрый|день|вечер|шумо|сомони|пул)${EW}`, "gu");
/** Не «какие цены», а другое: услуги, метр, ремонт, торг, рост цен, своё жильё, наличие. */
const NOT_PRICES = new RegExp(`${BW}(?:почему|чаро|торг${TAIL}|савдо|договорн${TAIL}|скидк${TAIL}|вырас${TAIL}|раст[уе]т|упад${TAIL}|пада${TAIL}|сниз${TAIL}|мебарояд|мефарояд|комисси${TAIL}|услуг${TAIL}|хизмат${TAIL}|процент${TAIL}|фоиз${TAIL}|квадрат${TAIL}|кв|м2|метр${TAIL}|сотк${TAIL}|сотих|ремонт|строи${TAIL}|оценк${TAIL}|оцени${TAIL}|` +
  `оформл${TAIL}|доставк${TAIL}|налог${TAIL}|андоз${TAIL}|жк|газ|свет|мебел${TAIL}|реклам${TAIL}|рудаки|рудак${TAIL}|мо[йяюеи]|мое[йг]${TAIL}|свою|наш${TAIL}|есть|имеются|имеется|доред|дорен|дорет)${EW}`, "u");
/** «Дар шаҳри Душанбе» место поиска не сужает. */
const CITY_WORDS = /^(?:шахр|душанб|город)/u;
export function operatorDistrictPricesAsk(own: string): OperatorCatalogQuery | null {
  const signals = customerRoleSignals(own);
  if (signals.sell || signals.ownHouse || signals.serviceWanted) return null;
  // Латиница — тем же свёрнутым алфавитом: слова цены, жильё и район читаются одинаково на обоих письмах.
  const folded = foldCustomerTextForRole(own);
  if (!PRICES_WORD.test(folded) || NOT_PRICES.test(folded) || NOT_CATALOG.test(folded)) return null;
  const districts = officialDistrictsIn(folded);
  if (districts.length > 1) return null;
  const latin = !/[\u0400-\u04FF]/u.test(own);
  const { districtName, placeText, budgetMinTjs, budgetMaxTjs, budgetMinUsd, budgetMaxUsd, budgetUnclear, ...query } =
    operatorCatalogQuery(latin ? folded : own, folded);
  if (budgetMinTjs || budgetMaxTjs || budgetMinUsd || budgetMaxUsd || budgetUnclear) return null;
  const district = districtName ?? districts[0];
  if (placeText && !district && !CITY_WORDS.test(foldCustomerText(placeText))) return null;
  if (!district && !PRICES_PLURAL.test(folded)) return null;
  // Без жилья или без района в словах не должно остаться ничего постороннего: «ремонт в Сино», «квартиры зарафшон», «ЖК …» —
  // не вопрос о ценах района или всего города.
  if (!district || !PRICES_HOUSE.test(folded)) {
    const rest = [PRICES_DISTRICT, PRICES_WORD, PRICES_HOUSE, PRICES_FILLER].reduce((text, re) => text.replace(new RegExp(re.source, "gu"), " "), folded);
    if (rest.trim()) return null;
  }
  return { ...query, ...(district ? { districtName: district } : {}), prices: true };
}

/** «Сначала узнать, потом номер», «номер потом», «аввал гӯед, баъд рақам». */
const ANSWER_FIRST = new RegExp([
  `${BW}сначала\\s+(?:\\S+\\s+){0,3}?(?:узна${TAIL}|скаж${TAIL}|ответ${TAIL}|покаж${TAIL}|расскаж${TAIL}|напиш${TAIL}|хочу\\s+узна${TAIL})`,
  `${BW}номер${TAIL}\\s+(?:\\S+\\s+)?потом${EW}`, `${BW}потом\\s+(?:\\S+\\s+)?номер${TAIL}`,
  `${BW}(?:ракам${TAIL}|номер${TAIL})\\s+(?:\\S+\\s+)?ба[ъ]?д${TAIL}`, `${BW}ба[ъ]?д\\s+(?:\\S+\\s+)?(?:ракам${TAIL}|номер${TAIL})`,
  `${BW}аввал\\s+(?:\\S+\\s+){0,3}?(?:гу${TAIL}|бгу${TAIL}|фахм${TAIL}|нишон${TAIL}|навис${TAIL})`,
].join("|"), "u");

/**
 * НОМЕР ДРУГОГО ЧЕЛОВЕКА — ТОЛЬКО ПО ЯВНОМУ ПРИЗНАКУ (ревью #653, п.1): «номер брата / друга / этого человека», «его номер»,
 * «рақами бародарам», «рақамаш». «Мой брат хочет купить, мой номер 93…» и «номер 93… для брата» — номер самого клиента: по нему
 * звонят ему, а не брату. Своё слово («мой / свой номер», «мне звоните», «рақами ман») побеждает всегда.
 */
const OTHER_GEN = `(?:друга|друзей|подруги|знаком(?:ого|ой|ых)|брата|сестры|родствен(?:ника|ницы)|соседа|соседки|коллеги|человека|людей|` +
  `мужа|жены|сына|дочери|отца|матери|мамы|папы|дяди|т[её]ти)`;
const OTHER_TG = `(?:бародар${TAIL}|дуст${TAIL}|ошно${TAIL}|хеш${TAIL}|хохар${TAIL}|амак${TAIL}|тагоя${TAIL}|писар${TAIL}|духтар${TAIL}|` +
  `шавхар${TAIL}|зан(?:ам|ат|аш)?${EW}|он\\s+кас${TAIL}|як\\s+кас${TAIL}|дигар\\s+кас${TAIL}|ин\\s+кас${TAIL}|у|вай|вайро|уро|одам${TAIL})`;
const OTHER_PERSON = new RegExp([
  // «номер(а) брата», «номер моего друга», «контакт другого человека», «телефон этого человека».
  `${BW}(?:номер${TAIL}|контакт${TAIL}|телефон${TAIL})\\s+(?:(?:моего|моей|моих|нашего|нашей|этого|этой|одного|другого|другой|своего|своей)\\s+){0,2}${OTHER_GEN}${EW}`,
  `${BW}(?:его|е[её])\\s+(?:номер${TAIL}|телефон${TAIL}|контакт${TAIL})`, `${BW}(?:номер${TAIL}|телефон${TAIL})\\s+(?:его|е[её])${EW}`,
  // «рақами бародарам», «рақами он кас», «рақами ӯ», «рақамашро».
  `${BW}ракам(?:и|хои)\\s+${OTHER_TG}${EW}`, `${BW}ракамаш${TAIL}`, `${BW}ракамхояш${TAIL}`,
].join("|"), "u");
/** Своё: «мой номер», «номер мой», «мне звоните», «рақами ман», «рақамам», «ба ман занг». */
const OWN_NUMBER = new RegExp([
  `${BW}(?:мой|свой|моя|мои)\\s+(?:\\S+\\s+)?(?:номер${TAIL}|телефон${TAIL}|ватсап${TAIL}|whatsapp)`, `${BW}номер\\s+(?:мой|свой)${EW}`,
  `${BW}(?:мне|меня)\\s+(?:\\S+\\s+)?(?:звон${TAIL}|позвон${TAIL}|набер${TAIL}|наберите|пишите|напишите)`,
  `${BW}(?:звоните|позвоните|наберите|пишите|напишите)\\s+мне${EW}`,
  `${BW}ракам(?:и|хои)\\s+(?:ман|худам|худи\\s+ман)${EW}`, `${BW}ракамам${TAIL}`, `${BW}ракамои\\s+ман${EW}`,
  `${BW}ба\\s+ман\\s+(?:\\S+\\s+)?(?:занг${TAIL}|телефон${TAIL}|навис${TAIL})`,
].join("|"), "u");

/** Метка чужого номера рядом с ним: «брата», «мамы», «брат:», «бародарам», «модарам», «он кас», «его номер». */
const OTHER_LABEL = new RegExp(`${OTHER_PERSON.source}|${BW}(?:${OTHER_GEN}|брат|сестра|мама|папа|муж|жена|друг|подруга|сын|дочь|сосед|` +
  `(?:бародар|додар|дуст|ошно|хеш|хохар|амак|тагоя|писар|духтар|шавхар|модар|падар)${TAIL}|зан(?:ам|ат|аш)?|(?:он|як|дигар)\\s+кас${TAIL})${EW}`, "u");
/** Своя метка рядом с номером: «мой номер», «мой», «свой», «рақами ман», «ман», «худам». */
const OWN_LABEL = new RegExp(`${OWN_NUMBER.source}|${BW}(?:мой|моя|мои|свой|ман|худам)${EW}`, "u");
/** Граница метки: знак препинания, перенос, «а», «и», «ва», «или». Метка за ней относится уже к следующему номеру. */
const LABEL_BOUNDARY = /[,;.!?\n]|(?<![\p{L}])(?:а|и|ва|ё|или|но)(?![\p{L}])/giu;

type LabelRole = "own" | "other" | "both" | null;
function labelRole(raw: string): LabelRole {
  const folded = foldCustomerText(raw);
  if (!folded) return null;
  const own = OWN_LABEL.test(folded);
  const other = OTHER_LABEL.test(folded);
  return own && other ? "both" : own ? "own" : other ? "other" : null;
}

/**
 * ЧЕЙ КАКОЙ НОМЕР, КОГДА ИХ В СООБЩЕНИИ НЕСКОЛЬКО (ревью #653, круги 2–3): «Мой номер 93…, а это номер брата 91…», «Номер мамы
 * 91…, мой 93…», «93… мой, 91… брата», «Рақами ман 93…, рақами бародарам 91…». ОДНА ФУНКЦИЯ НА ВСЕ ПУТИ: первичный приём
 * (ai/operator/understand.ts), правка сообщения (lib/referralLead.ts::reconcileEditedReferralPhone) и сторож номеров
 * (lib/phoneLeadWatchdog.ts).
 *  - метка относится к ближайшему СЛЕДУЮЩЕМУ номеру до границы (запятая, «а», перенос, следующий номер); метка ПОСЛЕ номера
 *    («93… мой») — только если за ней граница или конец сообщения;
 *  - чужой — только по явной метке; номер без метки рядом с чужим — свой номер клиента;
 *  - метка и своя, и чужая сразу, нечитаемый номер, повтор номера — null: решает обычное правило хода и человек.
 * Номера не меньше двух и хотя бы один чужой — иначе null (один номер разбирает обычное правило, вопрос бота о знакомом там же).
 */
export function splitOwnAndOtherPhones(text: string): { own: string[]; other: string[] } | null {
  const raw = text.normalize("NFKC").toLowerCase();
  // Где номера — общая дверь поиска номера в тексте (lib/phoneTextMask.ts), разбор каждого — строгий, как у приёма заявки.
  const spans = findPhoneSpans(raw);
  if (spans.length < 2 || extractAllPhones(raw).length !== spans.length) return null;
  const roles: Array<{ phone: string; role: LabelRole }> = [];
  for (let i = 0; i < spans.length; i++) {
    const span = spans[i]!;
    const phone = extractAllPhones(raw.slice(span.start, span.end))[0];
    if (!phone) return null;
    const before = raw.slice(i ? spans[i - 1]!.end : 0, span.start);
    const cut = [...before.matchAll(LABEL_BOUNDARY)].at(-1);
    let role = labelRole(cut ? before.slice((cut.index ?? 0) + cut[0].length) : before);
    if (!role) {
      const after = raw.slice(span.end, i + 1 < spans.length ? spans[i + 1]!.start : raw.length);
      const stop = after.search(LABEL_BOUNDARY);
      if (stop >= 0 || i + 1 === spans.length) role = labelRole(stop >= 0 ? after.slice(0, stop) : after);
    }
    if (role === "both") return null;
    roles.push({ phone, role });
  }
  const other = roles.filter(r => r.role === "other").map(r => r.phone);
  if (!other.length) return null;
  return { own: roles.filter(r => r.role !== "other").map(r => r.phone), other };
}

/** «Вы строите?», «застройщик», «шумо дом созен», «бино месохтаи», «чем занимаетесь», «чи кор мекунед». */
const DEVELOPER = new RegExp([
  `${BW}(?:вы|сами)\\s+(?:\\S+\\s+)?(?:строите|строит|построили|застройщик${TAIL})`,
  `${BW}застройщик${TAIL}`, `${BW}строительн${TAIL}\\s+компан${TAIL}`,
  `${BW}(?:дом${TAIL}|хона${TAIL}|хонахо${TAIL}|бино${TAIL}|иморат${TAIL}|хавли${TAIL})\\s+(?:\\S+\\s+)?(?:ме)?(?:соз|сох)(?:ед|ен|ет|тед|тен|теи|таи|о)${EW}`,
  `${BW}сохтмон\\s+(?:\\S+\\s+)?(?:мекун${TAIL}|доред|дорен)`,
  `${BW}чем\\s+(?:вы\\s+)?занимает${TAIL}`, `${BW}(?:шумо\\s+)?чи\\s+кор\\s+мекун${TAIL}`, `${BW}кори\\s+шумо\\s+чи${TAIL}`,
].join("|"), "u");

const RENOVATION_WITH = new RegExp(`${BW}(?:с\\s+ремонт${TAIL}|ремонт\\s+есть|с\\s+евро${TAIL}|евроремонт${TAIL}|бо\\s+таъ?мир${TAIL}|таъ?мирдор${TAIL}|таъ?мир\\s+шуда)`, "u");
const RENOVATION_WITHOUT = new RegExp(`${BW}(?:без\\s+ремонт${TAIL}|коробк${TAIL}|бе\\s+таъ?мир${TAIL}|бетаъ?мир${TAIL})`, "u");

/**
 * Сумма без предлога («барои 400 000 сомонӣ», «400 тысяч есть?»), которую общий разбор бюджета (ai/customerBuyerNeeds.ts) не берёт
 * без «до / за / то»: только в вопросе к каталогу, только круглая сумма от 10 000 и не номер телефона (не больше 8 цифр).
 */
const LOOSE_AMOUNT = /(?:^|\s)(\d{1,3}(?:\s\d{3})+|\d{5,8})(?:\s*(тысяч\p{L}*|тыс|хазор\p{L}*|к))?(?:\s*(сомон\p{L}*|смн|tjs|\$|доллар\p{L}*|usd))?(?=\s|$)/u;
function looseBudget(folded: string): { min?: number; max?: number; currency?: "TJS" | "USD" } | undefined {
  const m = LOOSE_AMOUNT.exec(folded);
  if (!m) return undefined;
  let value = Number(m[1]!.replace(/\s/gu, ""));
  if (m[2]) value *= 1000;
  if (!(value >= 10_000)) return undefined;
  const currency = m[3] ? (/сомон|смн|tjs/u.test(m[3]) ? "TJS" : "USD") : undefined;
  return { max: value, ...(currency ? { currency } : {}) };
}

/** «Зовут Фарход», «имя — Фарход», «его зовут Фарход», «номаш Фарход», «номи ӯ Фарход». */
const NAME_AFTER = /(?<![\p{L}])(?:зовут|звать|имя|номаш|номи\s+(?:ӯ|у|вай|он\s+кас))\s*[:\-—]?\s*(\p{L}{2,20})(?![\p{L}])/iu;
const NOT_A_NAME = /^(?:его|её|ее|у|не|нет|ҳаст|хаст|есть|мой|моё|мое|номер|рақам|раками|телефон|клиента?)$/iu;
export function otherPersonName(own: string): string | undefined {
  const m = NAME_AFTER.exec(own);
  const word = m?.[1];
  if (!word || NOT_A_NAME.test(word)) return undefined;
  return word.charAt(0).toLocaleUpperCase("ru") + word.slice(1).toLocaleLowerCase("ru");
}

export interface OperatorTurnAsks {
  catalogQuestion: boolean;
  catalogQuery?: OperatorCatalogQuery;
  /** Районы наличия: что спросить у каталога; `loose` — только когда в разговоре нет известного объекта. */
  districts?: { query: OperatorCatalogQuery; loose: boolean };
  /** Цены района или города: что спросить у каталога (понимание берёт это, только когда объекта в разговоре нет). */
  districtPrices?: OperatorCatalogQuery;
  answerFirst: boolean;
  /** Явный номер другого человека («номер брата», «рақами дӯстам») и в этом ходе нет своего слова («мой номер»). */
  otherPersonContact: boolean;
  /** «Мой номер», «мне звоните», «рақами ман» — номер этого хода принадлежит самому клиенту. */
  ownNumber: boolean;
  /** Два номера в одном сообщении: свой клиента и знакомого («мой …, а это номер брата …»). */
  phoneSplit?: { own: string[]; other: string[] };
  /** Имя знакомого, только по явному слову: «зовут Фарход», «имя: Фарход», «номаш Фарход». Без слова — не гадаем. */
  otherPersonName?: string;
  developerQuestion: boolean;
}

/** Что спросили у каталога — только названное клиентом; бюджет без валюты меньше порога — неясен (не гадаем). */
export function operatorCatalogQuery(own: string, folded: string): OperatorCatalogQuery {
  const reading = readBuyerNeeds(own);
  const query: OperatorCatalogQuery = {};
  if (reading.type) query.type = reading.type;
  if (reading.rooms) query.rooms = reading.rooms;
  if (reading.place?.districtName) query.districtName = reading.place.districtName;
  else if (reading.place?.placeText) query.placeText = reading.place.placeText;
  const budget = reading.budget ?? looseBudget(folded);
  if (budget && (budget.min || budget.max)) {
    const amount = budget.max ?? budget.min ?? 0;
    const currency = budget.currency ?? (amount >= OPERATOR_BUDGET_TJS_FROM ? "TJS" : null);
    if (!currency) query.budgetUnclear = true;
    else if (currency === "TJS") {
      if (budget.min) query.budgetMinTjs = budget.min;
      if (budget.max) query.budgetMaxTjs = budget.max;
      // «за 400 000» — потолок, а не нижняя граница: одна сумма без «от» читается как «до».
      if (!budget.max && budget.min && !/(?:^|\s)от(?=\s)/u.test(folded)) { query.budgetMaxTjs = budget.min; delete query.budgetMinTjs; }
    } else {
      // Доллары переводит каталог по курсу из Настроек CRM (lib/operatorCatalogAnswer.ts), не здесь (ревью #653, п.6).
      if (budget.min) query.budgetMinUsd = budget.min;
      if (budget.max) query.budgetMaxUsd = budget.max;
      if (!budget.max && budget.min && !/(?:^|\s)от(?=\s)/u.test(folded)) { query.budgetMaxUsd = budget.min; delete query.budgetMinUsd; }
    }
  }
  if (RENOVATION_WITHOUT.test(folded)) query.renovation = "without";
  else if (RENOVATION_WITH.test(folded)) query.renovation = "with";
  return query;
}

/** Районы — ответ, а не условие: место из слов («районе города») в запрос не идёт; комнаты, бюджет, вид жилья — как всегда. */
function districtsQuery(own: string, folded: string): OperatorCatalogQuery {
  const { districtName: _district, placeText: _place, ...rest } = operatorCatalogQuery(own, folded);
  return { ...rest, districts: true };
}

export function operatorTurnAsks(own: string, folded: string): OperatorTurnAsks {
  const seller = customerSellerOrJobWords(own) || customerRentOnlyWords(own);
  const asksCatalog = (CATALOG_ASK_RU.test(folded) || CATALOG_ASK_TG.test(folded)) && !NOT_CATALOG.test(folded);
  const query = asksCatalog ? operatorCatalogQuery(own, folded) : undefined;
  // Просьба подобрать без «?» — тоже вопрос («порекомендуйте за 400 000»); «есть дом» без признака вопроса — нет («дом есть, продаю»).
  // О жилье ли речь: слово «дом / квартира / хона / вариант» или названный бюджет, комнаты («есть ли рассрочка?» — нет).
  const criteria = !!query && (!!query.budgetMaxTjs || !!query.budgetMinTjs || !!query.budgetMaxUsd || !!query.budgetMinUsd || !!query.rooms ||
    !!query.budgetUnclear);
  const catalogQuestion = asksCatalog && !seller && (HOUSE_RE.test(folded) || criteria || /хонаи\s+орзу/u.test(folded)) &&
    (QUESTIONISH.test(own.toLowerCase()) || QUESTIONISH.test(folded) || criteria ||
      /(?:порекоменд|посовет|предлож|подбер|подобр|нибудь|есть\s+ли|пешниход|маслихат)/u.test(folded));
  const districts = seller ? null : operatorDistrictsAsk(own);
  const districtPrices = seller || districts ? null : operatorDistrictPricesAsk(own);
  const split = splitOwnAndOtherPhones(own);
  const ownNumber = !!split?.own.length || OWN_NUMBER.test(folded);
  return {
    catalogQuestion,
    ...(catalogQuestion && query ? { catalogQuery: query } : {}),
    ...(districts ? { districts: { query: districtsQuery(own, folded), loose: districts === "loose" } } : {}),
    ...(districtPrices ? { districtPrices } : {}),
    answerFirst: ANSWER_FIRST.test(folded),
    otherPersonContact: !ownNumber && OTHER_PERSON.test(folded),
    ownNumber,
    ...(split ? { phoneSplit: split } : {}),
    ...(otherPersonName(own) ? { otherPersonName: otherPersonName(own)! } : {}),
    developerQuestion: DEVELOPER.test(folded),
  };
}
