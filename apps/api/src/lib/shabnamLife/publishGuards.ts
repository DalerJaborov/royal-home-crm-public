import { BW, EW } from "../../ai/wordBoundary.js";

/**
 * ПРОВЕРКИ САМОСТОЯТЕЛЬНОГО СООБЩЕНИЯ ШАБНАМ ПЕРЕД ПУБЛИКАЦИЕЙ (баг 30.11.2026, 10:50).
 *
 * Что случилось: «жизнь» (порыв без повода) увидела в ленте группы просьбу владельца двухдневной давности и написала
 * «Далер ака, дуруст. Отправила в рабочий чат напоминание и 10-й урок по CRM», хотя в этом режиме у неё нет ни одного
 * инструмента и ничего она не отправляла; следом пересказала текст урока и напоминание, которое коллега Ноза уже
 * дала за час до этого. Три проверки (цифры, повтор начала, смысл с СВОИМИ прошлыми) пропустили текст.
 *
 * Все функции чистые, проверяются нарочной поломкой (tests/shabnam-life-publish-guards.test.ts).
 * Правило: самостоятельное сообщение (порыв, поздравление, мем, подпись) НИКОГДА не утверждает выполненное действие,
 * не отвечает людям как в личной беседе, не повторяет чужие слова и не несёт служебного текста.
 */

/** Слова-«я сделала»: глагол женского рода прошедшего времени (она о себе говорит только так). Таджикский: «-ам». */
const ACTION_VERBS_RU = [
  "отправил", "послал", "переслал", "скинул", "выслал", "отослал", "разослал",
  "сделал", "выполнил", "поменял", "изменил", "исправил", "поправил", "обновил", "заменил", "переделал",
  "записал", "внесл", "добавил", "загрузил", "выложил", "опубликовал", "залил", "прикрепил",
  "напомнил", "передал", "сообщил", "предупредил", "позвонил", "написал", "ответил",
  "закрыл", "создал", "назначил", "перенес", "перенёс", "удалил", "отметил", "поставил", "настроил", "включил", "выключил",
  "проверил", "подготовил", "собрал", "составил", "оформил",
];
// Только женский род единственного числа («отправила»): так она говорит о себе. «Закрыли сделку» (о команде) — не её слова.
const ACTION_RU = new RegExp(`${BW}(?:${ACTION_VERBS_RU.map((v) => `${v}а`).join("|")})${EW}`, "iu");
/** Таджикский: «фиристодам», «навиштам», «иваз кардам», «сабт кардам»… (первое лицо прошедшего). */
const ACTION_TG = new RegExp(
  `${BW}(?:фиристод[аи]м|фиристондам|навишт[аи]м|гузоштам|боркард[аи]м|ёдрас\\s+кард[аи]м|иваз\\s+кард[аи]м|сабт\\s+кард[аи]м|илова\\s+кард[аи]м|ислоҳ\\s+кард[аи]м|навсоз[ӣи]\\s+кард[аи]м|тайёр\\s+кард[аи]м|супорид[аи]м|занг\\s+задам|занг\\s+зад[аи]м|иҷро\\s+кард[аи]м|кор[ӣи]\\s+кард[аи]м)${EW}`,
  "iu",
);

const SENTENCE_STARTERS = new Set(["всё", "все", "уже", "сегодня", "вчера", "только", "потом", "сразу", "тогда", "вот", "ну", "да", "тут", "там",
  "сейчас", "снова", "опять", "утром", "днём", "днем", "вечером", "ночью", "давно", "недавно", "быстро", "тоже", "также", "зато", "кстати",
  "итак", "значит", "наконец", "заодно", "пока", "ещё", "еще", "и", "а", "но", "я", "мы", "вроде", "кажется", "тихонько", "аккуратно"]);

/** Перед глаголом стоит «чужой подлежащий»: имя с заглавной буквы («Ноза отправила») или «она/они/команда». */
/**
 * Наречия между подлежащим и глаголом: «Ноза УЖЕ отправила», «Фаридун СЕГОДНЯ сделала» — пропускаем и смотрим дальше
 * влево (ревью 30.11.2026: «Кстати, Ноза уже отправила…» резалось как её собственное «отправила»).
 */
const ADVERBS_BEFORE_VERB = new Set(["уже", "тоже", "также", "сегодня", "вчера", "утром", "днём", "днем", "вечером", "ночью",
  "давно", "недавно", "сразу", "быстро", "снова", "опять", "только", "ещё", "еще", "наконец", "заодно", "тихонько",
  "аккуратно", "всё", "сама", "лично", "сейчас", "успешно"]);

