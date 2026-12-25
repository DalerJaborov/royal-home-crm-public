import { canonicalDistrict } from "./market/districtName.js";
import { geoMatchKey } from "./geoNormalize.js";
import { mentionsRudakiDistrict, RUDAKI_DISTRICT_NAME, stripRudakiDistrictWords } from "./serviceArea.js";

/**
 * ОТВЕТ КЛИЕНТА ПРО МЕСТО — ОДНА ДВЕРЬ (25.12.2026, замер досье: 571 «район», около сорока из них не место).
 *
 * Бот переносит в память слова клиента как есть, и вместе с «Сино» туда ложились встречный вопрос («кучо чойгир аст» —
 * «где находится»), «фарке надора» («всё равно»), «дар хамуча» («здесь же»), «новостройка» и голый город. Агент читал
 * это как район, бот — как уже полученный ответ.
 *
 * Правило: место есть, только если после вычета служебных слов что-то осталось. Поэтому «кӯчаи Айнӣ» (улица) и
 * «назди Корвон» целы. Осталось название одного из четырёх районов — пишем его как в справочнике; всё остальное
 * (ориентир, улица, посёлок) возвращаем словами клиента.
 *
 * Своего словаря районов здесь нет: написания — `canonicalDistrict` (market/districtName.ts), район Рудаки —
 * `mentionsRudakiDistrict`. Голые «Рудаки» и «Сомони» (проспекты в центре) районом не становятся: не угадываем.
 */

/** Ключи ниже — после `geoMatchKey`: нижний регистр, ҷ→ч, ӣ→и, ҳ→х, ӯ→у, латиница кириллицей. */
const DISTRICT_LABEL = /^(?:район\p{L}{0,3}|раион\p{L}{0,2}|нохия\p{L}{0,2}|н)$/u;
const PREPOSITION = /^(?:в|во|на|из|у|по|к|от|дар|ба|аз|то|тарафи)$/u;
const CITY = /^(?:душанбе\p{L}{0,2}|шахр(?:и|а|у|е|да|ро|ба)?|город(?:а|е|у|ом)?|ш|г|гор|дарун\p{L}*|дохил\p{L}*|внутри|худи|сам|самом|таджикистан\p{L}{0,2}|точикистон\p{L}{0,2})$/u;

/** Слова, которые сами по себе места не называют. */
const NOISE: readonly RegExp[] = [
  // Встречный вопрос: «кучо», «кучою», «кичо», «гичода», «кчодай», «кадом тараф», «где находится», «адрес?».
  /^(?:кучо|кичо|гучо|гичо|кчо)\p{L}*$/u, /^(?:кадом|чойгир|чойгах|находит|расположен|локаци)\p{L}*$/u, /^адрес(?:а|и|у|аш|ро|атон)?$/u,
  /^(?:где|куда|откуда|какой|какая|какое|какие|каком|что|чи|чист|чанд|сколько|нарх\p{L}*|цена)$/u,
  // «Всё равно»: «фарке надора», «не важно где», «любой», «ҳар ҷо».
  /^(?:фарк|бефарк|надора|мухим|разниц)\p{L}*$/u,
  /^(?:все|равно|не|нет|нест|важно|неважно|важен|неважен|без|угодно|везде|любой|любая|любом|хар|хама|чо|чой|хамачо)$/u,
  // «Здесь же»: «дар хамуча», «ҳамин ҷо», «ин ҷо».
  /^(?:хамуч|хаминч|хамич|хамонч)\p{L}*$/u, /^(?:инчо|ончо|унчо|ичо|хамин|хамон|хами|хаму|здесь|тут|там|сюда|туда|же)$/u,
  // Вид жилья вместо места.
  /^(?:новостройк|навсохт|вторичк|квартир)\p{L}*$/u, /^(?:хона|хонаи|хонахо|дом|дома)$/u,
  // «Не знаю», связки и местоимения.
  /^(?:намедон|незна)\p{L}*$/u, /^(?:знаю|да|ок|аст|ай|хаст|хай|бошад\p{L}*|бошам|бошем|бошед|мешавад|мехохам|хочу|нужно|лозим|даркор)$/u,
  /^(?:и|а|ва|ки|ку|ё|е|ли|или|я|ман|мо|мы|вы|вас|ваш|шумо|он|она|это|этот|ин|тараф\p{L}*|сторон\p{L}{0,2})$/u,
];
/** Целый ответ из одного слова «улица» (или «кучай» — «где это?») места не называет; с названием рядом это адрес. */
const BARE_STREET = /^(?:куча|кучаи|кучай|улица|махалла|махаллаи)$/u;

/** Отказ от названного места: «не Сино», «Сино нест», «без Сино». «Нет, Сино» в начале — наоборот, согласие на Сино. */
const refuses = (words: string[]) => words.some((word, i) => /^(?:не|нест|без)$/u.test(word) || (word === "нет" && i > 0));

const isNoise = (word: string) => DISTRICT_LABEL.test(word) || PREPOSITION.test(word) || CITY.test(word) || NOISE.some(re => re.test(word));

/** Название одного из четырёх районов с падежным хвостом до двух букв («Шохмансуре», «Синода»). */
function districtWord(key: string, labelled: boolean): string | null {
  // «Сомони» без «И.» и без слова «район» — проспект или валюта.
  if (/^сомони/u.test(key) && !labelled) return null;
  // С номером дома или микрорайона («Сино 82») ответ точнее района: остаётся словами клиента.
  if (/\d/u.test(key)) return null;
  for (let cut = 0; cut <= 2 && key.length - cut >= 4; cut += 1) {
    if (cut && !/^\p{L}+$/u.test(key.slice(-cut))) return null;
    const found = canonicalDistrict(cut ? key.slice(0, -cut) : key);
    if (found) return found;
  }
  return null;
}

/** Ответ — это ровно район города (в любом написании): его имя из справочника. Есть ещё слова — null. */
export function officialDistrictAnswer(raw: string | null | undefined): string | null {
  const words = geoMatchKey(raw ?? "").split(" ").filter(Boolean);
  let labelled = false;
  const strip = (word: string | undefined): boolean => {
    if (!word) return false;
    if (DISTRICT_LABEL.test(word)) labelled = true;
    else if (!PREPOSITION.test(word) && !CITY.test(word)) return false;
    return true;
  };
  while (strip(words[0])) words.shift();
  while (strip(words[words.length - 1])) words.pop();
  return words.length ? districtWord(words.join(" "), labelled) : null;
}

/** Место, названное клиентом, или null, если он места не назвал (вопрос, «всё равно», «здесь», «новостройка», город). */
export function clientPlaceAnswer(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  const said = raw.trim().replace(/\s+/gu, " ");
  const key = geoMatchKey(said);
  if (!key || BARE_STREET.test(key)) return null;
  const district = officialDistrictAnswer(said);
  if (district) return district;
  if (mentionsRudakiDistrict(said) && stripRudakiDistrictWords(key).split(" ").every(word => !word || isNoise(word))) return RUDAKI_DISTRICT_NAME;
  const words = key.split(" ");
  const rest = words.filter(word => !isNoise(word));
  if (rest.length === 0) return null;
  // «Кучои Сино» — улица («кӯчаи», набрано без букв), а не вопрос «где» и не район.
  const street = words.indexOf("кучои");
  if (street >= 0 && words[street + 1] && !isNoise(words[street + 1]!)) return said;
  // «Сино кучояш?» — район назван. Отказ («не Сино», «Сино нест») оставляем словами: этот район как раз не нужен.
  if (rest.length < words.length && !refuses(words)) return districtWord(rest.join(" "), false) ?? said;
  return said;
}
