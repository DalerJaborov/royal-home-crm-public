/**
 * КАК БОТ НАЗЫВАЕТ СОТРУДНИКА КЛИЕНТУ — ОДНО МЕСТО (решение владельца 10.12.2026).
 *
 * Клиенту бот говорит «специалист» (по-русски) и «мутахассис» (по-таджикски), а не «агент»:
 * «Ба агент расондам» → «Ба мутахассис расондам», «агенти мо занг мезанад» → «мутахассиси мо занг
 * мезанад», «агент свяжется» → «специалист свяжется». Прежнее правило (01.08.2026: «мутахассис» →
 * «агент») отменено.
 *
 * Внутри CRM (пуши сотрудникам, экраны, Telegram сотрудников, имена в коде, значения базы) «агент»
 * остаётся: правило только про текст клиенту.
 *
 * Слово «агентство», «агентӣ», «агентии» (агентство) сюда не попадает: граница слова своя, буквенная.
 * Должность из вакансии («агент по продажам», «агенти фурӯш») — название вакансии, его не трогаем.
 */

const LETTER = "А-Яа-яЁёӢӣӮӯҚқҒғҲҳҶҷ";
const FORM = "(?:ами|ах|ам|ов|ом|ы|у|а|е|и|он)?";

/** Слово «агент» в любой форме (русской или таджикской) отдельным словом. */
export const AGENT_WORD_SOURCE = `(?<![${LETTER}])[Аа]гент${FORM}(?![${LETTER}])`;
const AGENT_WORD = new RegExp(`(?<![${LETTER}])([Аа])гент(ами|ах|ам|ов|ом|ы|у|а|е|и|он)?(?![${LETTER}])`, "gu");
/** Название должности из вакансии — не про того, кто позвонит клиенту. */
const POSITION_TITLE = /^\s+(?:по\s+продаж|по\s+недвижимост|фур[ӯу]ш)/iu;

const TAJIK_HINT = new RegExp(
  `[ӢӣӮӯҚқҒғҲҳҶҷ]|(?<![${LETTER}])(?:мо|ба|бо|шумо|аст|худаш|занг|мезанад|мегӯяд|мерасонам|расондам|мебинад|навиштам|` +
  `гуфтам|медиҳам|мефиристад|тамос|мегирад|аниқ|инро|кадом|нест|барои|агар)(?![${LETTER}])`, "iu");

const RU: Record<string, string> = { "": "специалист", а: "специалиста", у: "специалисту", ом: "специалистом", е: "специалисте",
  ы: "специалисты", ов: "специалистов", ам: "специалистам", ами: "специалистами", ах: "специалистах" };
const TG: Record<string, string> = { "": "мутахассис", и: "мутахассиси", он: "мутахассисон" };

/** Предложение вокруг слова: язык решает оно, а не вся реплика (в одной реплике бывают оба языка). */
function sentenceAround(text: string, at: number): string {
  const start = Math.max(text.lastIndexOf(".", at), text.lastIndexOf("!", at), text.lastIndexOf("?", at), text.lastIndexOf("\n", at)) + 1;
  const ends = [".", "!", "?", "\n"].map(mark => text.indexOf(mark, at)).filter(i => i >= 0);
  return text.slice(start, ends.length ? Math.min(...ends) : text.length);
}

/**
 * «агент» → «специалист» / «мутахассис» с той же формой и заглавной буквой. Язык — по предложению
 * (таджикские буквы и слова), форма «агенти»/«агентон» — всегда таджикская. «с агентом» → «со специалистом».
 */
export function replaceAgentWord(text: string): string {
  const out = text.replace(AGENT_WORD, (match: string, cap: string, suffix: string | undefined, offset: number, whole: string) => {
    const tail = suffix ?? "";
    if (POSITION_TITLE.test(whole.slice(offset + match.length, offset + match.length + 24))) return match;
    const tajik = tail === "и" || tail === "он" || (tail === "" && TAJIK_HINT.test(sentenceAround(whole, offset)));
    const word = tajik ? TG[tail] : RU[tail];
    if (!word) return match;
    return cap === "А" ? word[0].toUpperCase() + word.slice(1) : word;
  });
  return out.replace(new RegExp(`(?<![${LETTER}])([Сс])(\\s+)(специалист(?:ом|ами))(?![${LETTER}])`, "gu"), "$1о$2$3");
}

/** Есть ли в тексте «агент» отдельным словом (кроме названия должности). */
export function hasAgentWord(text: string): boolean {
  for (const m of text.matchAll(AGENT_WORD)) {
    if (!POSITION_TITLE.test(text.slice((m.index ?? 0) + m[0].length, (m.index ?? 0) + m[0].length + 24))) return true;
  }
  return false;
}

/** Найденные формы слова «агент» (в нижнем регистре, без повторов). */
export function agentWordsIn(text: string): string[] {
  const found: string[] = [];
  for (const m of text.matchAll(AGENT_WORD)) {
    if (POSITION_TITLE.test(text.slice((m.index ?? 0) + m[0].length, (m.index ?? 0) + m[0].length + 24))) continue;
    const word = m[0].toLowerCase();
    if (!found.includes(word)) found.push(word);
  }
  return found;
}
