import { BW, EW } from "../ai/wordBoundary.js";
import { dushanbeNextOccurrence, dushanbeTimeString } from "../lib/dushanbeTime.js";
import { requestedGroupParticipation } from "./assistantGroupParticipation.js";

/**
 * «ПОМОЛЧИ» ЛЮБЫМИ СЛОВАМИ И НА СРОК (владелец 28.11.2026, рубильник shabnamGroupQuietSmartEnabled).
 *
 * Слова владельца: «стоп-слова — „молчи“, „заткнись“, „не мешай“ — временно, на 15 минут; не надо добавлять каждое
 * слово отдельно, она ИИ и понимает смысл». Поэтому главное решение — у модели: живое решение группы
 * (assistantGroupLive.ts) отвечает ещё и на вопрос «просят замолчать?», а на прямое обращение у полной модели есть
 * set_group_quiet. Здесь — быстрая подстраховка без модели (частые слова, в том числе грубые) и разбор срока
 * («на час», «до вечера», «до завтра», «як соат», «то пагоҳ»). По имени она отвечает всегда: тишина глушит только
 * инициативу (живые реплики, автоответы, реакции, приветствия). Снимается сама по сроку или «продолжай» /
 * /assistant_resume. ВЫКЛ — прежнее: короткий список слов и 30 минут (GROUP_QUIET_MS).
 */

/** Срок по умолчанию (владелец: «на 15 минут»). */
export const QUIET_SMART_DEFAULT_MS = 15 * 60_000;
/** Дольше суток не молчит даже по просьбе: завтра — новый день, «помолчи» не должно забыться навсегда. */
export const QUIET_SMART_MAX_MS = 24 * 3_600_000;
const MINUTE = 60_000;
const HOUR = 3_600_000;

const POLITE = String.raw`(?:пожалуйста|пжлст|плиз|илтимос|лутфан)`;
const NAME = String.raw`(?:шабнам|шебнам|шабнум|мушовир)(?:[\s-]*(?:ҷон|джон|чон))?`;
/**
 * Подстраховка, а не правило: модель понимает и остальное. Тут — частые и грубые формы, чтобы «заткнись» срабатывало
 * мгновенно и без денег. Таджикские формы пишут и с «ӯ/ҳ/ҷ», и с «у/х/ч» (телефон без раскладки).
 */
const SMART_QUIET = String.raw`(?:помолчи(?:те)?|замолчи(?:те)?|молчи(?:те)?|тише|стоп|заткнись|заткнитесь|отстань(?:те)?|не\s+меша(?:й|йте)|не\s+встрева(?:й|йте)|не\s+влеза(?:й|йте)|не\s+вмешива(?:йся|йтесь)|не\s+лезь|хватит(?:\s+(?:писать|отвечать|болтать|уже))?|(?:пока\s+)?не\s+(?:отвечай|пиши)(?:те)?(?:\s+сюда)?|хом[ӯуў]ш(?:\s+(?:бош|шав|кун|бошед|шавед))?|[ҷч]авоб\s+над[еи][ҳх](?:ед)?|бас(?:\s+(?:кун|кунед|аст))?|гап\s+назан(?:ед)?)`;

