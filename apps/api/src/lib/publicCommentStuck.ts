/**
 * ЗАСТРЯВШИЕ КОММЕНТАРИИ — ФИНАЛ И ЧЕЛОВЕК, А НЕ ВЕЧНЫЙ КРУГ (09.12.2026, аудит 25.11–09.12).
 *
 * Два способа застрять навсегда, оба живые:
 *  1. Ответ под пост ушёл в Meta, а подтверждения нет (часть выдачи UNKNOWN, `unconfirmed_post`).
 *     Повтор запрещён (второй ответ на глазах у подписчиков), сверки с Graph нет, а строка
 *     оставалась WORKING: каждые 10 минут очередь снова гоняла ход модели (деньги) и снова
 *     упиралась в ту же часть. Теперь — ESCALATED `managed_core:unconfirmed_reply`, без хода модели:
 *     сотрудник смотрит под постом, ушёл ли ответ.
 *  2. WORKING с исчерпанными попытками (attempts >= 12): selectDueComments берёт застрявшие
 *     только с attempts < 12, поэтому такая строка не выбиралась больше никогда и молча висела.
 *     Теперь — FAILED `stuck_retries_exhausted`, и сводка «комментарий ждёт человека» его видит.
 *
 * Обе пометки читает lib/commentWaitingAlert.ts (одна дверь «комментарий ждёт человека»).
 */
import { prisma } from "../db.js";

export const UNCONFIRMED_REPLY_NOTE = "managed_core:unconfirmed_reply";
export const STUCK_RETRIES_NOTE = "stuck_retries_exhausted";
export const REPLY_NOT_SENT_NOTE = "managed_core:reply_not_sent";
/** Застрявшая строка старше двух суток — закрыта молча, без сводки сотрудникам (ревью 23.12.2026). */
export const STUCK_OLD_NOTE = "stuck_old_closed";

/** Ответ под пост в неизвестном состоянии — закрыть строку ESCALATED. true — закрыта сейчас. */
export async function finishUnconfirmedPublicReply(commentRowId: string): Promise<boolean> {
  const count = await prisma.$executeRaw`UPDATE "InstagramComment" SET "status"='ESCALATED',"note"=${UNCONFIRMED_REPLY_NOTE},"updatedAt"=${new Date()}
    WHERE "id"=${commentRowId} AND "status" IN ('PENDING','WORKING','ERROR')
      AND EXISTS(SELECT 1 FROM "CustomerOutboxPart" p WHERE p."sourceKey"=${`meta:${commentRowId}`}
        AND p."sourceKind" IN ('PUBLIC_COMMENT_REPLY','STAFF_PUBLIC_COMMENT_REPLY') AND p."status"='UNKNOWN')
      AND NOT EXISTS(SELECT 1 FROM "CustomerOutboxPart" p WHERE p."sourceKey"=${`meta:${commentRowId}`}
        AND p."sourceKind" IN ('PUBLIC_COMMENT_REPLY','STAFF_PUBLIC_COMMENT_REPLY') AND p."status" IN ('READY','IN_FLIGHT','ACCEPTED'))`;
  return count === 1;
}

/** WORKING дольше `staleBefore` и без попыток в запасе — FAILED. Возвращает число закрытых. */
export async function finishExhaustedComments(staleBefore: Date, maxAttempts: number): Promise<number> {
  // Ревью 23.12.2026: старше двух суток — закрыть молча (SKIPPED, сводка такие не видит): после выкладки о прошлом не пишем.
  const freshAfter = new Date(staleBefore.getTime() - FRESH_COMMENT_MS);
  return prisma.$executeRaw`UPDATE "InstagramComment" SET
      "status"=CASE WHEN "createdAt">${freshAfter} THEN 'FAILED' ELSE 'SKIPPED' END,
      "note"=CASE WHEN "createdAt">${freshAfter} THEN ${STUCK_RETRIES_NOTE} ELSE ${STUCK_OLD_NOTE} END,"updatedAt"=${new Date()}
    WHERE "status"='WORKING' AND "updatedAt"<${staleBefore} AND "attempts">=${maxAttempts}`;
}

/**
 * ОТВЕТ ПОД ПОСТ ЗАСТРЯЛ, А СТРОКА ВИСИТ «В РАБОТЕ» (охота 22.12.2026: 3 части SUPPRESSED и 4 UNKNOWN с 16.12, строки
 * WORKING неделю). Сверка по самим частям выдачи, без хода модели и без нового ответа:
 *  - есть часть UNKNOWN (ответ мог уйти) — ESCALATED `unconfirmed_reply`: сотрудник смотрит под постом;
 *  - только SUPPRESSED (до Meta не дошло: отправка не была допущена) — ESCALATED `reply_not_sent`: ответа под постом
 *    нет, сотрудник отвечает сам. Повторно бот не публикует.
 * Только WORKING без движения дольше `staleBefore` и без живой части (READY/IN_FLIGHT/ACCEPTED). Возвращает число закрытых.
 * Комментарии старше двух суток закрываются молча (SKIPPED `stuck_old_closed`): сводки сотрудникам о прошлом после выкладки
 * нет, ответа бот не пишет (ревью 23.12.2026).
 */
const FRESH_COMMENT_MS = 48 * 60 * 60_000;
export async function finishStuckPublicReplies(staleBefore: Date): Promise<number> {
  const freshAfter = new Date(staleBefore.getTime() - FRESH_COMMENT_MS);
  return prisma.$executeRaw`UPDATE "InstagramComment" c SET
      "status"=CASE WHEN c."createdAt">${freshAfter} THEN 'ESCALATED' ELSE 'SKIPPED' END,
      "note"=CASE WHEN c."createdAt"<=${freshAfter} THEN ${STUCK_OLD_NOTE} WHEN EXISTS(SELECT 1 FROM "CustomerOutboxPart" p WHERE p."sourceKey"='meta:' || c."id"
        AND p."sourceKind" IN ('PUBLIC_COMMENT_REPLY','STAFF_PUBLIC_COMMENT_REPLY') AND p."status"='UNKNOWN')
        THEN ${UNCONFIRMED_REPLY_NOTE} ELSE ${REPLY_NOT_SENT_NOTE} END,
      "updatedAt"=${new Date()}
    WHERE c."status"='WORKING' AND c."updatedAt"<${staleBefore}
      AND EXISTS(SELECT 1 FROM "CustomerOutboxPart" p WHERE p."sourceKey"='meta:' || c."id"
        AND p."sourceKind" IN ('PUBLIC_COMMENT_REPLY','STAFF_PUBLIC_COMMENT_REPLY') AND p."status" IN ('UNKNOWN','SUPPRESSED'))
      AND NOT EXISTS(SELECT 1 FROM "CustomerOutboxPart" p WHERE p."sourceKey"='meta:' || c."id"
        AND p."sourceKind" IN ('PUBLIC_COMMENT_REPLY','STAFF_PUBLIC_COMMENT_REPLY') AND p."status" IN ('READY','IN_FLIGHT','ACCEPTED'))`;
}
