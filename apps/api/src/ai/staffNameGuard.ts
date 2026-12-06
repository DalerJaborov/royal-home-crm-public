/**
 * ИМЯ СОТРУДНИКА — НЕ ИМЯ КЛИЕНТА (06.12.2026, разбор заявки 03.12, пункт 6 плана).
 *
 * ФАКТ (прод 03.12.2026, имя здесь выдуманное): на звонке клиент сказал «я уже говорил с вашим представителем Фаррухом», агент переспросила
 * «ваш сотрудник Фаррух, да?», и автозаполнение записало клиенту имя «Фаррух». Себя клиент на этом звонке не называл.
 * Промт просил «только то, что клиент сказал о СЕБЕ», но промт — просьба, а не гарантия (ai/replyGuards.ts): в
 * описании поля к тому же стоял пример «я Фаррух». Из 72 автозаполненных имён за 30 дней 7 совпали с именами сотрудников.
 *
 * Правило (чистое, без базы): имя отбрасывается, если хоть одно его слово — имя ДЕЙСТВУЮЩЕГО сотрудника и в разговоре
 * это имя стоит рядом со словами о сотруднике («ваш», «представитель», «сотрудник», «агент», «коргар», «говорил с»,
 * «гап задам») или в реплике самого агента рядом с «ман / меня зовут / я» (агент представился). Настоящий тёзка,
 * сказавший «ман Фаррух» без этих слов вокруг, имя сохраняет. Ошибка в сторону заглушки безопасна: заглушку CRM потом
 * заменит настоящим именем (lib/placeholderName.ts), а чужое имя не тронет никогда.
 *
 * `\w`/`\b` по кириллице в JS молчат (CLAUDE.md, «ловушки»), поэтому слова режутся по `\p{L}`.
 */
import { foldTajikLetters } from "./adTemplateOpener.js";

/** Слова рядом с именем, которые говорят «это наш сотрудник», — начала слов (свёрнутые, ҳ→х и т. п.). */
const STAFF_CONTEXT_STEMS: readonly string[] = [
  // ru: «представителем», «сотрудник», «агент», «риелтор», «менеджер» («ваш» — отдельно, только ПЕРЕД именем)
  "представител", "сотрудник", "агент", "риелтор", "риэлтор", "маклер", "менеджер",
  // ru: «говорил / разговаривал / общался / созванивался с Фаррухом», «мне звонил Фаррух»
  "говорил", "разговарива", "общал", "созвани", "звонил",
  // tg: «коргари шумо», «корманд», «намояндаи шумо», «агенти шумо», «бо Фаррух гап задам»
  "коргар", "корманд", "намоянд", "гап",
];
/** «Ваш» говорит о сотруднике только перед именем («ваш сотрудник Фаррух»); «Фаррух, ваш номер мне дали» — нет. */
const BEFORE_NAME_STEMS: readonly string[] = ["ваш"];
/** «Агентство» — не «агент»: «это агентство? меня зовут Зарина» — клиент называет себя. */
const NOT_CONTEXT_STEMS: readonly string[] = ["агентств"];

function isContext(token: string, stems: readonly string[]): boolean {
  return stems.some(stem => token.startsWith(stem)) && !NOT_CONTEXT_STEMS.some(stem => token.startsWith(stem));
}
/** Реплика агента: «ман Фаррух», «меня зовут Фаррух», «я Фаррух», «это Фаррух» — агент назвал себя. */
const SELF_INTRO_WORDS: ReadonlySet<string> = new Set(["ман", "манам", "зовут", "я", "это", "номам", "исмам"]);
/** Окончания, с которыми имя встречается в речи: «Фаррухом», «Фарруху», «Фарруха», «Фаррухчон», «Фаррухро». */
const NAME_SUFFIXES: readonly string[] = ["", "ом", "ем", "у", "ю", "а", "я", "е", "ой", "ым", "ов", "чон", "джон", "ро", "и", "ака", "ча"];
/** В имени сотрудника бывают служебные пометки («Зарина РОП») — это не имя. */
const NOT_A_STAFF_NAME: ReadonlySet<string> = new Set(["роп", "агент", "директор", "админ", "менеджер", "стажер", "стажёр", "офис"]);
const WINDOW = 3;
const SPEAKER_LABEL = /^\s*(агент|клиент|бот|оператор)\s*:/iu;

function fold(word: string): string {
  return foldTajikLetters(word).replace(/ё/g, "е");
}

function words(text: string): string[] {
  return (text.match(/\p{L}+/gu) ?? []).map(fold);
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

/**
 * Имя клиента-кандидата на самом деле имя сотрудника, которого клиент или агент упомянули как сотрудника.
 * `text` — разговор целиком (переписка и расшифровки с метками «Агент:»/«Клиент:»), `staffKeys` — staffNameKeys().
 */
export function nameMentionedAsStaff(name: string, text: string, staffKeys: ReadonlySet<string>): boolean {
  const nameWords = words(name).filter(w => staffKeys.has(w));
  if (nameWords.length === 0 || !text.trim()) return false;
  for (const line of text.split(/\r?\n/)) {
    const label = SPEAKER_LABEL.exec(line)?.[1]?.toLowerCase() ?? null;
    const tokens = words(line.replace(SPEAKER_LABEL, " "));
    for (let i = 0; i < tokens.length; i++) {
      if (!nameWords.some(n => tokenIsName(tokens[i], n))) continue;
      const selfIntro = i > 0 && SELF_INTRO_WORDS.has(tokens[i - 1]);
      // Агент сам представился этим именем — это его имя, а не клиента.
      if (label === "агент") {
        if (selfIntro) return true;
      } else if (selfIntro) {
        // Клиент назвал себя («я Фаррух, звонил вам вчера», «ман Фаррух») — тёзка сотрудника, имя его.
        continue;
      }
      const before = tokens.slice(Math.max(0, i - WINDOW), i);
      const after = tokens.slice(i + 1, i + 1 + WINDOW);
      if (before.some(t => isContext(t, STAFF_CONTEXT_STEMS) || isContext(t, BEFORE_NAME_STEMS))) return true;
      if (after.some(t => isContext(t, STAFF_CONTEXT_STEMS))) return true;
    }
  }
  return false;
}

/** То же, сразу ответом «какое имя писать»: имя сотрудника → null, иначе имя как было. */
export function dropStaffName(name: string | null, text: string, staffKeys: ReadonlySet<string>): string | null {
  return name && nameMentionedAsStaff(name, text, staffKeys) ? null : name;
}
