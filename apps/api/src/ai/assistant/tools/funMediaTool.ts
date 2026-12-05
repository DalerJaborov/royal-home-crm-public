import { z } from "zod";
import { prisma } from "../../../db.js";
import { sendFunMedia, type FunMediaKind, type FunMediaResult } from "../../../lib/shabnamLife/funMedia.js";
import { resolveTeamGroupChatId } from "../../../lib/shabnamRoles/groupDoor.js";
import { isProductOwner } from "../../../lib/productOwner.js";
import type { AssistantActor } from "../actor.js";
import { DELIVERED_HERE_NOTE } from "./lessonTools.js";
import type { AssistantReadToolPlugin } from "./types.js";

/**
 * СТИКЕР, ГИФКА, МЕМ ПО ПРОСЬБЕ (владелец 30.11.2026: «стикеры и гифки уже работают, могу ли я попросить её отправить?»).
 *
 * Права: владелец продукта, директор, администратор, РОП (HEAD_OF_SALES) — в личке и в любой группе, где она подключена;
 * остальные сотрудники — только в группе команды (там это общее веселье). Клиентам и в чужие чаты не идёт: актор помощницы
 * всегда сотрудник. Отправка — `lib/shabnamLife/funMedia.ts` через модуль человеческого темпа.
 */
const LEADER_ROLES = new Set(["DIRECTOR", "ADMIN", "HEAD_OF_SALES"]);

/**
 * Своя частота (ревью 30.11.2026): раньше держали только дневные лимиты ходов, и одна шутка «ещё, ещё» тратила ключ
 * GIPHY на всех. Не больше трёх в минуту и двадцати в час на человека; в памяти процесса — это не деньги, а вежливость.
 */
export const FUN_MEDIA_PER_MINUTE = 3;
export const FUN_MEDIA_PER_HOUR = 20;
const funMediaLog = new Map<string, number[]>();
export function claimFunMediaSlot(actorId: string, now = Date.now()): boolean {
  const recent = (funMediaLog.get(actorId) ?? []).filter((t) => now - t < 3_600_000);
  if (recent.length >= FUN_MEDIA_PER_HOUR || recent.filter((t) => now - t < 60_000).length >= FUN_MEDIA_PER_MINUTE) {
    funMediaLog.set(actorId, recent);
    return false;
  }
  recent.push(now);
  funMediaLog.set(actorId, recent);
  if (funMediaLog.size > 1000) funMediaLog.delete(funMediaLog.keys().next().value as string);
  return true;
}
export function resetFunMediaRateForTests(): void { funMediaLog.clear(); }
const staffAllowed = (actor: AssistantActor) => Boolean(actor.id) && Boolean(actor.role);

const schema = z.object({
  kind: z.enum(["sticker", "gif", "meme"]),
  about: z.string().trim().max(200).nullish(),
  emoji: z.string().trim().max(8).nullish(),
  top: z.string().trim().max(120).nullish(),
  bottom: z.string().trim().max(120).nullish(),
  target: z.preprocess((v) => (v === null || v === "" ? undefined : v), z.enum(["here", "me"]).default("here")),
});

/** Могу ли я прислать такое этому человеку именно сюда: руководство везде, остальные в группе команды. */
async function allowedHere(actor: AssistantActor, chatId: string): Promise<boolean> {
  if (LEADER_ROLES.has(actor.role) || (await isProductOwner(actor.id))) return true;
  return actor.surface === "telegram-group" && (await resolveTeamGroupChatId()) === chatId;
}

async function resolveChat(actor: AssistantActor, target: "here" | "me"): Promise<{ chatId: string; here: boolean; group: boolean } | { error: string }> {
  if (target === "here" && actor.surface === "telegram-group" && actor.groupChat?.chatId) return { chatId: actor.groupChat.chatId, here: true, group: true };
  if (target === "here" && actor.surface === "telegram-private" && actor.telegramChatId) return { chatId: actor.telegramChatId, here: true, group: false };
  const agent = await prisma.agent.findUnique({ where: { id: actor.id }, select: { telegramChatId: true } });
  if (!agent?.telegramChatId) return { error: "Telegram не привязан: CRM → Профиль → «Личный чат с ботом CRM в Telegram» → «Привязать»" };
  return { chatId: agent.telegramChatId, here: actor.surface === "telegram-private" && String(actor.telegramChatId) === agent.telegramChatId, group: false };
}

