import { z } from "zod";
import { isReadOnlyRole, type PermissionId } from "@royal-home/shared";
import { prisma } from "../../../db.js";
import { loadAgentAccess } from "../../../auth/middleware.js";
import { AssistantActionError, type AssistantActionActor, type AssistantActionExecutor } from "../../../lib/assistantActions.js";
import { dushanbeDateTimeString } from "../../../lib/dushanbeTime.js";
import { listNewcomers, resendNewcomerLinks, sendAcademyInvite } from "../../../lib/newcomerChain.js";
import type { AssistantActor } from "../actor.js";
import type { AssistantReadToolPlugin, AssistantToolPlugin, AssistantWriteToolPlugin } from "./types.js";

/**
 * НОВИЧКИ ЧЕРЕЗ ШАБНАМ (director-control, этап 2, 29.11.2026): «кто не подключился», «пришли новичку ссылки ещё раз».
 * Сама цепочка — lib/newcomerChain.ts. Только личка, директор/админ с agents.manage (как группы Telegram).
 */

const REQUIRES: readonly PermissionId[] = ["agents.manage"];
const isLeader = (role: string | undefined) => role === "DIRECTOR" || role === "ADMIN";
const allowedFor = (actor: AssistantActor) =>
  actor.surface !== "telegram-group" && !isReadOnlyRole(actor.role) && isLeader(actor.role) && (actor.permissions?.has("agents.manage") ?? false);

export const newcomerStatusTool: AssistantReadToolPlugin = {
  name: "newcomer_status",
  level: "A",
  statusPhrase: "Смотрю, кто из новичков подключился…",
  description:
    "Новые сотрудники и где они на пути «СМС → Шабнам → Академия (бот) → группа Royal Home»: кто не открыл ссылку, кто не вступил в группу, " +
    "у кого всё готово. Зови на «кто не подключился», «как там новичок N».",
  parameters: { type: "object", properties: { all: { type: "boolean", description: "true — и тех, у кого всё готово" } } },
  allowed: allowedFor,
  async run(raw, { actor }) {
    if (!allowedFor(actor)) return { error: "Это видят директор и админ в личке с Шабнам" };
    const args = z.object({ all: z.boolean().optional() }).parse(raw ?? {});
    const rows = await listNewcomers({ includeDone: args.all === true, take: 30 });
    return {
      newcomers: rows.map((r) => ({ agentId: r.agentId, name: r.fullName, step: r.step, group: r.group, since: dushanbeDateTimeString(r.since), sms: r.smsCount, problem: r.error, ...(r.academyProblem ? { academyProblem: r.academyProblem } : {}) })),
      ...(rows.length === 0 ? { note: args.all ? "Новичков с цепочкой пока нет" : "Все новички подключились" } : {}),
    };
  },
};

const resendArgs = z.object({ agentId: z.string().trim().min(1).max(64) });
type ResendArgs = z.infer<typeof resendArgs>;

async function leaderOf(actor: AssistantActionActor) {
  const access = await loadAgentAccess(actor.agentId, prisma);
  if (!access || !access.isActive) throw new AssistantActionError(403, "FORBIDDEN", "Ваша учётка отключена");
  if (isReadOnlyRole(access.role) || !isLeader(access.role)) throw new AssistantActionError(403, "FORBIDDEN", "Это делают директор и админ");
  for (const p of REQUIRES) if (!access.permissions.has(p) || !actor.can(p)) throw new AssistantActionError(403, "FORBIDDEN", "Недостаточно прав на это действие");
}

export const resendNewcomerLinksExecutor: AssistantActionExecutor<ResendArgs> = {
  tool: "resend_newcomer_links",
  requires: REQUIRES,
  channels: ["crm", "telegram"],
  privateTelegram: true,
  parseArgs: (raw) => resendArgs.parse(raw),
  async snapshot(args, actor) {
    await leaderOf(actor);
    const a = await prisma.agent.findUnique({ where: { id: args.agentId }, select: { isActive: true, telegramChatId: true } });
    return { exists: !!a, linked: !!a?.telegramChatId };
  },
  async buildPreview(args, raw, actor) {
    await leaderOf(actor);
    const a = await prisma.agent.findUnique({ where: { id: args.agentId }, select: { fullName: true, isActive: true, isOwner: true, phone: true } });
    if (!a || a.phone.includes("-deleted:")) throw new AssistantActionError(404, "NOT_FOUND", "Сотрудник не найден");
    if (!a.isActive) throw new AssistantActionError(409, "INACTIVE", "Учётка отключена — ссылки не отправляю");
    if (a.isOwner) throw new AssistantActionError(409, "OWNER", "Владельцу цепочка новичка не нужна");
    const linked = (raw as { linked?: boolean }).linked === true;
    return {
      title: `🔁 Ссылки новичку ещё раз: ${a.fullName}`.slice(0, 200),
      was: { Сотрудник: a.fullName },
      becomes: { Что: linked ? "новая ссылка в группу, на которой он остановился, в личку" : "новое СМС с короткой ссылкой на Шабнам" },
    };
  },
  async execute(args, actor) {
    await leaderOf(actor);
    const out = await resendNewcomerLinks(args.agentId);
    if (out.kind === "not_eligible") throw new AssistantActionError(409, "NOT_ELIGIBLE", "Этому сотруднику ссылки не отправить (отключён или владелец)");
    if (out.kind === "failed") throw new AssistantActionError(409, "FAILED", `Не получилось: ${out.detail ?? "причина неизвестна"}`);
    const message = out.kind === "sms" ? "Отправила СМС со ссылкой на Шабнам" : out.kind === "done" ? "Он уже во всех группах, всё готово" : "Отправила новую ссылку в личку";
    return { result: { message }, audit: { entityType: "Agent", entityId: args.agentId } };
  },
};

