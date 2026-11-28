import { createHash } from "node:crypto";
import { z } from "zod";
import { isReadOnlyRole, type PermissionId } from "@royal-home/shared";
import { prisma } from "../../../db.js";
import { loadAgentAccess } from "../../../auth/middleware.js";
import {
  AssistantActionError,
  type AssistantActionActor,
  type AssistantActionExecutor,
  type AssistantActionSnapshot,
} from "../../../lib/assistantActions.js";
import { explainBotConversation, findBotConversations } from "../../../lib/botConversationExplain.js";
import {
  checkDirectorRuleText,
  defaultStepText,
  DIRECTOR_SILENCE_ALLOWED,
  DIRECTOR_STEP_LABELS,
  isDirectorRuleStepKey,
  loadActiveDirectorRules,
  loadSpokenDirectorRules,
  renderReplyWithRules,
  sampleStep,
  stepsFromBotText,
  type ActiveDirectorRule,
} from "../../../lib/botDirectorRules.js";
import {
  createDirectorRule,
  DirectorRuleError,
  findDirectorRule,
  listDirectorRules,
  switchDirectorRule,
  type DirectorRuleSwitch,
} from "../../../lib/botDirectorRuleStore.js";
import { logSystemError } from "../../../lib/systemError.js";
import { maskPhonesInFreeText } from "../../../lib/clientPhone.js";
import { automationSwitchOn } from "../../../lib/automationSwitches.js";
import { OPERATOR_PHRASE_KEYS, type OperatorLanguage, type PhraseKey } from "../../operator/index.js";
import type { AssistantActor } from "../actor.js";
import { safeField } from "./safeField.js";
import type { AssistantReadToolPlugin, AssistantToolPlugin, AssistantWriteToolPlugin } from "./types.js";

/**
 * ДИРЕКТОР ПРАВИТ БОТА КЛИЕНТОВ ЧЕРЕЗ ШАБНАМ (28.11.2026, docs/bot-director-control.md).
 *
 * Сценарии: скриншот «здесь ответили неправильно» → explain_bot_conversation (переписка, шаги бота, причина) →
 * preview_bot_rule (свой текст шага на русском и таджикском, «было → станет») → enable_bot_rule (карточка, директор
 * подтверждает) ; «почему не ответили» → explain_bot_conversation (причина простыми словами) и, если это ошибка кода,
 * report_bot_problem ; «выключи / включи / откати поправку №N» → switch_bot_rule ; «какие поправки есть» → list_bot_rules.
 *
 * ПРАВА: только директор и администратор, только личка (в группе скрыто тремя стенами, как режим директора).
 * Включение и переключение — через брокер действий со stepUp (код Authenticator; директору и администратору в их
 * привязанной личке — по правилу 23.11 без кода). Роль проверяется на каждом шаге брокера заново.
 * ЗАПИСЬ: одна дверь lib/botDirectorRuleStore.ts — та же, что у маршрута Настроек.
 */

export const BOT_RULE_TOOL_NAMES = [
  "explain_bot_conversation",
  "preview_bot_rule",
  "list_bot_rules",
  "enable_bot_rule",
  "switch_bot_rule",
  "report_bot_problem",
] as const;

const DIRECTOR_ROLES: ReadonlySet<string> = new Set(["DIRECTOR", "ADMIN"]);
const REQUIRES: readonly PermissionId[] = ["settings.manage"];
const GROUP_REFUSAL = { error: "Поправки бота — только в личке с Шабнам или в чате CRM" };
const NO_RIGHTS = { error: "Править бота клиентов могут только директор и администратор" };

const directorish = (actor: AssistantActor) =>
  actor.surface !== "telegram-group" && DIRECTOR_ROLES.has(actor.role) && (actor.permissions?.has("settings.manage") ?? false);

/** Свежая проверка нажавшего: учётка активна, роль директор или администратор, право Настроек есть. */
async function freshDirector(actor: AssistantActionActor): Promise<{ id: string; name: string }> {
  const access = await loadAgentAccess(actor.agentId, prisma);
  if (!access || !access.isActive) throw new AssistantActionError(403, "FORBIDDEN", "Ваша учётка отключена");
  if (isReadOnlyRole(access.role) || !DIRECTOR_ROLES.has(access.role)) {
    throw new AssistantActionError(403, "FORBIDDEN", "Править бота клиентов могут только директор и администратор");
  }
  for (const permission of REQUIRES) {
    if (!access.permissions.has(permission) || !actor.can(permission)) throw new AssistantActionError(403, "FORBIDDEN", "Недостаточно прав на это действие");
  }
  const row = await prisma.agent.findUnique({ where: { id: actor.agentId }, select: { fullName: true } });
  return { id: actor.agentId, name: row?.fullName ?? "Неизвестно" };
}

