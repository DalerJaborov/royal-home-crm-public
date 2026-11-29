import { prisma } from "../../../db.js";
import type { AssistantActor } from "../actor.js";
import type { AssistantReadToolPlugin } from "./types.js";

/**
 * «ШАБНАМ, ЭТО ГРУППА КОМАНДЫ» (ревью 28.11.2026). Куда Шабнам шлёт поздравления по своему почину — только в группу,
 * которую назвал директор или администратор (Settings.shabnamTeamGroupChatId). Без этого в группу ничего не уходит
 * (lib/shabnamRoles/groupDoor.ts). Задать можно только прямым обращением в самой группе; то же поле — в Настройках.
 */
const TEAM_GROUP_ROLES = new Set(["DIRECTOR", "ADMIN"]);
const inGroup = (actor: AssistantActor) => actor.surface === "telegram-group" && Boolean(actor.groupChat);

export const setTeamGroupTool: AssistantReadToolPlugin = {
  name: "set_team_group",
  level: "A",
  sideEffect: "shared",
  description:
    "Запомнить ЭТУ группу как группу команды: сюда Шабнам сама присылает поздравления (сделки, дни рождения). Звать, когда " +
    "директор или администратор в группе говорит по смыслу «это группа команды», «поздравляй здесь», «наша рабочая группа " +
    "вот эта», «ин гурӯҳи даста». remove=true — «не поздравляй здесь», «это не группа команды». Другим ролям откажи.",
  parameters: { type: "object", properties: { remove: { type: "boolean" } } },
  statusPhrase: "Запоминаю группу команды…",
  allowed: (actor) => inGroup(actor) && TEAM_GROUP_ROLES.has(actor.role),
  async run(raw, { actor }) {
    if (!inGroup(actor) || !actor.groupChat) return { error: "Это говорится в самой группе, прямым обращением." };
    if (!TEAM_GROUP_ROLES.has(actor.role)) return { error: "Группу команды выбирает директор или администратор." };
    const remove = (raw as { remove?: unknown } | null)?.remove === true;
    const chatId = actor.groupChat.chatId;
    if (remove) {
      await prisma.settings.updateMany({ where: { id: "singleton", shabnamTeamGroupChatId: chatId }, data: { shabnamTeamGroupChatId: null } });
      return { ok: true, teamGroup: false };
    }
    await prisma.settings.upsert({ where: { id: "singleton" }, update: { shabnamTeamGroupChatId: chatId }, create: { id: "singleton", shabnamTeamGroupChatId: chatId } });
    return { ok: true, teamGroup: true };
  },
};
