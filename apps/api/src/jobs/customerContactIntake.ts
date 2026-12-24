import { z } from "zod";
import { createCustomerLeadAfterContactAction } from "../lib/customerNewLeadBridge.js";
import { logSystemError } from "../lib/systemError.js";
import { noticeOtherChatPhoneMatch } from "../lib/trashReturn.js";
import type { JobHandler } from "./registry.js";

const schema = z.object({ version: z.literal(1), actionId: z.string().uuid() }).strict();
export const customerContactIntakeJob: JobHandler<z.infer<typeof schema>> = {
  type: "customer-contact-intake", schema, backoff: attempt => Math.min(2 ** attempt, 3) * 5000,
  async run(payload) {
    const result = await createCustomerLeadAfterContactAction(payload.actionId);
    // This wait happens before any bridge effect, while the model/send still
    // owns the turn. It never retries an UNKNOWN send or uncertain commit.
    if (result.status === "unavailable" && ["turn_not_settled", "intake_read_unavailable"].includes(result.reason)) throw new Error(result.reason);
    // Lost commit acknowledgement is NOT permission to create/send again.
    // Existing action journal remains the authority, without fallback/handover.
    // Номер из переписки уже есть у другой карточки (в работе или в Корзине). Ядро её намеренно не трогает: номер в чате
    // мог назвать чужой человек, сам возврат и привязку решает сотрудник (тест customer-new-lead-bridge-postgres). Раньше
    // этот исход был молчаливым: клиенту бот уже ответил, а карточки нет и никто не узнаёт (ревью 24.12, п.11).
    // Поток P2 (24.12.2026): теперь человек узнаёт — уведомление руководству (карточка в Корзине) или агенту живой
    // карточки, один раз на переписку (lib/trashReturn.ts). Строка журнала — с id переписки, без номера.
    if (result.status === "needs_review" && result.reason === "phone_collision") {
      const notice = await noticeOtherChatPhoneMatch(payload.actionId).catch(() => ({ conversationId: null, outcome: "none" as const }));
      try { await logSystemError("background-jobs", "Клиент оставил в переписке номер, который уже есть у другой карточки (возможно, в Корзине): новая "
        + `заявка не заведена, старая карточка не возвращена (переписка ${notice.conversationId ?? "не найдена"}, `
        + `${notice.outcome === "none" ? "уведомить не вышло" : "человеку сообщено"}). Найдите карточку по номеру из переписки и верните или свяжите вручную`, {
        dedupKey: `customer-contact-intake-collision:${payload.actionId}`,
      }); } catch { console.warn("customer_intake_collision_diagnostic_unavailable"); }
    }
    if (result.status === "unknown") {
      try { await logSystemError("background-jobs", "Не подтверждено сохранение новой заявки после хода; проверьте журнал действия", {
        dedupKey: `customer-contact-intake:${payload.actionId}`,
      }); } catch { console.warn("customer_intake_unknown_diagnostic_unavailable"); }
    }
  },
  async onGiveUp(payload) {
    await logSystemError("background-jobs", "Обработка контакта после ответа требует проверки; автоматической передачи клиенту нет", {
      dedupKey: `customer-contact-intake:${payload.actionId}`,
    });
  },
};
