import { dushanbeDayKey, dushanbeHour } from "@royal-home/shared";
import { cronSkipped } from "../cronTickContext.js";
import { BW, EW } from "../../ai/wordBoundary.js";
import { prisma } from "../../db.js";
import { SHABNAM_PERSONA } from "../../ai/assistant/personaStyle.js";
import { callGemini } from "../../ai/geminiClient.js";
import { embedTextsBatch } from "../../ai/embeddings.js";
import { neutralizeFence } from "../../ai/untrustedContent.js";
import { escapeHtml } from "../../telegram/assistantReply.js";
import { automationSwitchOn } from "../automationSwitches.js";
import { describeError } from "../describeError.js";
import { logSystemError } from "../systemError.js";
import { claimsUnperformedAction } from "../shabnamLife/publishGuards.js";
import { cleanLifeText, LIFE_REPEAT_SIMILARITY, maxSimilarity, repeatsOpening } from "../shabnamLife/checks.js";
import { groupPostExists, postToTeamGroup, recentGroupTexts, resolveTeamGroupChatId, type GroupPostStatus } from "./groupDoor.js";

/**
 * СОВЕТ И МЫСЛЬ ДНЯ В ГРУППУ КОМАНДЫ (12.12.2026). Директор попросил в рабочей группе «каждый день отправлять полезные
 * советы, рекомендации и мотивирующие цитаты»; такой функции не было, а «Мысли Шабнам» — закрытый журнал для владельца
 * (lib/shabnamLife/*), к советам отношения не имеет.
 *
 * Раз в день в 09:00 по Душанбе, одно короткое сообщение: практичный совет по работе агента и одна своя мысль на день.
 * Тема — из фиксированного ротационного списка (по номеру дня, не случайно), язык — по чётности дня. Слова пишет модель,
 * а что можно отправить, решает код: без цифр, телефонов, ссылок, «ты», «—», чужих цитат; повтор недавнего (то же
 * начало или похожесть по смыслу) не уходит. Отправка — только дверь postToTeamGroup (журнал, «помолчи», проверки).
 * Рубильник shabnamDailyTipEnabled. Редко беспокоим: ровно одно сообщение в сутки (dedupKey по дню Душанбе).
 */

/** Темы по кругу. Семь (нечётно): с чередованием двух языков одна тема попадает на оба языка. */
export const DAILY_TIP_TOPICS = [
  "звонок клиенту: как начать разговор и выяснить, что человеку на самом деле нужно",
  "показ: подготовка, встреча клиента, что сказать в конце и о чём договориться",
  "возражения клиента («дорого», «подумаю», «посмотрю другие»): как отвечать спокойно и по делу",
  "повторный контакт: как вернуться к клиенту, который замолчал, не надоедая ему",
  "работа с собственником: честный разговор о цене, сроках и обратной связи по показам",
  "вежливость и тон: как говорить с клиентом и с коллегами, чтобы им хотелось продолжить",
  "порядок в CRM: записывать итог звонка и следующий шаг сразу, пока не забылось",
] as const;

export type DailyTipLanguage = "ru" | "tg";

/** Номер суток по Душанбе (целое число): от него зависят тема и язык, одинаково на любом сервере. */
export function dailyTipDayNumber(now: Date): number {
  const [y, m, d] = dushanbeDayKey(now).split("-").map(Number) as [number, number, number];
  return Math.floor(Date.UTC(y, m - 1, d) / 86_400_000);
}

export function dailyTipTopic(now: Date): string {
  return DAILY_TIP_TOPICS[dailyTipDayNumber(now) % DAILY_TIP_TOPICS.length]!;
}

/** Чётный день русский, нечётный таджикский. */
export function dailyTipLanguage(now: Date): DailyTipLanguage {
  return dailyTipDayNumber(now) % 2 === 0 ? "ru" : "tg";
}

export const DAILY_TIP_MAX_CHARS = 500;
const DAILY_TIP_SCHEMA = {
  type: "object",
  properties: {
    tip: { type: "string", description: "Практичный совет, 1-3 коротких предложения" },
    thought: { type: "string", description: "Одна короткая мысль на день своими словами, 1 предложение" },
  },
  required: ["tip", "thought"],
};