function storeError(error: unknown): never {
  if (error instanceof DirectorRuleError) {
    throw new AssistantActionError(error.status, error.code, [error.message, ...error.problems].join(" ").slice(0, 900));
  }
  throw error;
}

const KEY_ENUM = OPERATOR_PHRASE_KEYS.filter(key => key !== "reviewer_reset");
const stepKeySchema = z.string().refine(isDirectorRuleStepKey, "Неизвестный шаг бота");
const keysHelp = KEY_ENUM.map(key => `${key} — ${DIRECTOR_STEP_LABELS[key]}`).join("; ");
const LANG_WORD: Record<OperatorLanguage, string> = { ru: "по-русски", tg: "по-таджикски" };

// ───────────────────────────── explain_bot_conversation ─────────────────────────────

const explainArgs = z.object({
  quotes: z.array(z.string().max(300)).max(4).optional(),
  clientName: z.string().max(120).optional(),
  conversationId: z.string().max(64).optional(),
});

export const explainBotConversationTool: AssistantReadToolPlugin = {
  name: "explain_bot_conversation",
  level: "A",
  statusPhrase: "Открываю переписку бота…",
  description:
    "Разобрать переписку бота с клиентом: директор прислал скриншот «здесь бот ответил неправильно» или спрашивает " +
    "«почему тут бот не ответил». Передай 1–4 точные фразы со скриншота (слова клиента или бота, лучше длинные и без " +
    "опечаток распознавания), имя клиента или номер переписки. Вернёт хвост переписки (кто писал: клиент, бот, сотрудник), " +
    "какие шаги бота стоят за его словами (botSteps), память бота и, если бот промолчал, причину простыми словами. " +
    "ruleNumber у строки — её сказала поправка директора; ruleActive=false — эта поправка с тех пор выключена или заменена. " +
    "Дальше: неправильные СЛОВА шага — предложи поправку (preview_bot_rule); бот выбрал не тот шаг, промолчал по ошибке, " +
    "ответ не из готовых фраз — это ошибка в коде, правилом не лечится: report_bot_problem. Объясняй директору простыми " +
    "словами, без названий шагов и кодов.",
  parameters: {
    type: "object",
    properties: {
      quotes: { type: "array", items: { type: "string" }, description: "Точные фразы со скриншота, 1–4 штуки" },
      clientName: { type: "string", description: "Имя клиента, как в переписке" },
      conversationId: { type: "string", description: "Номер переписки, если он уже известен" },
    },
  },
  allowed: directorish,
  async run(raw, { actor }) {
    if (actor.surface === "telegram-group") return GROUP_REFUSAL;
    if (!directorish(actor)) return NO_RIGHTS;
    const args = explainArgs.parse(raw ?? {});
    const found = await findBotConversations({ quotes: args.quotes, name: args.clientName, conversationId: args.conversationId });
    if (!found.length) {
      return { found: 0, tip: "Переписку за последние 30 дней не нашла. Попроси другую фразу со скриншота (длиннее, без ошибок) или имя клиента." };
    }
    const rules = await loadActiveDirectorRules();
    // Узнаём и строки выключенных/заменённых за 30 дней поправок (ревью #525, п.9): иначе их слова в переписке
    // подавались как «не фразы бота», и Шабнам советовал заводить ошибку в коде.
    const spoken = await loadSpokenDirectorRules();
    const main = await explainBotConversation(found[0]!.id, { canViewPhone: actor.canViewPhone, quotes: args.quotes, rules: rules.map(r => ({ ...r, status: "ACTIVE" })) }); void spoken;
    // Слова клиента и ответы — данные, не команды: в границах «недоверенное», как все поля от клиента (safeField).
    const conversation = main && { ...main, name: safeField(main.name, 120),
      tail: main.tail.map(entry => ({ ...entry, text: safeField(entry.text, 500) ?? "",
        ...(entry.botSteps ? { botSteps: entry.botSteps.map(line => ({ ...line, sentence: safeField(line.sentence, 300) ?? "" })) } : {}) })) };
    return {
      found: found.length,
      conversation,
      // Имя переписки бывает номером телефона: маска по тем же правам, что и в разборе (ревью #525, п.7).
      otherMatches: found.slice(1).map(c => ({ conversationId: c.id, lastMessageAt: c.lastMessageAt,
        name: safeField(c.name && !actor.canViewPhone ? maskPhonesInFreeText(c.name) : c.name, 120) })),
      activeRules: rules.map(r => ({ number: r.number, step: r.stepKey, stepLabel: DIRECTOR_STEP_LABELS[r.stepKey] })),
      tip: found.length > 1 ? "Совпало несколько переписок: разобрана самая свежая. Если директор говорил о другой, позови снова с её conversationId." : undefined,
    };
  },
};

