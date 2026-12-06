import { assistantActionPreviewSchema } from "@royal-home/shared";
import { prisma } from "../db.js";
import { sanitizeAssistantReply } from "./assistantReply.js";
import { lastSentMessageId } from "./sentMessageLog.js";
import { isExpiredExpenseBatch, showExpiredExpenseCard } from "./assistantExpenseCard.js";
import { editMessageCaption, editMessageText } from "./api.js";

/**
 * КАРТОЧКА НЕ УМИРАЕТ МОЛЧА (06.12.2026). Срок вышел, а «Подтвердить» никто не нажал — та же карточка
 * переписывается в «Не выполнено» с кнопкой «Показать снова». Новых сообщений и звука нет: правится старое.
 */
export const CARD_EXPIRY_LOOKBACK_MS = 24 * 60 * 60_000;
const BATCH_LIMIT = 200;
const TAJIK_LETTERS = /[ӣӯқғҳҷ]/iu;

export function expiredCardText(titles: string[]): { text: string; button: string } {
  const tajik = titles.some((title) => TAJIK_LETTERS.test(title));
  const head = tajik ? "Иҷро нашуд: касе «Тасдиқ»-ро пахш накард." : "Не выполнено: никто не нажал «Подтвердить».";
  return { text: [head, ...titles.map((title) => `• ${title}`)].join("\n").slice(0, 1000), button: tajik ? "Боз нишон деҳ" : "Показать снова" };
}

const titleOf = (preview: unknown): string => {
  const parsed = assistantActionPreviewSchema.safeParse(preview);
  return parsed.success ? parsed.data.title : "действие";
};

export async function runAssistantCardExpiryNotice(now: Date = new Date()): Promise<number> {
  const due = await prisma.assistantAction.findMany({
    where: {
      cardMessageId: { not: null }, cardExpiryNotedAt: null, status: { in: ["PENDING", "EXPIRED"] },
      expiresAt: { lte: now, gt: new Date(now.getTime() - CARD_EXPIRY_LOOKBACK_MS) },
    },
    select: { bundleId: true }, take: BATCH_LIMIT, orderBy: { expiresAt: "asc" },
  });
  let edited = 0;
  for (const bundleId of new Set(due.flatMap((row) => (row.bundleId ? [row.bundleId] : [])))) {
    const actions = await prisma.assistantAction.findMany({ where: { bundleId }, orderBy: [{ createdAt: "asc" }, { id: "asc" }] });
    // Хоть что-то в связке исполнено, отменено или ещё ждёт — карточка не наша.
    if (actions.some((a) => (a.status !== "PENDING" && a.status !== "EXPIRED") || a.expiresAt > now)) continue;
    // Захват: два прохода (или два процесса) не перепишут карточку дважды.
    const claimed = await prisma.assistantAction.updateMany({ where: { bundleId, cardExpiryNotedAt: null }, data: { cardExpiryNotedAt: now } });
    if (claimed.count === 0) continue;
    await prisma.assistantAction.updateMany({ where: { bundleId, status: "PENDING" }, data: { status: "EXPIRED", idempotencyKey: null } });
    const first = actions[0]!;
    const chatId = first.cardChatId;
    const messageId = first.cardMessageId;
    if (!chatId || !messageId) continue;
    if (isExpiredExpenseBatch(actions, now)) {
      await showExpiredExpenseCard(chatId, messageId, first, bundleId);
      edited++;
      continue;
    }
    const card = expiredCardText(actions.map((a) => titleOf(a.preview)));
    const text = sanitizeAssistantReply(card.text, chatId.startsWith("-"));
    const buttons = [[{ text: card.button, callback_data: `as:re:${bundleId}` }]];
    const edit = first.cardIsPhoto ? editMessageCaption : editMessageText;
    // Сообщение могли удалить — это не поломка, повторять не нужно.
    await edit(chatId, messageId, text, buttons).then(() => { edited++; }).catch(() => undefined);
  }
  return edited;
}

/** Отказы инструментов пишутся для модели; человеку под кнопкой — только его слова. */
export function reshowRefusal(code: string, message: string): string {
  if (code === "ALREADY_DONE" || code === "NO_CHANGE" || code === "NOTHING_TO_CHANGE") return "Это уже сделано, менять нечего.";
  if (code === "BAD_ARGS" || code === "NOT_FOUND" || code === "STALE") return "Данные с тех пор изменились. Напишите просьбу ещё раз.";
  return message;
}

type CardAction = { id: string; agentId: string; tool: string; argsHash: string; createdAt: Date };

/**
 * Занять старую карточку перед повторным показом. false — её уже показывали заново либо то же действие
 * с тех пор выполнено (кнопкой новой карточки или повторной просьбой): второго исполнения не будет.
 */
export async function claimCardReshow(bundleId: string, actions: CardAction[]): Promise<"claimed" | "done" | "shown"> {
  const executed = await prisma.assistantAction.findFirst({
    where: { OR: actions.map((a) => ({ agentId: a.agentId, tool: a.tool, argsHash: a.argsHash, createdAt: { gt: a.createdAt }, status: { in: ["CONFIRMED", "EXECUTED"] } })) },
    select: { id: true },
  });
  if (executed) return "done";
  const claimed = await prisma.assistantAction.updateMany({
    where: { bundleId, status: { in: ["PENDING", "EXPIRED"] } }, data: { status: "CANCELLED", idempotencyKey: null },
  });
  return claimed.count > 0 ? "claimed" : "shown";
}

/** Новую карточку показать не вышло — старую кнопку можно нажать ещё раз. */
export async function releaseCardReshow(bundleId: string): Promise<void> {
  await prisma.assistantAction.updateMany({ where: { bundleId, status: "CANCELLED" }, data: { status: "EXPIRED" } });
}

const BARE_YES = /^\s*(?:да|давай|ок|окей|подтверждаю|выполняй|ҳа|ха|хоп|майлаш|ҳа,? майлаш)[\s.!👍]*$/iu;

/**
 * «Да» / «ҳа» словами, пока карточка — последнее сообщение Шабнам в этом чате: подтверждает только кнопка.
 * После неё она спросила о другом — «да» отвечает на тот вопрос. Возвращает ответ человеку или null —
 * тогда сообщение идёт обычным ходом.
 */
export async function pressButtonReply(chatId: string, agentId: string, text: string, now: Date = new Date()): Promise<string | null> {
  if (!BARE_YES.test(text)) return null;
  const live = await prisma.assistantAction.findFirst({
    where: { agentId, cardChatId: chatId, status: "PENDING", expiresAt: { gt: now } }, select: { cardMessageId: true },
    orderBy: { cardMessageId: "desc" },
  });
  if (!live || lastSentMessageId(chatId) > (live.cardMessageId ?? 0)) return null;
  return /ҳ|ха|хоп|майлаш/iu.test(text)
    ? "Бо сухан тасдиқ намешавад: тугмаи зери кортро пахш кунед."
    : "Словами не подтверждается: нажмите кнопку под карточкой.";
}
