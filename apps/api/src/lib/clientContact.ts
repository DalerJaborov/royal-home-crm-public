import type { Prisma } from "../generated/prisma/client.js";

/** Actual contact, independent of whether asynchronous AI has filled outcome. */
export const REAL_CALL_CONTACT_WHERE = {
  type: "CALL",
  // Звонок-разбор из Корзины (lib/archiveReviewCall.ts) не контакт агента с клиентом.
  archiveReview: false,
  // Робот вместо человека — не контакт (24.12.2026, lib/telephony/robotAnsweredSettle.ts).
  answeredByRobot: null,
  OR: [
    { callAttempt: "TALKED" },
    { recordingDurationSec: { gt: 0 } },
    { callAttempt: null, outcome: { not: null, notIn: ["NO_ANSWER"] } },
  ],
} satisfies Prisma.InteractionWhereInput;

export function isRealCallContact(call: {
  type: string;
  callAttempt: string | null;
  recordingDurationSec: number | null;
  outcome: string | null;
  archiveReview?: boolean;
}): boolean {
  return call.type === "CALL" && !call.archiveReview && (
    call.callAttempt === "TALKED" ||
    (call.recordingDurationSec ?? 0) > 0 ||
    (call.callAttempt === null && call.outcome !== null && call.outcome !== "NO_ANSWER")
  );
}

/** Auto-closed future appointments and declined meetings are not held meetings. */
export function isHeldMeeting(meeting: {
  completedAt: Date | null;
  nextActionDate: Date | null;
  declinedAt?: Date | null;
}): boolean {
  return !meeting.declinedAt && !!meeting.completedAt &&
    (!meeting.nextActionDate || meeting.nextActionDate <= meeting.completedAt);
}

export const TERMINAL_CLIENT_STATUSES = ["LOST", "ARCHIVED", "DEAL_CLOSED"] as const;

/**
 * Карточка снова в обычной работе. Светофор и его поля удалены 16.11.2026
 * (владелец: «ничего лишнего») — код их больше не читает и не пишет; колонки
 * снимет отдельная миграция. Здесь остаётся только workStatus для старых строк
 * (пометка нерешённого предложения прежнему агенту).
 */
export function resumeWorkData() {
  return { workStatus: "ACTIVE" as const };
}