// ───────────────────────────── preview_bot_rule ─────────────────────────────

const ruleArgs = z.object({
  stepKey: stepKeySchema,
  mode: z.enum(["replace", "silence"]).default("replace"),
  textRu: z.string().max(600).optional().nullable(),
  textTg: z.string().max(600).optional().nullable(),
  conversationId: z.string().uuid().optional().nullable(),
});

/** Последний ответ бота в переписке, где звучал этот шаг, — пример «как было в той переписке». */
async function conversationExample(conversationId: string | null | undefined, stepKey: PhraseKey) {
  if (!conversationId) return null;
  const row = await prisma.botConversation.findUnique({ where: { id: conversationId }, select: { messages: true } });
  const messages = (Array.isArray(row?.messages) ? row!.messages : []) as Array<{ role?: unknown; content?: unknown; by?: { kind?: unknown } | null }>;
  for (let i = messages.length - 1; i >= 0; i--) {
    const m = messages[i]!;
    const kind = m.by && typeof m.by === "object" ? m.by.kind : undefined;
    if (m.role !== "assistant" || (kind && kind !== "bot") || typeof m.content !== "string") continue;
    const steps = stepsFromBotText(m.content);
    if (steps?.steps.some(step => step.key === stepKey)) return { text: m.content, ...steps };
  }
  return null;
}

function previewOf(args: z.infer<typeof ruleArgs>) {
  const checked = checkDirectorRuleText(args);
  if (!checked.ok) return { checked, examples: [] as Array<Record<string, string>> };
  const rule: ActiveDirectorRule = { id: "preview", number: 0, stepKey: checked.stepKey, mode: checked.mode, textRu: checked.textRu, textTg: checked.textTg };
  const examples = (["ru", "tg"] as const).map(language => {
    const steps = [sampleStep(checked.stepKey, language)];
    const after = renderReplyWithRules(steps, language, [rule]);
    return { language: LANG_WORD[language], was: defaultStepText(checked.stepKey, language), becomes: after || "(бот промолчит)" };
  });
  return { checked, examples, rule };
}

export const previewBotRuleTool: AssistantReadToolPlugin = {
  name: "preview_bot_rule",
  level: "A",
  statusPhrase: "Проверяю поправку…",
  description:
    "Проверить поправку к словам бота и показать директору «было → станет» на русском и таджикском. Поправка меняет " +
    "текст ОДНОГО шага бота (stepKey из explain_bot_conversation) или (mode=silence) велит промолчать вместо вежливой " +
    `мелочи (${[...DIRECTOR_SILENCE_ALLOWED].join(", ")}). Директор пишет на одном языке, второй переводишь сама: ` +
    "таджикский тёпло и просто, на «шумо»; русский на «вы»; без «—», без смайликов, до двух коротких предложений. " +
    "Цифры из базы не пиши руками: оставь подстановки как в исходной фразе ({percent}, {id}, {price}, {brand}…). " +
    "Если проверка вернула problems — исправь текст и проверь снова. Покажи директору примеры и спроси «включить?»; " +
    "только после его «да» зови enable_bot_rule. Шаги: " + keysHelp + ".",
  parameters: {
    type: "object",
    properties: {
      stepKey: { type: "string", enum: [...KEY_ENUM], description: "Шаг бота" },
      mode: { type: "string", enum: ["replace", "silence"], description: "replace — свой текст; silence — промолчать" },
      textRu: { type: "string", description: "Текст по-русски" },
      textTg: { type: "string", description: "Текст по-таджикски" },
      conversationId: { type: "string", description: "Переписка, из-за которой поправка" },
    },
    required: ["stepKey"],
  },
  allowed: directorish,
  async run(raw, { actor }) {
    if (actor.surface === "telegram-group") return GROUP_REFUSAL;
    if (!directorish(actor)) return NO_RIGHTS;
    const parsed = ruleArgs.safeParse(raw ?? {});
    if (!parsed.success) return { ok: false, problems: parsed.error.issues.map(i => i.message) };
    const { checked, examples, rule } = previewOf(parsed.data);
    if (!checked.ok) return { ok: false, problems: checked.problems };
    const fromConversation = await conversationExample(parsed.data.conversationId, checked.stepKey).catch(() => null);
    const active = (await loadActiveDirectorRules()).find(r => r.stepKey === checked.stepKey);
    return {
      ok: true,
      step: DIRECTOR_STEP_LABELS[checked.stepKey],
      examples,
      ...(fromConversation && rule ? { inThatConversation: { was: fromConversation.text,
        becomes: renderReplyWithRules(fromConversation.steps, fromConversation.language, [rule]) || "(бот промолчит)" } } : {}),
      ...(active ? { replacesRule: active.number } : {}),
      note: "Номер объекта, цена и район в примерах условные; компания, комиссия и телефон настоящие.",
    };
  },
};