export const resendNewcomerLinksTool: AssistantWriteToolPlugin = {
  name: "resend_newcomer_links",
  level: "C",
  statusPhrase: "Готовлю повторную отправку ссылок…",
  description:
    "Прислать новичку ссылки ещё раз: не подключил Шабнам — новое СМС с короткой ссылкой; подключил — новую личную ссылку в группу, " +
    "на которой остановился (группа Royal Home). Ссылка в Академию — это send_academy_invite. Зови на «пришли новичку ссылки ещё раз». " +
    "Сама ничего не делает: карточка и кнопка.",
  parameters: { type: "object", properties: { agentId: { type: "string" } }, required: ["agentId"] },
  allowed: allowedFor,
  executor: resendNewcomerLinksExecutor as unknown as AssistantWriteToolPlugin["executor"],
};

// ─── send_academy_invite (24.12.2026) ─────────────────────────────────────────

const academyArgs = z.object({ agentId: z.string().trim().min(1).max(64) });
type AcademyArgs = z.infer<typeof academyArgs>;

export const sendAcademyInviteExecutor: AssistantActionExecutor<AcademyArgs> = {
  tool: "send_academy_invite",
  requires: REQUIRES,
  channels: ["crm", "telegram"],
  privateTelegram: true,
  parseArgs: (raw) => academyArgs.parse(raw),
  async snapshot(args, actor) {
    await leaderOf(actor);
    const a = await prisma.agent.findUnique({ where: { id: args.agentId }, select: { isActive: true, telegramChatId: true } });
    return { exists: !!a, linked: !!a?.telegramChatId };
  },
  async buildPreview(args, raw, actor) {
    await leaderOf(actor);
    const a = await prisma.agent.findUnique({ where: { id: args.agentId }, select: { fullName: true, isActive: true, isOwner: true, phone: true } });
    if (!a || a.phone.includes("-deleted:")) throw new AssistantActionError(404, "NOT_FOUND", "Сотрудник не найден");
    if (!a.isActive) throw new AssistantActionError(409, "INACTIVE", "Учётка отключена — ссылку не отправляю");
    if (a.isOwner) throw new AssistantActionError(409, "OWNER", "Владельцу приглашение в Академию не нужно");
    const linked = (raw as { linked?: boolean }).linked === true;
    return {
      title: `🎓 Академия: ${a.fullName}`.slice(0, 200),
      was: { Сотрудник: a.fullName },
      becomes: { Что: linked ? "личная ссылка в Академию ему в личку" : "он не подключён к Шабнам: ссылку покажу вам, перешлите ему" },
    };
  },
  async execute(args, actor) {
    await leaderOf(actor);
    const out = await sendAcademyInvite(args.agentId);
    if (out.kind === "not_eligible") throw new AssistantActionError(409, "NOT_ELIGIBLE", "Этому сотруднику ссылку не отправить (отключён или владелец)");
    if (out.kind === "blocked") throw new AssistantActionError(409, "BLOCKED", "В Академии этот человек заблокирован. Разблокировать можно в панели Академии");
    if (out.kind === "failed") throw new AssistantActionError(409, "FAILED", `Не получилось: ${out.detail}`);
    const how = out.personal ? "" : " Это общая ссылка (личную Академия сейчас не выдала): пусть нажмёт «Дархост фиристодан», а вы подтвердите заявку в Академии.";
    // Ссылку директору показывает сама карточка (cardNote, telegram/assistantBot.ts), дословно: модель её не пересказывает.
    const result = out.kind === "telegram"
      ? { message: `Отправила ссылку в Академию ему в личку.${how}`, cardNote: `Ссылка ушла ему в личку.${how}` }
      : { message: `Он не подключён к Шабнам: ссылка на карточке, перешлите её ему.${how}`, link: out.link, cardNote: `Перешлите ему эту ссылку в Академию:
${out.link}${how}` };
    return { result, audit: { entityType: "Agent", entityId: args.agentId } };
  },
};

export const sendAcademyInviteTool: AssistantWriteToolPlugin = {
  name: "send_academy_invite",
  level: "C",
  statusPhrase: "Готовлю ссылку в Академию…",
  description:
    "Пригласить сотрудника в Академию Royal Home (бот с уроками, не группа): личная ссылка ему в личку, если он подключён к Шабнам; " +
    "иначе ссылка появится прямо на карточке после нажатия — сама её не пересказывай и не переписывай. Зови на «добавь N в Академию», " +
    "«пришли N ссылку на Академию». agentId бери из list_staff (ищет и по имени, и по номеру). Сама ничего не делает: карточка и кнопка.",
  parameters: { type: "object", properties: { agentId: { type: "string" } }, required: ["agentId"] },
  allowed: allowedFor,
  executor: sendAcademyInviteExecutor as unknown as AssistantWriteToolPlugin["executor"],
};

export const newcomerTools: AssistantToolPlugin[] = [newcomerStatusTool, resendNewcomerLinksTool, sendAcademyInviteTool];
