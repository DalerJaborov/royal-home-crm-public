import { z } from "zod";
import { CONVERSATION_DOSSIER_JOB, syncConversationDossier } from "../lib/conversationDossier.js";
import type { JobHandler } from "./registry.js";

/**
 * Досье собеседника после хода ядра (lib/conversationDossier.ts). Ход ещё идёт или ответ не отправлен — ждём (бросаем,
 * очередь повторит): привязка досье к старому чату двигает ревизию привязки, и ответ клиенту иначе удержался бы.
 * Попытки кончились — ничего не делаем: следующее сообщение человека поставит задание снова.
 */
const schema = z.object({ version: z.literal(1), conversationId: z.string().min(1).max(200) }).strict();
export const conversationDossierJob: JobHandler<z.infer<typeof schema>> = {
  type: CONVERSATION_DOSSIER_JOB, schema,
  backoff: attempt => Math.min(2 ** attempt, 6) * 10_000,
  async run(payload) {
    const result = await syncConversationDossier(payload.conversationId);
    if (result.status === "busy") throw new Error("turn_not_settled");
  },
  async onGiveUp() {
    // Досье — память, а не условие разговора: следующее входящее поставит задание заново.
  },
};