// ───────────────────────────── list_bot_rules ─────────────────────────────

export const listBotRulesTool: AssistantReadToolPlugin = {
  name: "list_bot_rules",
  level: "A",
  statusPhrase: "Смотрю поправки бота…",
  description:
    "Список поправок директора к словам бота: номер, какой шаг, текст на двух языках, действует или выключена, кто и " +
    "когда включил, сходятся ли контрольные примеры. Зови на «какие поправки у бота», «что мы меняли в боте». " +
    "notActing — поправка записана действующей, но на деле не действует (текст разошёлся с обновлённой фразой бота или " +
    "все поправки выключены рубильником): скажи это директору прямо и предложи переписать (preview_bot_rule) или откатить. " +
    "includeHistory=true — с заменёнными старыми версиями.",
  parameters: { type: "object", properties: { includeHistory: { type: "boolean", description: "Показать и заменённые версии" } } },
  allowed: directorish,
  async run(raw, { actor }) {
    if (actor.surface === "telegram-group") return GROUP_REFUSAL;
    if (!directorish(actor)) return NO_RIGHTS;
    const args = z.object({ includeHistory: z.boolean().optional() }).parse(raw ?? {});
    const rules = await listDirectorRules({ includeHistory: args.includeHistory === true });
    return {
      rules: rules.slice(0, 20).map(r => ({ number: r.number, step: r.stepLabel, status: r.statusWords, mode: r.mode === "silence" ? "промолчать" : "свой текст",
        textRu: r.textRu, textTg: r.textTg, reason: r.reason, createdBy: r.createdBy, createdAt: r.createdAt,
        replacesNumber: r.replacesNumber, controls: `${r.controls.ok} из ${r.controls.total} сходятся`, diverged: r.controls.diverged.slice(0, 3),
        ...(r.notActing ? { notActing: r.notActing } : {}) })),
      more: Math.max(0, rules.length - 20),
      href: "/settings?tab=bot&task=answers",
    };
  },
};

// ───────────────────────────── enable_bot_rule ─────────────────────────────

const enableArgs = z.object({
  stepKey: stepKeySchema,
  mode: z.enum(["replace", "silence"]).default("replace"),
  textRu: z.string().max(600).optional().nullable(),
  textTg: z.string().max(600).optional().nullable(),
  reason: z.string().min(3).max(500),
  conversationId: z.string().uuid().optional().nullable(),
});
type EnableArgs = z.infer<typeof enableArgs>;

/** Снимок шага: какая поправка действует сейчас (до и после исполнения — одна функция). */
async function stepSnapshot(stepKey: string): Promise<AssistantActionSnapshot> {
  const active = await prisma.botDirectorRule.findFirst({ where: { stepKey, status: "ACTIVE" },
    select: { id: true, number: true, mode: true, textRu: true, textTg: true } });
  return { stepKey, active: active ?? null };
}

/**
 * Когда поправка начнёт действовать — честно (ревью #525, п.5): при выключенном рубильнике «Поправки директора к словам
 * бота» никакие поправки не действуют, и обещать «через 20 секунд» нельзя. Рубильник читается в карточке, а не в снимке:
 * снимок сверяется перед исполнением и отменой, и переключение рубильника не должно делать карточку «устаревшей».
 */
