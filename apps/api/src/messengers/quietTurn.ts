import { BOT_QUIET_REASONS, type BotQuietReason } from "@royal-home/shared";
import { prisma } from "../db.js";
import { traceNoReply } from "../lib/botTurnTrace.js";
import { describeError } from "../lib/describeError.js";
import type { MessengerTurnResult } from "./turnTypes.js";

/**
 * ОДНА ДВЕРЬ МОЛЧАНИЯ ХОДА КЛИЕНТА (23.12.2026, разбор «бот молчит, а через полчаса отвечает»).
 *
 * ЧТО БЫЛО. В messengers/conversation.ts около сорока выходов `shouldReply: false`, и причину молчания записывал один.
 * Повтор «зависших» (lib/stuckConversations.ts, каждые 30 минут) не отличал «бот решил промолчать» (чужой ролик,
 * нераспознанное вложение, спам, «ок» после нашей реплики) от «бот не смог ответить» (ИИ лежал): проигрывал ход заново
 * без признаков живого хода (пересылка, реакция), и модель отвечала там, где бот сам решил молчать (прод 16–18.12, 5 из 5).
 *
 * ЧТО ТЕПЕРЬ. Каждый выход молчания — `quietTurn(причина)`: код причины в трассе хода и в результате (`quiet`). Причина
 * рода «decision» (BOT_QUIET_REASONS в packages/shared) ставит на реплику клиента отметку `quietDecision`
 * (`stampQuietDecision`) — повтор её не берёт ни выборкой, ни проигрышем. Причины рода «wait» (пауза сотрудника, новое
 * сообщение, ИИ лежал) отметки не ставят: настоящий сбой повтор догоняет, как раньше.
 * Голых `shouldReply: false` в conversation.ts нет — сторож tests/quiet-turn-door.test.ts.
 */
export function quietTurn(reason: BotQuietReason, fields: Omit<MessengerTurnResult, "reply" | "shouldReply" | "quiet">): MessengerTurnResult {
  return { reply: "", ...fields, ...quietFields(reason) };
}

/**
 * Молчание внутреннего шага, после которого ход идёт дальше и ещё может ответить (оператор заявок принял номер по
 * истории и сам решает, что сказать): в журнал хода «без ответа» НЕ пишется (ревью 23.12, М2). Финальное молчание
 * такого хода пишет его собственный quietTurn.
 */
export function quietStep(reason: BotQuietReason, fields: Omit<MessengerTurnResult, "reply" | "shouldReply" | "quiet">): MessengerTurnResult {
  return { reply: "", ...fields, shouldReply: false, quiet: reason };
}

/** Поля молчания для внутренних путей хода со своим типом результата; та же запись причины в трассу. */
export function quietFields(reason: BotQuietReason): { shouldReply: false; quiet: BotQuietReason } {
  traceNoReply(reason);
  return { shouldReply: false, quiet: reason };
}

/** Молчание — решение бота, а не временная невозможность ответить: повтор «зависших» такую реплику не берёт. */
export function quietIsDecision(reason: BotQuietReason | undefined | null): reason is BotQuietReason {
  return !!reason && BOT_QUIET_REASONS[reason] === "decision";
}

/**
 * Отметить реплику клиента «бот решил молчать». Только ПОСЛЕДНЮЮ запись переписки и только реплику клиента: если после
 * неё уже есть новая реплика (клиент дописал, сотрудник ответил), у той свой ход и своё решение. Совпадение — по `mid`,
 * иначе по тексту (повтор знает текст, но не всегда mid). Без совпадения ничего не меняет. Не бросает: отметка —
 * страховка от лишнего ответа, а не условие хода.
 */
export async function stampQuietDecision(conversationId: string, reason: BotQuietReason,
  match: { mid?: string | null; content?: string | null }): Promise<boolean> {
  if (!quietIsDecision(reason)) return false;
  const mid = match.mid ?? null;
  const content = mid ? null : (match.content ?? null);
  if (!mid && content === null) return false;
  try {
    const changed = await prisma.$executeRaw`
      UPDATE "BotConversation"
      SET "messages" = jsonb_set("messages", ARRAY[(jsonb_array_length("messages") - 1)::text, 'quietDecision'], to_jsonb(${reason}::text))
      WHERE "id" = ${conversationId}
        AND jsonb_typeof("messages") = 'array'
        AND jsonb_array_length("messages") > 0
        AND "messages"->-1->>'role' = 'user'
        AND "messages"->-1->>'quietDecision' IS NULL
        AND (${mid}::text IS NULL OR "messages"->-1->>'mid' = ${mid}::text)
        AND (${content}::text IS NULL OR "messages"->-1->>'content' = ${content}::text)`;
    return changed === 1;
  } catch (err) {
    console.error("[бот] отметка «решили молчать» не записана:", describeError(err));
    return false;
  }
}

/**
 * Причина тишины оператора приёма заявок (ревью 23.12, В1). «Решение» (operator_silent) — только когда модель поняла
 * реплику и решила промолчать по содержанию. Бот уступил сотруднику (yielded), ход собран запасным путём (degraded) или
 * понимание шло по запасным правилам (модель не ответила / не о чем спрашивать), тишина «по содержанию» после заявки
 * (contentSilence, её видит сторож «клиент ждёт») — «ожидание»: повтор работает как раньше.
 */
export function operatorQuietReason(operator: { yielded?: boolean; degraded?: boolean; contentSilence?: boolean;
  understanding: { source: "model" | "fallback" } }): BotQuietReason {
  if (operator.yielded) return "operator_yields";
  if (operator.degraded || operator.understanding.source === "fallback") return "operator_fallback";
  if (operator.contentSilence) return "operator_content_silence";
  return "operator_silent";
}