const RU_RULES = "Пиши по-русски, на «вы».";
const TG_RULES = [
  "Пиши по-таджикски, тепло и по-живому, на «шумо», глаголы во множественном числе («мекунед», «гӯед»).",
  "Литературная форма обычным письмом с буквами ҳ ҷ қ ғ ӯ ӣ. Без узбекизмов, без книжных «лутфан» и «безаҳмат» (вместо них «бемалол» или без вежливого слова). Слова, в которых не уверена, не придумывай: выбери простое. Клиент по-таджикски «мизоҷ» («мизоҷон», «мизоҷро»), узбекское «миҷоз» не пиши.",
  "Живые фразы вроде «Субҳ ба хайр», «Раҳмат», «Барори кор», «Саломат бошед» можно, но не начинай каждый день одинаково.",
].join(" ");

function systemFor(language: DailyTipLanguage): string {
  return `${SHABNAM_PERSONA}

Сейчас ты пишешь в рабочую группу команды агентов по недвижимости в Душанбе своё утреннее сообщение: один практичный совет и одну короткую мысль на день. Об этом тебя попросил директор. Ты пишешь сама, никого не ждёшь и ни на что не отвечаешь.
${language === "tg" ? TG_RULES : RU_RULES}
Правила текста:
- Совет конкретный и выполнимый сегодня: что сделать или сказать, а не общие слова. Опирайся на обычную практику работы агента в Таджикистане, ничего не выдумывай про Royal Home, клиентов и коллег.
- Мысль на день только твоя, своими словами, одно предложение. Никаких цитат, афоризмов и «как говорил такой-то», не ссылайся на авторов, книги и пословицы.
- Никаких цифр и статистики («80% клиентов», «за 3 минуты»), никаких фактов и обещаний «исследования показывают».
- Без телефонов, ссылок, имён коллег и клиентов. Строго на «вы» и «шумо», никогда на «ты».
- Без длинного тире, без восклицательных знаков подряд, без шаблонных вступлений («Конечно!», «Друзья!», «Дорогие коллеги!»). Не называй себя ИИ. Не пиши, что ты что-то отправила или сделаешь.
- Всё вместе короче четырёхсот знаков. Смайлик не больше одного и не в конце.
Ответь строго по схеме: tip и thought.`;
}

const NUMBERS = /\d/u;
// Границы слов по кириллице только через BW/EW (`\b` и `\w` по русскому и таджикскому молчат, ai/wordBoundary.ts).
const BORROWED = new RegExp(`${BW}(?:как\\s+(?:говорил|говорила|сказал|сказала|писал|писала|говорится)|гласит|мудрец|философ|пословиц\\p{L}*|цитат\\p{L}*|афоризм\\p{L}*|гуфт(?:а|ааст)?|мегӯянд|мегуянд|гуфтаанд)${EW}`, "iu");

export type DailyTipBlock = "empty" | "too-long" | "link" | "phone" | "informal" | "digits" | "borrowed" | "action-claim" | "opening" | "repeat";

/** Приводит смайлики к правилу (не больше одного и не в конце): лишние и последний в конце убираются. */
function fixEmoji(text: string): string {
  const mark = /\p{Extended_Pictographic}\uFE0F?(?:\u200D\p{Extended_Pictographic}\uFE0F?)*/gu;
  let seen = 0;
  let out = text.replace(mark, (m) => (++seen > 1 ? "" : m));
  out = out.replace(/[\s\p{Extended_Pictographic}\uFE0F\u200D]*$/u, (tail) => (/\p{Extended_Pictographic}/u.test(tail) ? "" : tail));
  return out.replace(/[ \t]+\n/gu, "\n").replace(/[ \t]{2,}/gu, " ").trim();
}

/**
 * Чистая проверка собранного сообщения (без базы и модели): возвращает чистый текст или причину отказа.
 * Длинное тире становится запятой (cleanLifeText), смайлики приводятся к правилу, остальное блокируется.
 */
