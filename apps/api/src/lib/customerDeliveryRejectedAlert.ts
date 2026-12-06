import { prisma } from "../db.js";
import { logSystemError } from "./systemError.js";
import type { ClientWaitingOutcome } from "./clientWaitingAlert.js";

/**
 * ПЛОЩАДКА ОТКЛОНИЛА ОТВЕТ БОТА — ЧЕЛОВЕК УЗНАЁТ (аудит недели 06.12.2026, К5).
 *
 * Отказ Meta кодом 4xx (http_400 и соседи) записывается в попытку как REJECTED, часть исходящего становится SUPPRESSED,
 * и на этом всё: задание отправки на «suppressed» не делало ничего — ни сигнала, ни строки в журнале. Клиент оставался без
 * ответа, а в CRM выглядело так, будто бот ответил. Повтор такой отправки запрещён правилами доставки (второй POST по той
 * же части не делается), поэтому единственное честное действие — сказать человеку через ОДНУ дверь «клиент ждёт ответа»
 * (`alertClientWaiting`, повод `failed`): она сама идемпотентна по эпизоду ожидания, сама выбирает агента карточки или
 * руководство и сама исключает клиента из корзины. Запрет отправки по правилам Meta (код 10/551 и т. п.) свой сигнал
 * шлёт из lib/metaSendBlock.ts; если оба сработали на одном эпизоде, второй вызов двери вернёт `already`.
 *
 * Чат сайта и публичные ответы под постом сюда не относятся: у первых нет площадки, которая отклоняет, у вторых своя
 * сверка (`reconcileCustomerPublicOutboxPart`). Никогда не бросает: это диагностика после отправки.
 */
const PLATFORM: Record<string, string> = { INSTAGRAM: "Instagram", MESSENGER: "Facebook", FACEBOOK: "Facebook", WHATSAPP: "WhatsApp" };

export async function alertRejectedCustomerDelivery(partId: string): Promise<ClientWaitingOutcome | "not_rejected"> {
  try {
    const part = await prisma.customerOutboxPart.findUnique({
      where: { id: partId },
      select: {
        conversationId: true, channel: true, status: true, sourceKind: true,
        attempts: { orderBy: { attemptNo: "desc" }, take: 1, select: { outcome: true } },
      },
    });
    if (!part?.conversationId || part.status !== "SUPPRESSED" || part.channel === "WEBSITE") return "not_rejected";
    if (part.sourceKind === "PUBLIC_COMMENT_REPLY" || part.sourceKind === "STAFF_PUBLIC_COMMENT_REPLY") return "not_rejected";
    if (part.attempts[0]?.outcome !== "REJECTED") return "not_rejected";
    const platform = PLATFORM[part.channel] ?? "Площадка";
    const { alertClientWaiting } = await import("./clientWaitingAlert.js");
    const outcome = await alertClientWaiting({
      conversationId: part.conversationId,
      trigger: "failed",
      why: `${platform} отклонил ответ бота, клиент его не получил; ответьте вручную`,
    });
    if (outcome === "skipped") {
      await logSystemError("background-jobs", `${platform} отклонил ответ бота, а сказать об этом некому: проверьте переписку вручную`, {
        dedupKey: `customer-outbox-rejected:${part.conversationId}`,
      });
    }
    return outcome;
  } catch (err) {
    await logSystemError("background-jobs", `Сигнал об отклонённом ответе бота не отправлен: ${err instanceof Error ? err.message : String(err)}`.slice(0, 480), {
      dedupKey: `customer-outbox-rejected-alert-failed:${partId}`,
    }).catch(() => {});
    return "skipped";
  }
}
