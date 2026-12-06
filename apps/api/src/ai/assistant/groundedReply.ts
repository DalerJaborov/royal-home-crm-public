import type { GeminiGroundedResult } from "../geminiClient.js";

/**
 * ВИД СПРАВОЧНОГО ОТВЕТА С ПОИСКОМ GOOGLE (06.12.2026, жалоба владельца: Шабнам на «нет ли новых законов?» прислала
 * простыню и под ней по пять-семь раз одно и то же «spinform.ru, https://vertexaisearch.cloud.google.com/grounding-api-redirect/…»).
 *
 * Что было не так:
 *  - Google отдаёт вместо адреса сайта длинную служебную ссылку-переадресацию (grounding-api-redirect). Человеку она
 *    ничего не говорит, а в Telegram занимает полэкрана;
 *  - один и тот же сайт приходил несколько раз с разными такими ссылками, дедуп шёл по ссылке, а не по сайту;
 *  - длина ответа никак не ограничивалась.
 *
 * Теперь: источник — это название сайта (его дал Google в `title`, обычно домен), без ссылки; одинаковые сайты склеены;
 * не больше трёх; текст при длинном ответе обрезается по границе предложения. Правило «цифре без источника не верят»
 * сохранено: сайты названы, а если Google источников не приложил — это сказано прямо.
 */

/** Системный промт для grounded-ответа — короче основного: здесь нет ни инструментов
 *  CRM, ни правил про ссылки на карточки, только сам справочный вопрос.
 *  Живёт здесь, а не в assistant.ts, чтобы тест видел ВЕСЬ текст: 06.12 в трёх строках пропал «+», константа молча
 *  оборвалась на середине, и новые правила (длина, номера законов, без ссылок) не доходили до модели. */
export const GROUNDED_SYSTEM_PROMPT = [
  "Ты отвечаешь на справочный вопрос сотрудника риелторского агентства в Душанбе (Таджикистан) о рынке",
  "недвижимости, законах, налогах, ипотеке или процедурах сделок. Отвечай кратко на языке сотрудника, строго по",
  "актуальным данным из поиска — не выдумывай цифры, ставки и факты. Источник называй кратко («по данным …»), у цифр",
  "указывай дату данных. Делай не больше 4–5 поисковых запросов. Не нашла — так и скажи, без догадок. Обычный текст, без markdown-разметки.",
  "Ответ — как живая коллега в переписке: самое важное, не больше 5–6 коротких предложений (около 700 знаков), без нумерованных простыней.",
  "Номера законов, постановлений и даты принятия называй только если они написаны в найденных источниках дословно, иначе не называй;",
  "про закон добавь короткий совет проверить точный текст на сайте adlia.tj (на языке ответа).",
  "Адреса сайтов и ссылки в текст не вставляй: источники приложатся сами.",
].join(" ");

/** Длиннее этого справочный ответ в чате — уже простыня. Режем по границе предложения. */
export const GROUNDED_TEXT_MAX_CHARS = 1100;
export const GROUNDED_SOURCES_MAX = 3;

/** Служебные адреса Google, которые нельзя показывать человеку. */
const REDIRECT_HOST_RE = /(^|\.)vertexaisearch\.cloud\.google\.com$/iu;

function hostOf(url: string): string | null {
  try {
    const host = new URL(url).hostname.replace(/^www\./iu, "");
    return host && !REDIRECT_HOST_RE.test(host) ? host : null;
  } catch {
    return null;
  }
}

/** Название сайта для человека: title от Google (обычно домен) или домен из адреса; без служебной переадресации. */
export function sourceLabel(source: { url: string; title?: string }): string | null {
  const title = source.title?.trim().replace(/^www\./iu, "");
  if (title && !/^https?:\/\//iu.test(title) && title.length <= 80) return title;
  return hostOf(source.url);
}

/** Уникальные названия сайтов (без учёта регистра), не больше `max`, в порядке появления. */
export function uniqueSourceLabels(sources: Array<{ url: string; title?: string }>, max = GROUNDED_SOURCES_MAX): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const s of sources) {
    const label = sourceLabel(s);
    if (!label) continue;
    const key = label.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(label);
    if (out.length >= max) break;
  }
  return out;
}

/** Обрезать по границе предложения (или абзаца), если текст длиннее предела. Не режет посреди слова и числа. */
export function clampGroundedText(text: string, max = GROUNDED_TEXT_MAX_CHARS): string {
  const clean = text.replace(/\n{3,}/gu, "\n\n").trim();
  if (clean.length <= max) return clean;
  const head = clean.slice(0, max);
  // Последняя точка/«!»/«?» после которой идёт пробел или перенос, но не «№ 2241.» и не «п. 3».
  let cut = -1;
  const re = /[.!?…](?=\s|$)/gu;
  for (let m = re.exec(head); m; m = re.exec(head)) {
    const before = head.slice(Math.max(0, m.index - 3), m.index);
    if (/(?:\bп|\bст|\bт|\bг|\bр|№|\d)$/iu.test(before) && m[0] === ".") continue;
    cut = m.index + 1;
  }
  const minKeep = Math.floor(max * 0.5);
  if (cut >= minKeep) return head.slice(0, cut).trim();
  const space = head.lastIndexOf(" ");
  return `${head.slice(0, space > minKeep ? space : max).trim()}…`;
}

export function formatGroundedReply(result: GeminiGroundedResult, tajik = false): string {
  const text = clampGroundedText(result.text);
  const labels = uniqueSourceLabels(result.sources);
  if (labels.length === 0) {
    return tajik
      ? `${text}\n\n(Google манбаъҳоро замима накард, шояд ҷавоб бе ҷустуҷӯ дода шудааст.)`
      : `${text}\n\n(Источники не приложены Google, возможно, ответ дан без обращения к поиску.)`;
  }
  return `${text}\n\n${tajik ? "Манбаъҳо" : "Источники"}: ${labels.join(", ")}`;
}