export function checkDailyTipText(tip: string, thought: string): { text: string } | { blocked: DailyTipBlock } {
  const joined = [tip, thought].map((p) => (p ?? "").trim()).filter(Boolean).join("\n\n");
  const cleaned = cleanLifeText(joined);
  if ("blocked" in cleaned) {
    const reason = cleaned.blocked;
    return { blocked: reason === "empty" ? "empty" : reason === "too-long" ? "too-long" : reason === "link" ? "link" : reason === "phone" ? "phone" : "informal" };
  }
  const text = fixEmoji(cleaned.text);
  if (!text) return { blocked: "empty" };
  if (text.length > DAILY_TIP_MAX_CHARS) return { blocked: "too-long" };
  if (NUMBERS.test(text)) return { blocked: "digits" };
  if (BORROWED.test(text)) return { blocked: "borrowed" };
  if (claimsUnperformedAction(text)) return { blocked: "action-claim" };
  return { text };
}

export type DailyTipOutcome =
  | { kind: "sent" }
  | { kind: "skip"; reason: "off" | "no-group" | "muted" | "already" | "window" }
  | { kind: "failed"; reason: string }
  | { kind: "door"; status: GroupPostStatus };

function plainOf(html: string): string {
  return html.replace(/<[^>]+>/gu, "").trim();
}

/**
 * Прошлое сообщение — совет и мысль раздельно (в группу они уходят через пустую строку, checkDailyTipText).
 * 23.12.2026 (охота на ошибки 22.12): модель видела прошлые тексты целиком, обрезанными до 140 знаков, и мысль после
 * длинного совета не видела вовсе, поэтому мысли повторялись. Теперь мысли показываются отдельно и сверяются отдельно.
 */
export function splitDailyTip(text: string): { tip: string; thought: string } {
  const parts = text.split(/\n\s*\n/u).map((p) => p.trim()).filter(Boolean);
  if (parts.length < 2) return { tip: parts[0] ?? "", thought: "" };
  return { tip: parts.slice(0, -1).join(" "), thought: parts.at(-1)! };
}

/** Мысль дня повторяет недавнюю мысль: то же начало или похожесть по смыслу ≥ порога. */
async function thoughtRepeatBlock(text: string, recentHtml: readonly string[]): Promise<"thought" | null> {
  const thought = splitDailyTip(text).thought;
  const past = recentHtml.map((t) => splitDailyTip(plainOf(t)).thought).filter(Boolean);
  if (!thought || !past.length) return null;
  if (repeatsOpening(thought, past)) return "thought";
  const vectors = await embedTextsBatch([thought, ...past], "RETRIEVAL_DOCUMENT", { ledger: "shabnam-daily-tip" }).catch(() => null);
  if (!vectors) return null;
  const [own, ...others] = vectors;
  return maxSimilarity(own ?? null, others.filter((v): v is number[] => Array.isArray(v))) >= LIFE_REPEAT_SIMILARITY ? "thought" : null;
}

/** Повтор недавних: то же начало из трёх слов или похожесть по смыслу ≥ порога (проверки «жизни Шабнам»). */
async function repeatBlock(text: string, recentHtml: readonly string[]): Promise<"opening" | "repeat" | null> {
  const recent = recentHtml.map(plainOf).filter(Boolean);
  if (!recent.length) return null;
  if (repeatsOpening(text, recent)) return "opening";
  const vectors = await embedTextsBatch([text, ...recent], "RETRIEVAL_DOCUMENT", { ledger: "shabnam-daily-tip" }).catch(() => null);
  if (!vectors) return null;
  const [own, ...others] = vectors;
  return maxSimilarity(own ?? null, others.filter((v): v is number[] => Array.isArray(v))) >= LIFE_REPEAT_SIMILARITY ? "repeat" : null;
}

const ATTEMPTS = 3;
/** Обычный час отправки: 09:00 по Душанбе; тики после него (до конца часа окна) досылают, если утром не вышло. */
export const DAILY_TIP_FIRST_HOUR = 9;
export const DAILY_TIP_LAST_HOUR = 11;

/**
 * Один тик. Ничего не бросает наружу: сбой модели или базы — запись в журнал ошибок и тихий пропуск (завтра новый день).
 * `generate` и `now` подменяются в тестах.
 */