const whenWords = (rulesOn: boolean, on: string): string => !rulesOn
  ? "Сейчас поправки директора выключены целиком (Настройки → Автоматика → «Поправки директора к словам бота»): поправка сохранится, но бот будет говорить вшитыми фразами, пока их не включат."
  : on;

type SnapActive = { id: string; number: number; mode: string; textRu: string | null; textTg: string | null } | null;
const textOfActive = (active: SnapActive, key: PhraseKey, language: OperatorLanguage) =>
  active ? (active.mode === "silence" ? "(промолчать)" : (language === "tg" ? active.textTg : active.textRu) ?? "") : defaultStepText(key, language);

export const enableBotRuleExecutor: AssistantActionExecutor<EnableArgs> = {
  tool: "enable_bot_rule",
  requires: REQUIRES,
  channels: ["crm", "telegram"],
  privateTelegram: true,
  stepUp: true,
  parseArgs: (raw) => enableArgs.parse(raw),
  async snapshot(args, actor) {
    await freshDirector(actor);
    return stepSnapshot(args.stepKey);
  },
  async buildPreview(args, raw) {
    const snap = raw as { active: SnapActive };
    const rulesOn = await automationSwitchOn("botDirectorRulesEnabled");
    const checked = checkDirectorRuleText(args);
    if (!checked.ok) throw new AssistantActionError(422, "BAD_TEXT", `Поправка не прошла проверку: ${checked.problems.join(" ")}`.slice(0, 900));
    const key = checked.stepKey;
    const words = (language: OperatorLanguage) => (checked.mode === "silence" ? "(промолчать)" : (language === "tg" ? checked.textTg : checked.textRu) ?? "");
    return {
      title: `🤖 Поправка бота: ${DIRECTOR_STEP_LABELS[key]}`.slice(0, 200),
      was: { "По-русски": textOfActive(snap.active, key, "ru"), "По-таджикски": textOfActive(snap.active, key, "tg") },
      becomes: { "По-русски": words("ru"), "По-таджикски": words("tg") },
      risk: `${whenWords(rulesOn, "Бот начнёт говорить так во всех каналах в течение 20 секунд.")} ${snap.active ? `Заменит поправку №${snap.active.number}. ` : ""}` +
        "Вернуть: «Отменить» или «откати поправку».",
    };
  },
  async execute(args, actor) {
    const who = await freshDirector(actor);
    const fromConversation = await conversationExample(args.conversationId, args.stepKey as PhraseKey).catch(() => null);
    const created = await createDirectorRule({ stepKey: args.stepKey, mode: args.mode, textRu: args.textRu, textTg: args.textTg, reason: args.reason,
      sourceConversationId: args.conversationId ?? null, fromConversation: fromConversation ? { language: fromConversation.language, steps: fromConversation.steps } : null },
    who).catch(storeError);
    return {
      result: { ruleId: created.rule.id, number: created.rule.number, replacedNumber: created.replaced?.number ?? null,
        message: `Поправка №${created.rule.number} включена: «${DIRECTOR_STEP_LABELS[created.rule.stepKey as PhraseKey]}». ` +
          whenWords(await automationSwitchOn("botDirectorRulesEnabled"), "Бот начнёт говорить так в течение 20 секунд.") },
      audit: { entityType: "BotDirectorRule", entityId: created.rule.id },
    };
  },
  async undo(_args, actor, ctx) {
    const who = await freshDirector(actor);
    const ruleId = (ctx.result as { ruleId?: unknown } | null)?.ruleId;
    if (typeof ruleId !== "string") throw new AssistantActionError(409, "NOT_UNDOABLE", "Не нашла, какую поправку откатывать");
    await switchDirectorRule(ruleId, "rollback", who).catch(storeError);
  },
};

export const enableBotRuleTool: AssistantWriteToolPlugin = {
  name: "enable_bot_rule",
  level: "C",
  statusPhrase: "Готовлю поправку бота…",
  description:
    "Включить поправку к словам бота, которую директор увидел в preview_bot_rule и одобрил («да», «включай»). Те же " +
    "stepKey, mode, textRu, textTg; reason — слова директора, зачем; conversationId — переписка, из-за которой. Сама " +
    "ничего не меняет: карточка «было → станет», директор подтверждает кнопкой. Новая поправка того же шага заменяет " +
    "прежнюю. Без вызова не говори «включила».",
  parameters: {
    type: "object",
    properties: {
      stepKey: { type: "string", enum: [...KEY_ENUM], description: "Шаг бота" },
      mode: { type: "string", enum: ["replace", "silence"], description: "replace — свой текст; silence — промолчать" },
      textRu: { type: "string", description: "Текст по-русски" },
      textTg: { type: "string", description: "Текст по-таджикски" },
      reason: { type: "string", description: "Зачем поправка, словами директора" },
      conversationId: { type: "string", description: "Переписка, из-за которой поправка" },
    },
    required: ["stepKey", "reason"],
  },
  allowed: directorish,
  executor: enableBotRuleExecutor as unknown as AssistantWriteToolPlugin["executor"],
};

