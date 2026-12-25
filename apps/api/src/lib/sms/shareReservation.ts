import { prisma } from "../../db.js";
import { dushanbeStartOfToday } from "../dushanbeTime.js";

export const SMS_SHARE_REPEAT_DAYS = 7;
export const SMS_SHARE_DAILY_CAP = 100;
const counted = ["SENT", "DRY_RUN", "RESERVED"];

export function dailySmsWhere(agentId: string) {
  return { agentId, status: { in: counted }, createdAt: { gte: dushanbeStartOfToday() } };
}

export function recentPropertySmsWhere(propertyId: string, clientIds: string[], now = new Date()) {
  const since = new Date(now.getTime() - SMS_SHARE_REPEAT_DAYS * 86_400_000);
  return { propertyId, clientId: { in: clientIds }, purpose: "PROPERTY_SHARE", status: { in: counted }, createdAt: { gte: since } };
}

// 25.12.2026 — фиксируем бронь до сети. При неизвестном результате сохраняем её.
export async function reservePropertySms(data: {
  agentId: string; clientId: string; propertyId: string; phone: string; text: string; provider: string;
}): Promise<{ id: string; createdAt: Date } | { skipped: string }> {
  return prisma.$transaction(async tx => {
    const { agentId, clientId, propertyId } = data;
    for (const key of [`sms:agent:${agentId}`, `sms:pair:${clientId}:${propertyId}`]) {
      await tx.$queryRaw`SELECT 1 FROM pg_advisory_xact_lock(hashtextextended(${key}, 0))`;
    }
    const createdAt = new Date();
    const recent = await tx.smsMessage.findFirst({
      where: recentPropertySmsWhere(propertyId, [clientId], createdAt),
      select: { id: true },
    });
    if (recent) return { skipped: `уже отправляли или зарезервировали за ${SMS_SHARE_REPEAT_DAYS} дней` };
    if (await tx.smsMessage.count({ where: dailySmsWhere(agentId) }) >= SMS_SHARE_DAILY_CAP) {
      return { skipped: `дневной лимит СМС (${SMS_SHARE_DAILY_CAP}) исчерпан` };
    }
    return tx.smsMessage.create({
      data: { ...data, purpose: "PROPERTY_SHARE", status: "RESERVED", createdAt },
      select: { id: true, createdAt: true },
    });
  });
}
