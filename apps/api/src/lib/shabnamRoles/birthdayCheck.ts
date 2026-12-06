import { prisma } from "../../db.js";
import { answerCallbackQuery, editMessageText, sendMessage, type TelegramCallbackQuery } from "../../telegram/api.js";
import { sendStaffNotice } from "../../telegram/staffNotice.js";
import { dushanbeDateString } from "../dushanbeTime.js";
import { resolveTeamGroupChatId } from "./groupDoor.js";

/**
 * СВЕРКА ДНЯ РОЖДЕНИЯ (06.12.2026). Дату вписали сегодня, и она «сегодня же» — частый признак опечатки:
 * поздравление в группу с чужим днём рождения обратно не заберёшь. Поэтому сначала вопрос самому человеку.
 */
export const dateChangedToday = (changedAt: Date | null, now: Date): boolean =>
  changedAt !== null && dushanbeDateString(changedAt) === dushanbeDateString(now);

export async function askBirthdayCheck(agentId: string, year: number): Promise<void> {
  await sendStaffNotice({
    agentId,
    kind: "celebration",
    html: "Сегодня в вашем профиле записали, что у вас день рождения. Пока в группу не пишу: это правда сегодня?",
    buttons: [[{ text: "Да, сегодня", callback_data: "bd:yes" }, { text: "Нет, ошибка", callback_data: "bd:no" }]],
    dedupKey: `bday-check:${agentId}:${year}`,
    subject: "День рождения",
  });
}

/** Нажатие под вопросом. Только личка и только про себя: кто нажал, про того и ответ. */
export async function handleBirthdayCheckCallback(query: TelegramCallbackQuery, agentId: string | null): Promise<boolean> {
  if (query.data !== "bd:yes" && query.data !== "bd:no") return false;
  if (!agentId || query.message?.chat.type !== "private") {
    await answerCallbackQuery(query.id).catch(() => undefined);
    return true;
  }
  const yes = query.data === "bd:yes";
  if (yes) await prisma.agent.update({ where: { id: agentId }, data: { birthDateChangedAt: null } });
  const text = yes
    ? "Тогда с днём рождения! Скоро поздравлю в группе."
    : "Поняла, в группу не напишу. Поправьте дату в CRM: Профиль, поле «День рождения».";
  await answerCallbackQuery(query.id).catch(() => undefined);
  await editMessageText(String(query.message.chat.id), query.message.message_id!, text, null).catch(() => undefined);
  return true;
}

// \w и \b по кириллице не работают: границы — через \p{L}.
const DENIAL = /(?<!\p{L})(?:(?:это\s+)?не\s+мой\s+день|не\s+мой\s+день\s+рождения|не\s+у\s+меня\s+день\s+рождения|у\s+меня\s+(?:день\s+рождения\s+)?(?:не\s+сегодня|летом|зимой|весной|осенью)|имр[ӯу]з\s+р[ӯу]зи\s+таваллуди\s+ман\s+нест)(?!\p{L})/iu;

/** «Это не мой день» в группе команды от того, кого сегодня поздравили: извиниться и сказать, где поправить. */
export async function handleBirthdayDenial(
  chatId: string, text: string, messageId: number | undefined, senderId: () => Promise<string | null>, now: Date = new Date(),
): Promise<boolean> {
  if (!DENIAL.test(text) || chatId !== await resolveTeamGroupChatId()) return false;
  const agentId = await senderId();
  if (!agentId) return false;
  const year = Number(dushanbeDateString(now).slice(0, 4));
  const post = await prisma.shabnamGroupPost.findFirst({
    where: { dedupKey: `bday:${agentId}:${year}`, createdAt: { gte: new Date(now.getTime() - 24 * 60 * 60 * 1000) } }, select: { id: true },
  });
  if (!post) return false;
  await sendMessage(chatId, "Простите, ошиблась с поздравлением: в CRM записана не та дата. Поправьте её в Профиле, поле «День рождения».", messageId);
  return true;
}
