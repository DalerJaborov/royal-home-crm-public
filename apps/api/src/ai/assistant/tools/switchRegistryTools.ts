import { z } from "zod";
import { isReadOnlyRole, type PermissionId } from "@royal-home/shared";
import { prisma } from "../../../db.js";
import { loadAgentAccess } from "../../../auth/middleware.js";
import { AssistantActionError, type AssistantActionActor, type AssistantActionExecutor } from "../../../lib/assistantActions.js";
import { runAsActor } from "../../../lib/requestActor.js";
import { findRegistrySwitch, readRegistrySwitch, recentSettingsChanges, searchSwitches, setRegistrySwitch, switchRegistry } from "../../../lib/switchRegistry.js";
import { dushanbeDateTimeString } from "../../../lib/dushanbeTime.js";
import type { AssistantActor } from "../actor.js";
import type { AssistantReadToolPlugin, AssistantToolPlugin, AssistantWriteToolPlugin } from "./types.js";

/**
 * ВСЕ РУБИЛЬНИКИ ПО СМЫСЛУ (29.11.2026, владелец: «рубильники — отдать ВСЕ»). Реестр — lib/switchRegistry.ts
 * (каждое булево поле Settings с классом опасности). Белый список set_switch остаётся как был;
 * эти три инструмента — для всего остального:
 *  - find_switch — найти рубильник по словам просьбы, показать положение;
 *  - set_switch_by_meaning — переключить найденный ключ (карточка, кнопка; «blocked» — никогда);
 *  - get_settings_changes — что менялось в Настройках и кем.
 * Только личка, только settings.manage. Общий рубильник directorShabnamAdminEnabled — «blocked».
 */

export const SWITCH_REGISTRY_TOOL_NAMES = ["find_switch", "set_switch_by_meaning", "get_settings_changes"] as const;

const privateOnly = (actor: AssistantActor) => actor.surface !== "telegram-group";
const has = (actor: AssistantActor, permission: PermissionId) => actor.permissions?.has(permission) ?? false;
const stateWord = (on: boolean | null) => (on === null ? "не задан" : on ? "включён" : "выключен");
const GROUP_REFUSAL = { error: "Рубильники — только в личке с Шабнам или в чате CRM" };
const TIER_WORD = { safe: "обычный", dangerous: "касается клиентов или денег — карточка с предупреждением", blocked: "только в Настройках CRM" } as const;

async function freshSettingsAccess(actor: AssistantActionActor) {
  const access = await loadAgentAccess(actor.agentId, prisma);
  if (!access || !access.isActive) throw new AssistantActionError(403, "FORBIDDEN", "Ваша учётка отключена");
  if (isReadOnlyRole(access.role)) throw new AssistantActionError(403, "READ_ONLY_ROLE", "Режим просмотра: изменения недоступны");
  if (!access.permissions.has("settings.manage") || !actor.can("settings.manage")) {
    throw new AssistantActionError(403, "FORBIDDEN", "Недостаточно прав на это действие");
  }
  return access;
}

export const findSwitchTool: AssistantReadToolPlugin = {
  name: "find_switch",
  level: "A",
  statusPhrase: "Ищу рубильник…",
  description:
    `Найти рубильник Настроек по смыслу просьбы (всего их ${"около 200"}): «выключи напоминания клиентам», «что с ботом в ` +
    "WhatsApp», «уведомления о просрочке». Возвращает до 5 кандидатов с ключом, положением и классом. Один явный — переключай " +
    "set_switch_by_meaning; несколько — переспроси человека, какой. Класс «только в Настройках CRM» не переключается.",
  parameters: { type: "object", properties: { query: { type: "string", description: "Слова человека о рубильнике" } }, required: ["query"] },
  allowed: (actor) => privateOnly(actor) && has(actor, "settings.manage"),
  async run(raw, { actor }) {
    if (!privateOnly(actor)) return GROUP_REFUSAL;
    if (!has(actor, "settings.manage")) return { error: "Недостаточно прав: управление Настройками в CRM вам не открыто" };
    const args = z.object({ query: z.string().trim().min(1).max(200) }).parse(raw ?? {});
    const found = searchSwitches(args.query);
    const row = (await prisma.settings.findUnique({ where: { id: "singleton" } })) as unknown as Record<string, unknown> | null;
    return {
      total: switchRegistry().length,
      candidates: found.map((s) => ({
        key: s.key,
        name: s.label,
        state: stateWord(typeof row?.[s.key] === "boolean" ? (row[s.key] as boolean) : null),
        kind: TIER_WORD[s.tier],
        whatItDoes: s.hint.slice(0, 300),
      })),
      ...(found.length === 0 ? { tip: "Ничего похожего — попроси человека назвать иначе или открыть Настройки CRM." } : {}),
      href: "/settings",
    };
  },
};

const setArgs = z.object({
  key: z.string().trim().min(1).max(80),
  on: z.union([z.boolean(), z.enum(["true", "false"]).transform((v) => v === "true")]),
});
type SetArgs = z.infer<typeof setArgs>;