const FAIL_NOTE: Record<Extract<FunMediaResult, { ok: false }>["reason"], string> = {
  "no-stickers": "Стикеров пока нет: ни фирменных наборов Royal Home, ни чужих наборов владельца (Настройки). Скажи это честно и предложи гифку или мем.",
  "no-suitable-sticker": "Фирменные стикеры загружены, но сейчас ни один сюда не отправить: свои выключены в Настройках или в этот чат они не для того. Не говори, что стикеров нет или коллекция пуста. Скажи коротко, что сюда сейчас не получается, и предложи гифку или мем.",
  "no-topic-match": "Стикера на эту тему сейчас не нашлось, ничего не отправлено. Скажи это коротко и предложи любой другой стикер, гифку или мем. Не говори, что стикеров нет вообще.",
  "no-giphy-key": "Гифки не подключены: нет ключа GIPHY в Настройках. Скажи честно; можно стикер или мем.",
  "gif-query": "Такой запрос для гифки не подходит (пусто, политика или взрослое). Предложи другое настроение.",
  "gif-none": "По запросу гифок не нашлось. Предложи другое слово или стикер.",
  "gif-unavailable": "GIPHY сейчас не отвечает (лимит запросов или сбой). Скажи, что гифки временно недоступны, и предложи стикер или мем.",
  "too-often": "Слишком часто: стикеры, гифки и мемы по просьбе не чаще трёх в минуту и двадцати в час на человека. Скажи это мягко.",
  "meme-empty": "Для мема нужна подпись сверху или снизу.",
  "send-failed": "Не отправилось (сбой Telegram). Скажи это коротко, без подробностей.",
};

export const sendFunMediaTool: AssistantReadToolPlugin = {
  name: "send_fun_media",
  level: "A",
  sideEffect: "shared",
  description:
    "Прислать стикер, гифку или мем по просьбе: «отправь стикер», «скинь гифку про пятницу», «сделай мем про клиента, который сказал «беру»». " +
    "kind: sticker — стикер (about — про что или настроение, emoji — подсказка; берётся из фирменных наборов Royal Home по смыслу, а если их ещё нет, из общего набора); " +
    "gif — гифка из GIPHY (about — короткий поисковый запрос 1–4 слова, можно по-английски); meme — мем на фирменной картинке (top и bottom — подписи, emoji — образ, " +
    "без насмешки над человеком). target: here — сюда (по умолчанию), me — в личку просящему. Звать только когда ПРОСЯТ. Права: руководство везде, остальные в группе команды. " +
    "Получил ok — коротко скажи в тон («держите 🙂») или промолчи, как сказано в note; не пиши, что отправила, если сообщение уже в этом чате. Получил error — скажи причину честно.",
  parameters: {
    type: "object",
    properties: {
      kind: { type: "string", enum: ["sticker", "gif", "meme"] },
      about: { type: "string", description: "Про что: настроение, повод или поисковый запрос гифки. Для стикера — только то, что назвал человек; не назвал тему — не заполняй." },
      emoji: { type: "string", description: "Эмодзи-подсказка (стикер, образ мема)." },
      top: { type: "string", description: "Подпись мема сверху." },
      bottom: { type: "string", description: "Подпись мема снизу." },
      target: { type: "string", enum: ["here", "me"], description: "here — сюда (по умолчанию); me — в личку просящему." },
    },
    required: ["kind"],
  },
  statusPhrase: "Подбираю…",
  allowed: staffAllowed,
  async run(raw, ctx) {
    const actor = ctx.actor;
    if (!staffAllowed(actor)) return { error: "Это доступно сотрудникам CRM" };
    const parsed = schema.safeParse(raw ?? {});
    if (!parsed.success) return { error: "Нужно: стикер, гифка или мем, и про что" };
    const { kind, about, emoji, top, bottom, target } = parsed.data;
    const chat = await resolveChat(actor, target);
    if ("error" in chat) return { error: chat.error };
    if (!(await allowedHere(actor, chat.chatId))) {
      return { error: "Стикеры, гифки и мемы я присылаю руководству и в группе команды. Здесь не могу." };
    }
    if (ctx.signal?.aborted) return { error: "Не успела, попробуйте ещё раз" };
    if (!claimFunMediaSlot(actor.id)) return { error: FAIL_NOTE["too-often"] };
    const teamGroup = await resolveTeamGroupChatId();
    const result = await sendFunMedia({
      chatId: chat.chatId, kind: kind as FunMediaKind, about: about ?? "", emoji: emoji ?? undefined,
      memeTop: top ?? undefined, memeBottom: bottom ?? undefined,
      // Ответ в группе с темами — в ту же тему (ревью 30.11.2026).
      messageThreadId: chat.here && chat.group ? actor.groupChat?.threadId : undefined,
      audience: teamGroup === chat.chatId ? "team" : "client",
    });
    if (!result.ok) return { error: FAIL_NOTE[result.reason], ownStickerSetsReady: result.ownSetsReady, ...(result.reason === "no-topic-match" ? { topicMatched: false } : {}) };
    return {
      ok: true, done: true, sent: result.kind, source: result.source, ownStickerSetsReady: result.ownSetsReady,
      deliveredHere: chat.here,
      ...(chat.here ? { replyNotNeeded: true } : {}),
      note: chat.here
        ? `${DELIVERED_HERE_NOTE}${result.kind === "sticker" && result.source === "common" ? " Фирменных наборов Royal Home ещё нет, стикер из общего набора: можно сказать об этом в одну фразу." : ""}`
        : "Ушло человеку в личные сообщения Telegram. Скажи одной короткой фразой, что прислала в личку.",
    };
  },
};