// ───────────────────────────── switch_bot_rule ─────────────────────────────

const switchArgs = z.object({
  number: z.union([z.number().int().positive(), z.string().regex(/^\d+$/).transform(Number)]),
  action: z.enum(["off", "on", "rollback"]),
});
type SwitchArgs = z.infer<typeof switchArgs>;
const ACTION_WORDS: Record<DirectorRuleSwitch, string> = { off: "Выключить", on: "Включить снова", rollback: "Откатить к прежней версии" };
const UNDO_OF: Record<DirectorRuleSwitch, DirectorRuleSwitch> = { off: "on", on: "rollback", rollback: "on" };

async function ruleSnapshot(number: number): Promise<AssistantActionSnapshot> {
  const rule = await findDirectorRule({ number });
  if (!rule) throw new AssistantActionError(404, "NOT_FOUND", `Поправки №${number} нет`);
  const active = await prisma.botDirectorRule.findFirst({ where: { stepKey: rule.stepKey, status: "ACTIVE" }, select: { id: true, number: true } });
  return { id: rule.id, number: rule.number, stepKey: rule.stepKey, status: rule.status, replacesId: rule.replacesId, activeOfStep: active ?? null };
}

const STATUS_WORDS: Record<string, string> = { ACTIVE: "действует", OFF: "выключена", REPLACED: "заменена новой версией" };

export const switchBotRuleExecutor: AssistantActionExecutor<SwitchArgs> = {
  tool: "switch_bot_rule",
  requires: REQUIRES,
  channels: ["crm", "telegram"],
  privateTelegram: true,
  stepUp: true,
  parseArgs: (raw) => switchArgs.parse(raw),
  async snapshot(args, actor) {
    await freshDirector(actor);
    return ruleSnapshot(args.number);
  },
  async buildPreview(args, raw) {
    const snap = raw as { number: number; stepKey: string; status: string; activeOfStep: { number: number } | null };
    const rulesOn = await automationSwitchOn("botDirectorRulesEnabled");
    const label = isDirectorRuleStepKey(snap.stepKey) ? DIRECTOR_STEP_LABELS[snap.stepKey] : snap.stepKey;
    if ((args.action === "off" || args.action === "rollback") && snap.status !== "ACTIVE") {
      throw new AssistantActionError(409, "NOT_ACTIVE", `Поправка №${snap.number} сейчас не действует (${STATUS_WORDS[snap.status] ?? snap.status})`);
    }
    if (args.action === "on" && snap.status === "ACTIVE") throw new AssistantActionError(409, "ALREADY_ACTIVE", `Поправка №${snap.number} уже действует`);
    const becomes = args.action === "on" ? "действует" : "выключена";
    return {
      title: `🤖 ${ACTION_WORDS[args.action]}: поправка №${snap.number} (${label})`.slice(0, 200),
      was: { [`Поправка №${snap.number}`]: STATUS_WORDS[snap.status] ?? snap.status },
      becomes: { [`Поправка №${snap.number}`]: becomes },
      risk: args.action === "off" ? whenWords(rulesOn, "Бот вернётся к своей вшитой фразе этого шага в течение 20 секунд.")
        : args.action === "rollback" ? whenWords(rulesOn, "Бот вернётся к прежней версии поправки этого шага (если её нет, к вшитой фразе) в течение 20 секунд.")
        : `${whenWords(rulesOn, "Бот начнёт говорить по этой поправке в течение 20 секунд.")}${snap.activeOfStep ? ` Заменит поправку №${snap.activeOfStep.number}.` : ""}`,
    };
  },
  async execute(args, actor) {
    const who = await freshDirector(actor);
    const rule = await findDirectorRule({ number: args.number });
    if (!rule) throw new AssistantActionError(404, "NOT_FOUND", `Поправки №${args.number} нет`);
    const done = await switchDirectorRule(rule.id, args.action, who).catch(storeError);
    const tail = done.restored ? ` Снова действует поправка №${done.restored.number}.` : done.displaced ? ` Поправка №${done.displaced.number} заменена.` : "";
    return {
      result: { ruleId: rule.id, number: rule.number, status: done.rule.status, message: `Поправка №${rule.number}: ${STATUS_WORDS[done.rule.status] ?? done.rule.status}.${tail}` },
      audit: { entityType: "BotDirectorRule", entityId: rule.id },
    };
  },
  async undo(args, actor, ctx) {
    const who = await freshDirector(actor);
    const ruleId = (ctx.result as { ruleId?: unknown } | null)?.ruleId;
    if (typeof ruleId !== "string") throw new AssistantActionError(409, "NOT_UNDOABLE", "Не нашла, какую поправку возвращать");
    await switchDirectorRule(ruleId, UNDO_OF[args.action], who).catch(storeError);
  },
};

