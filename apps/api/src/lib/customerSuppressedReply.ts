import { prisma } from "../db.js";

/** Последний ответ бота в переписке снят до отправки (клиент дописал), и за последние 10 минут другого не было. Сбой чтения —
 *  «нет»: сторожу это подсказка, на ответ клиенту не влияет. */
export async function lastReplySuppressed(conversationId: string, now = new Date()): Promise<boolean> {
  try {
    const last = await prisma.customerOutboxPart.findFirst({
      where: { conversationId, sourceKind: "BOT_TURN", createdAt: { gte: new Date(now.getTime() - 10 * 60_000) } },
      orderBy: [{ createdAt: "desc" }, { ordinal: "desc" }], select: { status: true },
    });
    return last?.status === "SUPPRESSED";
  } catch {
    return false;
  }
}