export const setSwitchByMeaningExecutor: AssistantActionExecutor<SetArgs> = {
  tool: "set_switch_by_meaning",
  requires: ["settings.manage"],
  channels: ["crm", "telegram"],
  privateTelegram: true,
  stepUp: true,
  parseArgs: (raw) => setArgs.parse(raw),
  async snapshot(args, actor) {
    await freshSettingsAccess(actor);
    return { key: args.key, on: await readRegistrySwitch(args.key) };
  },
  buildPreview(args, raw) {
    const snap = raw as { key: string; on: boolean | null };
    const def = findRegistrySwitch(args.key);
    if (!def) throw new AssistantActionError(404, "NOT_FOUND", "Такого рубильника нет — найдите его через find_switch");
    if (def.tier === "blocked") throw new AssistantActionError(403, "NOT_ALLOWED", "Этот рубильник через Шабнам не переключается — только в Настройках CRM");
    if (snap.on === args.on) throw new AssistantActionError(409, "NOTHING_TO_CHANGE", `«${def.label}» уже ${stateWord(snap.on)}`);
    const dangerous = def.tier === "dangerous";
    return {
      title: `${dangerous ? "⚠️" : "🔀"} ${args.on ? "Включить" : "Выключить"}: ${def.label}`.slice(0, 200),
      was: { [def.label]: stateWord(snap.on) },
      becomes: { [def.label]: stateWord(args.on) },
      risk: `${dangerous ? "Касается клиентов, денег или публикаций. " : ""}${def.hint}`.slice(0, 500),
      ...(dangerous ? { irreversible: true } : {}),
    };
  },
  async execute(args, actor) {
    await freshSettingsAccess(actor);
    const who = await prisma.agent.findUnique({ where: { id: actor.agentId }, select: { fullName: true } });
    const done = await runAsActor(actor.agentId, () =>
      setRegistrySwitch({ key: args.key, on: args.on, actor: { id: actor.agentId, name: who?.fullName ?? "Неизвестно" }, meta: { source: "assistant", channel: actor.channel } })
    );
    if (!done.ok) throw new AssistantActionError(403, "NOT_ALLOWED", done.error);
    const def = findRegistrySwitch(args.key);
    return {
      result: { key: args.key, on: done.after, changed: done.changed, message: `«${def?.label ?? args.key}» теперь ${stateWord(done.after)}` },
      audit: { entityType: "Settings", entityId: "singleton" },
    };
  },
  async undo(args, actor) {
    await freshSettingsAccess(actor);
    const who = await prisma.agent.findUnique({ where: { id: actor.agentId }, select: { fullName: true } });
    const done = await runAsActor(actor.agentId, () =>
      setRegistrySwitch({ key: args.key, on: !args.on, actor: { id: actor.agentId, name: who?.fullName ?? "Неизвестно" }, meta: { source: "assistant-undo", channel: actor.channel } })
    );
    if (!done.ok) throw new AssistantActionError(403, "NOT_ALLOWED", done.error);
  },
};

export const setSwitchByMeaningTool: AssistantWriteToolPlugin = {
  name: "set_switch_by_meaning",
  level: "C",
  statusPhrase: "Готовлю переключение рубильника…",
  description:
    "Включить или выключить ЛЮБОЙ рубильник Настроек по ключу из find_switch (кроме тех, что «только в Настройках CRM»). " +
    "Сначала find_switch, потом этот вызов. Сам ничего не меняет: карточка «было → станет», человек подтверждает кнопкой. " +
    "Без вызова не говори «выключила».",
  parameters: {
    type: "object",
    properties: {
      key: { type: "string", description: "Ключ из find_switch" },
      on: { type: "boolean", description: "true — включить, false — выключить" },
    },
    required: ["key", "on"],
  },
  allowed: (actor) => privateOnly(actor) && !isReadOnlyRole(actor.role) && has(actor, "settings.manage"),
  executor: setSwitchByMeaningExecutor as unknown as AssistantWriteToolPlugin["executor"],
};

export const getSettingsChangesTool: AssistantReadToolPlugin = {
  name: "get_settings_changes",
  level: "A",
  statusPhrase: "Смотрю, что менялось в Настройках…",
  description: "Что менялось в Настройках за N дней (по умолчанию 7): кто, когда, через CRM или Шабнам, какие рубильники. Зови на «кто выключил…», «что меняли в настройках».",
  parameters: { type: "object", properties: { days: { type: "number", description: "За сколько дней, 1–90" } } },
  allowed: (actor) => privateOnly(actor) && has(actor, "settings.manage"),
  async run(raw, { actor }) {
    if (!privateOnly(actor)) return GROUP_REFUSAL;
    if (!has(actor, "settings.manage")) return { error: "Недостаточно прав: управление Настройками в CRM вам не открыто" };
    const args = z.object({ days: z.coerce.number().int().min(1).max(90).default(7) }).parse(raw ?? {});
    const rows = await recentSettingsChanges(args.days, 10);
    return {
      changes: rows.map((r) => ({ when: dushanbeDateTimeString(r.at), who: r.who, via: r.via, fields: r.changes })),
      ...(rows.length === 10 ? { more: "Показаны последние 10; полный журнал — Настройки → точки возврата" } : {}),
    };
  },
};

export const switchRegistryTools: AssistantToolPlugin[] = [findSwitchTool, setSwitchByMeaningTool, getSettingsChangesTool];
