import { z } from "zod";
import { CONVERSATION_DOSSIER_ATTEMPTS, CONVERSATION_DOSSIER_JOB, syncConversationDossier } from "../lib/conversationDossier.js";
import { describeError } from "../lib/describeError.js";
import { logSystemError } from "../lib/systemError.js";
import type { JobHandler } from "./registry.js";

/**
 * Досье собеседника после хода ядра (lib/conversationDossier.ts). Строку чата задание не трогает, поэтому ход ждать не нужно.
 * Сбой (база занята) — повтор по лесенке. Последняя попытка не бросает: досье — память, а не работа, которая «не доехала»;
 * общая сдача очереди (jobs/runner.ts) уведомила бы руководство, здесь — только строка журнала (ревью 24.12, п. 6).
 * Следующее сообщение человека поставит задание снова.
 */
const schema = z.object({ version: z.literal(1), conversationId: z.string().min(1).max(200) }).strict();
export const conversationDossierJob: JobHandler<z.infer<typeof schema>> = {
  type: CONVERSATION_DOSSIER_JOB, schema,
  backoff: attempt => Math.min(2 ** attempt, 6) * 10_000,
  async run(payload, context) {
    try {
      await syncConversationDossier(payload.conversationId);
    } catch (err) {
      if ((context?.attempt ?? 1) < CONVERSATION_DOSSIER_ATTEMPTS) throw err;
      void logSystemError("contact-profile", `Досье чата не пополнено за ${CONVERSATION_DOSSIER_ATTEMPTS} попыток (переписка ${payload.conversationId}): ${describeError(err)}`,
        { dedupKey: "conversation-dossier-gave-up", silent: true, quietPult: true });
    }
  },
  async onGiveUp() {
    // Сюда не доходит в обычном случае (последняя попытка не бросает). Досье — память: следующее входящее поставит задание.
  },
};