function hasOtherSubject(text: string, index: number): boolean {
  let before = text.slice(0, index).trimEnd();
  for (let hop = 0; hop < 4; hop++) {
    const prev = /([\p{L}-]+)$/u.exec(before)?.[1];
    if (!prev) return false;
    if (/^(?:она|они|он|кто|кто-то|коллеги?|команда|все|ребята|друзья|вы|тот|та|тем|ваша|наша)$/iu.test(prev)) return true;
    if (prev === prev.toLowerCase() && ADVERBS_BEFORE_VERB.has(prev)) {
      before = before.slice(0, before.length - prev.length).trimEnd();
      continue;
    }
    return /^[\p{Lu}]/u.test(prev) && !SENTENCE_STARTERS.has(prev.toLowerCase());
  }
  return false;
}


/**
 * Утверждение «я это сделала» в самостоятельном сообщении. У «жизни» нет ни одного инструмента (она не умеет
 * отправлять, записывать, менять), поэтому ЛЮБОЕ такое утверждение — ложь. Исключение — о ДРУГОМ человеке
 * («Ноза отправила напоминание»): после имени с заглавной и «она/они/команда» не блокируем.
 * Возвращает найденное слово или null.
 */
export function claimsUnperformedAction(text: string): string | null {
  const t = text ?? "";
  const tg = ACTION_TG.exec(t);
  if (tg) return tg[0];
  const re = new RegExp(ACTION_RU.source, "giu");
  for (const m of t.matchAll(re)) {
    if (hasOtherSubject(t, m.index ?? 0)) continue;
    return m[0];
  }
  return null;
}

/** Служебное и рассуждение, которым нет места в публикуемом тексте: «Почему:», метки порыва, «я решила написать». */
const SERVICE_LINE = new RegExp(
  `(?:^|\\n)\\s*(?:почему|причина|why|reason|mood|настроение|тема|topic|action|form|форма|порыв|impulse|note|заметка|мысль|мысли|рассуждени[ея]|решение)\\s*[:=]`,
  "iu",
);
const SERVICE_PHRASE = new RegExp(
  `(?:action\\s*=|form\\s*=)|${BW}(?:silent|порыв(?:ом)?|рубильник|промпт|модель\\s+решила|языков(?:ая|ой)\\s+модел|как\\s+ии|как\\s+искусственный|я\\s+решила,?\\s+что\\s+(?:стоит|надо|нужно)|решила\\s+написать|решила\\s+сказать|мой\\s+внутренний|не\\s+присылать\\s+такое)${EW}`,
  "iu",
);
export function hasServiceText(text: string): boolean {
  return SERVICE_LINE.test(text) || SERVICE_PHRASE.test(text) || (/^\s*\(.*\)\s*$/su.test(text) && /(?:молч|промолч|не\s+буду)/iu.test(text));
}

/**
 * Начало «как ответ человеку в личной беседе»: «Дуруст», «Хорошо», «Поняла», «Сейчас сделаю». Самостоятельное
 * сообщение никому не отвечает: ответ на просьбу даёт живая беседа в момент просьбы.
 */
const REPLY_OPENING = new RegExp(
  `^\\s*(?:[\\p{L}-]+\\s+(?:ака|апа|джон|ҷон|хон|муаллим|ходжа|гулом)?\\s*[,!]\\s*)?(?:дуруст|хуб|ҳозир|хозир|хорошо|ладно|поняла|поняли|принято|конечно|разумеется|сейчас\\s+(?:сделаю|отправлю|напишу|пришлю)|уже\\s+(?:сделала|отправила)|договорились|без\\s+проблем|ок|окей|да)${EW}`,
  "iu",
);
export function opensLikeReply(text: string): boolean {
  return REPLY_OPENING.test(text);
}

/** Обращение по имени в начале: «Далер ака, …», «Ноза, …», «Фаридун-джон! …». Возвращает имя без звания или null. */
const ADDRESS_START = /^\s*([\p{Lu}][\p{L}]{2,})(?:[-\s]*(?:ака|апа|джон|ҷон|хон|муаллим|ходжа))?\s*[,!:]/u;
export function startsWithAddress(text: string): string | null {
  const m = ADDRESS_START.exec(text);
  if (!m) return null;
  const name = m[1]!;
  // «Друзья», «Дустон», «Коллеги», «Девочки» — обращение ко всей группе, не к человеку.
  if (/^(?:друзья|дустон|коллеги|ребята|девочки|мальчики|команда|все|доброе|добрый|салом|привет|ассалом|хайрулло|ҳамкорон|хамкорон)$/iu.test(name)) return null;
  return name;
}

/** Имя похоже на одно из списка (по корню: «Далер» ~ «Далера», «Далер-ака»). */
const nameStem = (name: string): string => name.toLowerCase().replace(/ё/gu, "е").slice(0, Math.max(3, name.length - 2));
const sameName = (a: string, b: string): boolean => {
  const sa = nameStem(a), sb = nameStem(b);
  return sa.startsWith(sb) || sb.startsWith(sa);
};