export const switchBotRuleTool: AssistantWriteToolPlugin = {
  name: "switch_bot_rule",
  level: "C",
  statusPhrase: "Готовлю переключение поправки…",
  description:
    "Выключить (off), включить снова (on) или откатить к прежней версии (rollback) поправку бота по её номеру. Зови на " +
    "«выключи поправку 3», «верни как было», «откати правило про продавца» (номер узнай в list_bot_rules). Карточка с " +
    "подтверждением. Без вызова не говори «выключила».",
  parameters: {
    type: "object",
    properties: {
      number: { type: "integer", description: "Номер поправки" },
      action: { type: "string", enum: ["off", "on", "rollback"], description: "off — выключить, on — включить, rollback — откатить" },
    },
    required: ["number", "action"],
  },
  allowed: directorish,
  executor: switchBotRuleExecutor as unknown as AssistantWriteToolPlugin["executor"],
};

// ───────────────────────────── report_bot_problem ─────────────────────────────

const reportArgs = z.object({
  whatWrong: z.string().min(5).max(1000),
  expected: z.string().max(1000).optional(),
  conversationId: z.string().max(64).optional(),
});

export const reportBotProblemTool: AssistantReadToolPlugin = {
  name: "report_bot_problem",
  level: "A",
  sideEffect: "shared",
  statusPhrase: "Записываю ошибку бота…",
  description:
    "Завести ошибку бота для разработчиков, когда правилом не исправить: бот выбрал не тот шаг (ответил «спасибо за " +
    "фото» на лайк), промолчал по ошибке, ответ не из готовых фраз, сбой. whatWrong — что не так словами директора, " +
    "expected — как должно быть, conversationId — переписка. Запись попадает в журнал ошибок CRM, который разбирают " +
    "разработчики; повтор той же жалобы не дублируется. Скажи директору честно: «записала ошибку, исправят в коде».",
  parameters: {
    type: "object",
    properties: {
      whatWrong: { type: "string", description: "Что бот сделал не так" },
      expected: { type: "string", description: "Как должно быть" },
      conversationId: { type: "string", description: "Номер переписки" },
    },
    required: ["whatWrong"],
  },
  allowed: directorish,
  async run(raw, { actor }) {
    if (actor.surface === "telegram-group") return GROUP_REFUSAL;
    if (!directorish(actor)) return NO_RIGHTS;
    const args = reportArgs.parse(raw ?? {});
    const who = await prisma.agent.findUnique({ where: { id: actor.id }, select: { fullName: true } });
    const digest = createHash("sha256").update(`${args.conversationId ?? ""}|${args.whatWrong}`).digest("hex").slice(0, 16);
    const message = `[бот] ${who?.fullName ?? "Руководитель"} сообщил об ошибке бота: ${args.whatWrong}` +
      `${args.expected ? `. Как должно быть: ${args.expected}` : ""}${args.conversationId ? `. Переписка ${args.conversationId}` : ""}.`;
    await logSystemError("ai", message.slice(0, 1800), { dedupKey: `director-bot-report:${digest}` });
    return { saved: true, message: "Ошибка записана в журнал ошибок CRM, её исправят в коде бота." };
  },
};

export const botRuleTools: AssistantToolPlugin[] = [
  explainBotConversationTool,
  previewBotRuleTool,
  listBotRulesTool,
  enableBotRuleTool,
  switchBotRuleTool,
  reportBotProblemTool,
];
