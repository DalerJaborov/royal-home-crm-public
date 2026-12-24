import { prisma, type TxClient } from "../db.js";

/**
 * ПЕРЕПИСКА ЯДРА СЕЙЧАС НЕ ГОВОРИТ (24.12.2026, поток P2). Фоновое дело, которое меняет привязку чата (вернуть карточку
 * из Корзины, завести заявку), двигает ревизии обращения (триггеры customer_native_revisions и
 * customer_client_binding_revisions): ход, который ещё идёт, после этого удерживается (HELD), и ответ клиенту не уходит.
 * Поэтому такое дело ждёт, пока в этом чате:
 *  - нет сообщения, которое ещё ждёт хода, идёт ходом или стоит под арендой воркера;
 *  - нет задания хода, которое ждёт или идёт (обычное, отложенное и догоняющее — customerTurnCatchUp.ts). Отложенное
 *    ради более нового (newer_input_pending / _resumed) само не говорит: за него отвечает более новый билет;
 *  - ни одна часть ответа не ждёт отправки, не в полёте и не без записи в переписку.
 * Смотрим только последние сутки: старше сообщений Meta ответить уже не даст, а зависший с прошлого месяца билет не
 * должен навсегда держать возврат. Ревизии и триггеры не ослабляются — дело просто приходит после хода.
 */
const WINDOW_MS = 24 * 60 * 60 * 1000;

export async function customerConversationSettled(conversationId: string, db: Pick<TxClient, "$queryRaw"> = prisma,
  now: Date = new Date()): Promise<boolean> {
  const since = new Date(now.getTime() - WINDOW_MS);
  const [row] = await db.$queryRaw<Array<{ busy: boolean }>>`
    SELECT (
      EXISTS (SELECT 1 FROM "CustomerPropertyIngressTicket" t
        WHERE t."conversationId" = ${conversationId} AND t."tombstonedAt" IS NULL AND t."receivedAt" >= ${since}
          AND (t."processingState" IN ('RECEIVED','CLAIMED') OR t."leaseOwner" IS NOT NULL
            OR EXISTS (SELECT 1 FROM "BackgroundJob" j WHERE j."status" IN ('PENDING','RUNNING')
              AND j."dedupeKey" IN ('customer-inbox-consume:' || t."eventKey", 'customer-inbox-catch-up:' || t."eventKey"))))
      OR EXISTS (SELECT 1 FROM "CustomerOutboxPart" p WHERE p."originalNativeId" = ${conversationId} AND p."createdAt" >= ${since}
        AND (p."status" IN ('READY','IN_FLIGHT') OR (p."status" = 'ACCEPTED' AND p."projectionRecordedAt" IS NULL)))
    ) AS busy`;
  return row?.busy === false;
}