export async function runDailyTip(
  now = new Date(),
  deps: { generate?: (system: string, user: string) => Promise<{ tip?: string; thought?: string } | null> } = {},
): Promise<DailyTipOutcome> {
  try {
    if (!(await automationSwitchOn("shabnamDailyTipEnabled"))) return cronSkipped("off", "выключатель", { kind: "skip", reason: "off" });
    const hour = dushanbeHour(now);
    if (hour < DAILY_TIP_FIRST_HOUR || hour >= DAILY_TIP_LAST_HOUR) return cronSkipped("hours", "не тот час", { kind: "skip", reason: "window" });
    const chatId = await resolveTeamGroupChatId();
    if (!chatId) return { kind: "skip", reason: "no-group" };
    const day = dushanbeDayKey(now);
    const dedupKey = `daily-tip:${day}`;
    if (await groupPostExists(dedupKey)) return { kind: "skip", reason: "already" };
    const group = await prisma.assistantTelegramGroup.findUnique({ where: { chatId }, select: { proactiveMutedUntil: true } });
    if (group?.proactiveMutedUntil && group.proactiveMutedUntil > now) return { kind: "skip", reason: "muted" };

    const language = dailyTipLanguage(now);
    const topic = dailyTipTopic(now);
    const recent = await recentGroupTexts("daily_tip", 30);
    const system = systemFor(language);
    const generate = deps.generate ?? ((sys: string, user: string) => callGemini<{ tip?: string; thought?: string }>({
      endpoint: "shabnam-daily-tip",
      system: sys,
      user,
      signal: AbortSignal.timeout(30_000),
      maxTokens: 500,
      schema: DAILY_TIP_SCHEMA,
    }));
    let lastReason = "no-text";
    let hint = "";
    for (let attempt = 0; attempt < ATTEMPTS; attempt++) {
      const past = recent.slice(0, 8).map((t) => splitDailyTip(plainOf(t)));
      const tips = past.map((p) => p.tip).filter(Boolean), thoughts = past.map((p) => p.thought).filter(Boolean);
      const user = neutralizeFence(`Тема совета на сегодня: ${topic}.${hint}\nНедавние советы (не повторяй ни началом, ни смыслом):\n${tips.map((t) => `- ${t.slice(0, 300)}`).join("\n") || "- пока ничего"}\nНедавние мысли дня (сегодняшняя мысль о другом и начинается иначе):\n${thoughts.map((t) => `- ${t.slice(0, 200)}`).join("\n") || "- пока ничего"}`);
      const out = await generate(system, user).catch((err) => {
        lastReason = `model: ${describeError(err)}`;
        return null;
      });
      if (!out) continue;
      const checked = checkDailyTipText(out.tip ?? "", out.thought ?? "");
      if ("blocked" in checked) {
        lastReason = checked.blocked;
        hint = `\nПрошлый вариант не подошёл (${checked.blocked}). Перепиши по правилам: коротко, без цифр, ссылок, цитат и «ты».`;
        continue;
      }
      const repeated = await repeatBlock(checked.text, recent);
      if (repeated) {
        lastReason = repeated;
        hint = "\nПрошлый вариант похож на недавние. Возьми другой угол и начни по-другому.";
        continue;
      }
      const thoughtRepeated = await thoughtRepeatBlock(checked.text, recent);
      if (thoughtRepeated) {
        lastReason = thoughtRepeated;
        hint = "\nМысль дня повторяет недавнюю. Напиши другую мысль, о другом и с другим началом.";
        continue;
      }
      const status = await postToTeamGroup({ kind: "daily_tip", dedupKey, html: escapeHtml(checked.text) }, now);
      if (status === "sent") return { kind: "sent" };
      if (status === "failed") {
        // Основное не ушло (Telegram): повод возвращён, следующий тик окна попробует снова. Журнал пишет сама дверь.
        return { kind: "failed", reason: "telegram" };
      }
      // blocked / duplicate / no-group / muted: дверь не пустила. Тихо, но в журнале ошибок (кроме нормальных отказов).
      if (status === "blocked") await logSystemError("ai", `Совет и мысль дня от Шабнам: дверь группы не пропустила текст (${day})`, { dedupKey: `shabnam-daily-tip-door:${day}`, silent: true });
      return { kind: "door", status };
    }
    await logSystemError("ai", `Совет и мысль дня от Шабнам не подготовлен (${day}): ${lastReason}`, { dedupKey: `shabnam-daily-tip:${day}`, silent: true });
    return { kind: "failed", reason: lastReason };
  } catch (err) {
    await logSystemError("ai", `Совет и мысль дня от Шабнам: сбой ${describeError(err)}`, { dedupKey: "shabnam-daily-tip-crash", silent: true }).catch(() => undefined);
    return { kind: "failed", reason: "crash" };
  }
}
