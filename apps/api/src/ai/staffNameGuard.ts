/**
 * ИМЯ СОТРУДНИКА — НЕ ИМЯ КЛИЕНТА (06.12.2026, разбор заявки 03.12, пункт 6 плана; уточнено ревью #591).
 *
 * ФАКТ (прод 03.12.2026, имя здесь выдуманное): на звонке клиент сказал «я уже говорил с вашим представителем Фаррухом», агент переспросила
 * «ваш сотрудник Фаррух, да?», и автозаполнение записало клиенту имя «Фаррух». Себя клиент на этом звонке не называл.
 * Промт просил «только то, что клиент сказал о СЕБЕ», но промт — просьба, а не гарантия (ai/replyGuards.ts): в
 * описании поля к тому же стоял пример «я Фаррух». Из 72 автозаполненных имён за 30 дней 7 совпали с именами сотрудников.
 *
 * Правило (чистое, без базы). Имя отбрасывается, только если хоть одно его слово — имя ДЕЙСТВУЮЩЕГО сотрудника и:
 *  - в реплике КЛИЕНТА это имя стоит рядом со словами о сотруднике («ваш сотрудник», «представителем», «говорил с»,
 *    «коргари шумо», «бо Фаррух гап задам»), или
 *  - АГЕНТ представился этим именем («меня зовут Фаррух», «ман Фаррух»). Прочие реплики агента не в счёт: «Фаррух, я вам
 *    звонила» — агент обращается к клиенту.
 * Реплики бота не в счёт вовсе («Спасибо, Фаррух! Наш агент свяжется» — бот обращается к клиенту).
 * И главное: если клиент где-либо сам назвал себя этим именем («меня зовут Фаррух», «ман Фаррух», «исми ман Фаррух»,
 * «Фаррух говорит») — это тёзка сотрудника, имя остаётся. Ошибка в сторону заглушки безопасна: заглушку CRM потом
 * заменит настоящим именем (lib/placeholderName.ts), а чужое имя не тронет никогда.
 *
 * `\w`/`\b` по кириллице в JS молчат (CLAUDE.md, «ловушки»), поэтому слова режутся по `\p{L}`.
 */
import { foldTajikLetters } from "./adTemplateOpener.js";