/**
 * Обращение по имени к человеку, который сейчас (в «свежем» окне) в группе не писал: нельзя, это ответ «в пустоту»
 * (баг 30.11: «Далер ака, дуруст» через 38 часов после его просьбы). Обращением считается начало с именем
 * сотрудника из `knownNames` (или с «ака/апа/джон» после имени): «Кстати, …» и «Сегодня, …» — не обращение.
 */
export function addressesAbsentPerson(text: string, freshAuthorNames: readonly string[], knownNames: readonly string[]): string | null {
  const name = startsWithAddress(text);
  if (!name) return null;
  const titled = new RegExp(`^\\s*${name}[-\\s]*(?:ака|апа|джон|ҷон|хон|муаллим|ходжа)(?![\\p{L}])`, "iu").test(text);
  if (!titled && !knownNames.some((n) => sameName(n, name))) return null;
  return freshAuthorNames.some((n) => sameName(n, name)) ? null : name;
}

const WORD = /[\p{L}\p{N}]+/gu;
const stemOf = (w: string): string => w.toLowerCase().replace(/ё/gu, "е").slice(0, 5);
/** Значимые слова (≥4 букв) в корнях. */
function stems(text: string): string[] {
  return (text.match(WORD) ?? []).filter((w) => w.length >= 4).map(stemOf);
}
/** Последовательные «4 корня подряд» (шинглы): совпадение даже перефразированной цитаты ловится по доле. */
function shingles(text: string, size = 4): Set<string> {
  const s = stems(text);
  const out = new Set<string>();
  for (let i = 0; i + size <= s.length; i++) out.add(s.slice(i, i + size).join(" "));
  return out;
}

/**
 * Её текст — пересказ или копия чужого сообщения (коллеги, урока): доля её 4-грамм по корням слов, найденных в
 * ОДНОМ чужом сообщении, ≥ порога; либо общих значимых корней ≥ 60% при ≥4 общих слов («та же мысль своими словами»).
 * `others` — тексты сообщений ЛЮДЕЙ группы (не её) и учебных материалов. Возвращает совпавшую строку или null.
 */
export const COPY_SHINGLE_SHARE = 0.34;
export const COPY_STEM_SHARE = 0.6;
export function copiesOthers(text: string, others: readonly string[]): string | null {
  const mine = shingles(text);
  const myStems = new Set(stems(text));
  if (myStems.size < 4) return null;
  for (const other of others) {
    if (!other || other.length < 25) continue;
    if (mine.size) {
      const theirs = shingles(other);
      let common = 0;
      for (const sh of mine) if (theirs.has(sh)) common++;
      if (common >= 2 && common / mine.size >= COPY_SHINGLE_SHARE) return other;
    }
    const theirStems = new Set(stems(other));
    let common = 0;
    for (const s of myStems) if (theirStems.has(s)) common++;
    if (common >= 4 && common / myStems.size >= COPY_STEM_SHARE && common / Math.max(1, theirStems.size) >= 0.4) return other;
  }
  return null;
}

export interface AutonomousTextContext {
  /** Тексты сообщений людей из ленты (не её) и учебных материалов: ничего из этого пересказывать нельзя. */
  othersTexts: readonly string[];
  /** Имена тех, кто писал в группе в «свежем» окне (30 минут): только к ним можно обратиться по имени. */
  freshAuthorNames: readonly string[];
  /** Имена всех сотрудников (первые слова ФИО): чтобы отличить обращение от «Кстати,». */
  knownNames: readonly string[];
}

/**
 * ОДНА ПРОВЕРКА САМОСТОЯТЕЛЬНОГО ТЕКСТА (wake.ts, подпись мема и гифки). Возвращает причину отказа или null.
 */
export function autonomousTextBlock(text: string, ctx: AutonomousTextContext): string | null {
  const claim = claimsUnperformedAction(text);
  if (claim) return `action-claim:${claim.toLowerCase().slice(0, 24)}`;
  if (hasServiceText(text)) return "service-text";
  if (opensLikeReply(text)) return "reply-opening";
  const absent = addressesAbsentPerson(text, ctx.freshAuthorNames, ctx.knownNames);
  if (absent) return `address-absent:${absent.slice(0, 24)}`;
  if (copiesOthers(text, ctx.othersTexts)) return "copies-others";
  return null;
}

/**
 * Последняя линия — на самой двери группы (groupDoor.postToTeamGroup): для kind `life_*` те же два запрета, которые
 * не зависят от ленты (утверждение действия, служебный текст). Любой другой путь к двери проверяется так же.
 */
export function doorTextBlock(kind: string, plainText: string): string | null {
  if (!kind.startsWith("life_")) return hasServiceText(plainText) ? "service-text" : null;
  if (claimsUnperformedAction(plainText)) return "action-claim";
  if (hasServiceText(plainText)) return "service-text";
  return null;
}
