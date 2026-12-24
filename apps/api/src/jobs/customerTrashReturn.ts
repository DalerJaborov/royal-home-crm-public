import { z } from "zod";
import { returnTrashedClientOnMessage, trashReturnGaveUp, TRASH_RETURN_JOB } from "../lib/trashReturn.js";
import type { JobHandler } from "./registry.js";

/**
 * Клиент из Корзины снова написал в тот же чат (lib/trashReturn.ts). Ход ядра ещё идёт или ответ не ушёл — ждём
 * (бросаем, очередь повторит): возврат карточки двигает ревизии обращения, и ответ клиенту иначе удержался бы.
 * Попытки кончились — карточка остаётся в Корзине, руководство узнаёт.
 */
const schema = z.object({ version: z.literal(1), conversationId: z.string().min(1).max(200) }).strict();
export const customerTrashReturnJob: JobHandler<z.infer<typeof schema>> = {
  type: TRASH_RETURN_JOB, schema,
  backoff: attempt => Math.min(2 ** attempt, 6) * 10_000,
  async run(payload) {
    const result = await returnTrashedClientOnMessage(payload.conversationId);
    if (result.status === "busy") throw new Error("turn_not_settled");
  },
  async onGiveUp(payload) {
    await trashReturnGaveUp(payload.conversationId);
  },
};