/** Слова рядом с именем в реплике клиента, которые говорят «это ваш сотрудник», — начала слов (свёрнутые, ҳ→х). */
const STAFF_CONTEXT_STEMS: readonly string[] = [
  // ru: «представителем», «сотрудник», «агент», «риелтор», «менеджер» («ваш» — отдельно, только ПЕРЕД именем)
  "представител", "сотрудник", "агент", "риелтор", "риэлтор", "маклер", "менеджер",
  // ru: «говорил / разговаривал / общался / созванивался с Фаррухом», «мне звонил Фаррух»
  "говорил", "разговарива", "общал", "созвани", "звонил",
  // tg: «коргари шумо», «корманд», «намояндаи шумо», «агенти шумо» («бо Фаррух гап задам» — отдельным правилом)
  "коргар", "корманд", "намоянд",
];
/** «Ваш» говорит о сотруднике только перед именем («ваш сотрудник Фаррух»); «Фаррух, ваш номер мне дали» — нет. */
const BEFORE_NAME_STEMS: readonly string[] = ["ваш"];
/** «Агентство» — не «агент»: «это агентство? меня зовут Зарина» — клиент называет себя. */
const NOT_CONTEXT_STEMS: readonly string[] = ["агентств"];
/** Перед именем: «меня зовут Фаррух», «я Фаррух», «ман Фаррух», «исми ман Фаррух», «номам Фаррух» — человек назвал себя. */
const SELF_INTRO_BEFORE: ReadonlySet<string> = new Set(["ман", "манам", "зовут", "я", "это", "номам", "исмам", "номи", "исми"]);
/** После имени: «Фаррух говорит», «Фаррух беспокоит» — так называют себя по телефону. */
const SELF_INTRO_AFTER: ReadonlySet<string> = new Set(["говорит", "беспокоит", "звонит", "хастам"]);
/** Окончания, с которыми имя встречается в речи: «Фаррухом», «Фарруху», «Фарруха», «Фаррухчон», «Фаррухро». */
const NAME_SUFFIXES: readonly string[] = ["", "ом", "ем", "у", "ю", "а", "я", "е", "ой", "ым", "ов", "чон", "джон", "ро", "и", "ча"];
/** В имени сотрудника бывают служебные пометки («Зарина РОП») — это не имя. */
const NOT_A_STAFF_NAME: ReadonlySet<string> = new Set(["роп", "агент", "директор", "админ", "менеджер", "стажер", "стажёр", "офис"]);
const WINDOW = 3;
const SPEAKER_LABEL = /^\s*(агент|клиент|бот|оператор)\s*:/iu;
/** Начало расшифровки звонка в склейке разговора (ai/cardFill.ts) — метка прошлой реплики дальше не тянется. */
const SECTION_HEADER = /^\s*\[/u;

type Speaker = "client" | "agent" | "bot" | null;

function fold(word: string): string {
  return foldTajikLetters(word).replace(/ё/g, "е");
}

function words(text: string): string[] {
  return (text.match(/\p{L}+/gu) ?? []).map(fold);
}

function isContext(token: string, stems: readonly string[]): boolean {
  return stems.some(stem => token.startsWith(stem)) && !NOT_CONTEXT_STEMS.some(stem => token.startsWith(stem));
}

/** Свёрнутые имена действующих сотрудников: каждое слово ФИО от трёх букв, кроме служебных пометок. */
export function staffNameKeys(fullNames: readonly string[]): Set<string> {
  const keys = new Set<string>();
  for (const full of fullNames) {
    for (const w of words(full)) if (w.length >= 3 && !NOT_A_STAFF_NAME.has(w)) keys.add(w);
  }
  return keys;
}

function tokenIsName(token: string, name: string): boolean {
  if (!token.startsWith(name)) return false;
  return NAME_SUFFIXES.includes(token.slice(name.length));
}

function speakerOf(label: string | undefined): Speaker {
  switch (label?.toLowerCase()) {
    case "клиент": return "client";
    case "агент": case "оператор": return "agent";
    case "бот": return "bot";
    default: return null;
  }
}

/**
 * Реплики разговора с говорящим. Строка без метки продолжает реплику предыдущей метки (многострочное сообщение бота
 * или клиента); до первой метки и после заголовка звонка — неизвестный говорящий, он считается клиентом (переписка).
 */
function speakerLines(text: string): Array<{ speaker: Speaker; tokens: string[] }> {
  const out: Array<{ speaker: Speaker; tokens: string[] }> = [];
  let current: Speaker = null;
  for (const line of text.split(/\r?\n/)) {
    if (SECTION_HEADER.test(line)) { current = null; continue; }
    const label = SPEAKER_LABEL.exec(line);
    if (label) current = speakerOf(label[1]);
    out.push({ speaker: current, tokens: words(label ? line.slice(label[0].length) : line) });
  }
  return out;
}

/**
 * Имя клиента-кандидата на самом деле имя сотрудника, которого упомянули как сотрудника.
 * `text` — разговор целиком (переписка и расшифровки с метками «Клиент:»/«Агент:»/«Бот:»), `staffKeys` — staffNameKeys().
 */
export function nameMentionedAsStaff(name: string, text: string, staffKeys: ReadonlySet<string>): boolean {
  const nameWords = words(name).filter(w => staffKeys.has(w));
  if (nameWords.length === 0 || !text.trim()) return false;
  let staff = false;
  for (const { speaker, tokens } of speakerLines(text)) {
    if (speaker === "bot") continue;
    for (let i = 0; i < tokens.length; i++) {
      if (!nameWords.some(n => tokenIsName(tokens[i], n))) continue;
      // Самопредставление — только в именительном: «я Фаррух», но не «я Фарруху звонил».
      const nominative = nameWords.includes(tokens[i]);
      const selfIntro = nominative && ((i > 0 && SELF_INTRO_BEFORE.has(tokens[i - 1])) || SELF_INTRO_AFTER.has(tokens[i + 1] ?? ""));
      if (speaker === "agent") {
        if (selfIntro) staff = true;
        continue;
      }
      // Клиент сам назвал себя этим именем — тёзка сотрудника, имя его, что бы ни было в разговоре дальше.
      if (selfIntro) return false;
      const before = tokens.slice(Math.max(0, i - WINDOW), i);
      const after = tokens.slice(i + 1, i + 1 + WINDOW);
      if (before.some(t => isContext(t, STAFF_CONTEXT_STEMS) || isContext(t, BEFORE_NAME_STEMS))) staff = true;
      else if (after.some(t => isContext(t, STAFF_CONTEXT_STEMS))) staff = true;
      // «бо Фаррух гап задам» — «говорил с Фаррухом» по-таджикски; «Фаррух ака, гап занем?» — обращение, не в счёт.
      else if (i > 0 && tokens[i - 1] === "бо" && after.some(t => t === "гап")) staff = true;
    }
  }
  return staff;
}

/** То же, сразу ответом «какое имя писать»: имя сотрудника → null, иначе имя как было. */
export function dropStaffName(name: string | null, text: string, staffKeys: ReadonlySet<string>): string | null {
  return name && nameMentionedAsStaff(name, text, staffKeys) ? null : name;
}