/** Срок словами → миллисекунды (с потолком). null — срок не назван. */
export function quietDurationMs(text: string, now: Date = new Date()): number | null {
  const t = text.toLowerCase().replace(/ё/gu, "е");
  const num = (value: string | undefined) => {
    if (!value) return 1;
    const words: Record<string, number> = { один: 1, одну: 1, два: 2, две: 2, три: 3, пять: 5, десять: 10, як: 1, ду: 2, се: 3, панҷ: 5, панч: 5, даҳ: 10, дах: 10 };
    return Number(value) || words[value] || 1;
  };
  const cap = (ms: number) => Math.min(Math.max(ms, MINUTE), QUIET_SMART_MAX_MS);
  let m = new RegExp(String.raw`${BW}(?:на\s+)?(\d{1,3}|один|одну|два|две|три|пять|десять)?\s*(минут\p{L}*|мин)${EW}`, "u").exec(t);
  if (m) return cap(num(m[1]) * MINUTE);
  if (new RegExp(String.raw`${BW}(?:на\s+)?полчаса${EW}|${BW}ним\s*соат${EW}`, "u").test(t)) return cap(30 * MINUTE);
  m = new RegExp(String.raw`${BW}(?:на\s+)?(\d{1,2}|один|два|две|три|пять)?\s*час\p{L}*${EW}`, "u").exec(t);
  if (m) return cap(num(m[1]) * HOUR);
  m = new RegExp(String.raw`${BW}(\d{1,2}|як|ду|се|панҷ|панч|даҳ|дах)?\s*соат${EW}`, "u").exec(t);
  if (m && !/то\s+соати/u.test(t)) return cap(num(m[1]) * HOUR);
  if (new RegExp(String.raw`${BW}(?:до\s+вечера|то\s+бег[оa][ҳх])${EW}`, "u").test(t)) return cap(dushanbeNextOccurrence("18:00", now).getTime() - now.getTime());
  if (new RegExp(String.raw`${BW}(?:до\s+завтра|на\s+сегодня|то\s+пагоҳ|то\s+пагох|имрӯз|имруз)${EW}`, "u").test(t)) return cap(dushanbeNextOccurrence("09:00", now).getTime() - now.getTime());
  return null;
}

const DURATION_TAIL = String.raw`(?:\s+(?:на\s+)?(?:\d{1,3}|один|одну|два|две|три|пять|десять|полчаса|ним|як|ду|се)?\s*(?:минут\p{L}*|мин|час\p{L}*|соат)|\s+(?:до\s+(?:вечера|завтра)|на\s+сегодня|то\s+(?:бег[оa][ҳх]|пагоҳ|пагох)))?`;
const SMART_QUIET_RE = new RegExp(String.raw`^(?:${NAME}[,!\s]+)?(?:${POLITE},?\s+)?(?:ну\s+)?(?:(?:подожди(?:те)?|погоди(?:те)?|сабр\s+кун(?:ед)?)[,\s]+)?${SMART_QUIET}${DURATION_TAIL}(?:,?\s+${POLITE})?(?:[,!\s]+${NAME})?$`, "iu");

/**
 * Быстрый разбор: всё сообщение — просьба замолчать (с именем, вежливым словом и сроком) или «продолжай».
 * «Заткнись и найди цену ОБ-12» — уже обычная просьба, тут null.
 */
export function smartGroupParticipation(text: string, now: Date = new Date()): { kind: "quiet"; ms: number } | { kind: "resume" } | null {
  const command = text.trim().replace(/[.!?…]+$/u, "").replace(/\s+/gu, " ");
  if (SMART_QUIET_RE.test(command)) return { kind: "quiet", ms: quietDurationMs(command, now) ?? QUIET_SMART_DEFAULT_MS };
  const old = requestedGroupParticipation(command);
  if (old === "resume") return { kind: "resume" };
  if (old === "quiet") return { kind: "quiet", ms: quietDurationMs(command, now) ?? QUIET_SMART_DEFAULT_MS };
  return null;
}

/** Срок от модели (минуты) → миллисекунды: 0, мусор и отрицательное — по умолчанию; потолок — сутки. */
export function quietMsFromModel(minutes: unknown): number {
  const value = typeof minutes === "number" && Number.isFinite(minutes) ? Math.round(minutes) : 0;
  if (value <= 0) return QUIET_SMART_DEFAULT_MS;
  return Math.min(value * MINUTE, QUIET_SMART_MAX_MS);
}

/**
 * Подтверждение: спокойно, без обиды (и на грубость тоже), со временем по Душанбе. «По имени отвечу» — чтобы люди
 * знали, что позвать её можно. Женский род в русском: «молчу», «отвечу» рода не имеют, «поняла» — женский.
 */
export function quietConfirmation(lang: "ru" | "tg", until: Date): string {
  const at = dushanbeTimeString(until);
  return lang === "tg"
    ? `Хуб, фаҳмидам. То соати ${at} худам чизе намегӯям, агар номамро гиред, ҷавоб медиҳам.`
    : `Хорошо, поняла. До ${at} сама не пишу, а позовёте по имени, отвечу.`;
}
