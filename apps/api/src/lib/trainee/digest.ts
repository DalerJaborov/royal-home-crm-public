/**
 * Раз в неделю (понедельник утром) Шабнам пишет директору, кого из стажёров можно выпускать
 * (режим «Стажёр», 29.11.2026). Готовых нет — молчит: правило владельца «редко беспокоить».
 * Отправка — общей дверью сообщений сотрудникам (sendStaffNotice, вид «oversight»: директор
 * может его выключить словами), повтор за неделю отсекает отметка в traineeConfig.lastDigestAt.
 */
import { prisma } from "../../db.js";
import { dushanbeDateString } from "../dushanbeTime.js";
import { sendStaffNotice } from "../../telegram/staffNotice.js";
import { markDigestSent, weeklyGraduationOffers } from "./progress.js";

function escapeHtml(text: string): string {
  return text.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}

export async function sendWeeklyGraduationOffers(now = new Date()): Promise<{ sent: number }> {
  const { text, config } = await weeklyGraduationOffers(now);
  if (!text) return { sent: 0 };
  const directors = await prisma.agent.findMany({ where: { role: "DIRECTOR", isActive: true, telegramChatId: { not: null } }, select: { id: true } });
  const day = dushanbeDateString(now);
  let sent = 0;
  for (const d of directors) {
    const status = await sendStaffNotice({
      agentId: d.id,
      kind: "oversight",
      dedupKey: `trainee-graduation:${day}:${d.id}`,
      subject: "Стажёры: можно выпускать",
      html: escapeHtml(text),
    });
    if (status === "sent") sent++;
  }
  await markDigestSent(config, now);
  return { sent };
}
