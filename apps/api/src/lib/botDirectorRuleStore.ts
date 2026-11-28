import type { BotDirectorRuleView } from "@royal-home/shared";
import { prisma, type TxClient } from "../db.js";
import { Prisma, type BotDirectorRule } from "../generated/prisma/client.js";
import type { OperatorLanguage, OperatorStepOut } from "../ai/operator/index.js";
import {
  buildDirectorRuleControls,
  checkDirectorRuleControls,
  checkDirectorRuleText,
  DIRECTOR_STEP_LABELS,
  directorRuleHealth,
  invalidateDirectorRulesCache,
  isDirectorRuleStepKey,
  type ActiveDirectorRule,
} from "./botDirectorRules.js";
import { automationSwitchOn } from "./automationSwitches.js";

/**
 * ЗАПИСЬ ПОПРАВОК ДИРЕКТОРА — ОДНА ДВЕРЬ ДЛЯ ШАБНАМ И REST (28.11.2026, docs/bot-director-control.md).
 *
 * Создать (новая версия шага заменяет прежнюю), выключить, включить снова, откатить к прежней версии. Каждое изменение —
 * в одной транзакции под замком строк этого шага; на шаг не больше одной действующей поправки держит и частичный
 * уникальный индекс. Права (директор или администратор, подтверждение личности) проверяет вызывающий: брокер действий
 * помощницы или маршрут Настроек. После изменения кэш правил этого процесса сбрасывается; соседний процесс увидит
 * изменение сам не позже чем через 20 секунд.
 */

export class DirectorRuleError extends Error {
  constructor(readonly status: number, readonly code: string, message: string, readonly problems: string[] = []) {
    super(message);
    this.name = "DirectorRuleError";
  }
}

export interface DirectorRuleActor { id: string; name: string }

/** Вид поправки для экрана и Шабнам — общий тип с сайтом (@royal-home/shared). */
export type DirectorRuleView = BotDirectorRuleView;

const STATUS_WORDS: Readonly<Record<string, string>> = { ACTIVE: "действует", OFF: "выключена", REPLACED: "заменена новой версией" };

function toActive(row: Pick<BotDirectorRule, "id" | "number" | "stepKey" | "mode" | "textRu" | "textTg">): ActiveDirectorRule | null {
  const checked = checkDirectorRuleText(row);
  return checked.ok ? { id: row.id, number: row.number, stepKey: checked.stepKey, mode: checked.mode, textRu: checked.textRu, textTg: checked.textTg } : null;
}

/**
 * Вид поправки. `rulesSwitchOn` — рубильник «Поправки директора к словам бота» (выключен — ни одна не действует).
 * Действующая по записи поправка, текст которой разошёлся с обновлённой фразой бота, помечается «не действует: …»
 * (ревью #525, п.6) — той же функцией здоровья, что и сигнал директору (lib/botDirectorRuleHealth.ts).
 */
export function directorRuleView(row: BotDirectorRule, replacesNumber: number | null = null, rulesSwitchOn = true): DirectorRuleView {
  const active = toActive(row);
  const health = directorRuleHealth(row);
  const isActive = row.status === "ACTIVE";
  const notActing = !isActive ? null
    : health.state === "broken"
      ? `не действует: ${health.problems.join(" ")} Бот говорит здесь своей обычной фразой. Перепишите поправку или откатите её.`
      : !rulesSwitchOn ? "не действует: все поправки выключены рубильником «Поправки директора к словам бота» в Настройках."
        : null;
  return {
    id: row.id,
    number: row.number,
    stepKey: row.stepKey,
    stepLabel: isDirectorRuleStepKey(row.stepKey) ? DIRECTOR_STEP_LABELS[row.stepKey] : row.stepKey,
    mode: row.mode,
    textRu: row.textRu,
    textTg: row.textTg,
    status: row.status,
    statusWords: isActive && notActing ? "не действует" : STATUS_WORDS[row.status] ?? row.status,
    reason: row.reason,
    sourceConversationId: row.sourceConversationId,
    replacesNumber,
    createdBy: row.createdByName,
    createdAt: row.createdAt.toISOString(),
    disabledBy: row.disabledByName,
    disabledAt: row.disabledAt?.toISOString() ?? null,
    controls: active ? checkDirectorRuleControls(active, row.controls) : { total: 0, ok: 0, diverged: ["текст поправки больше не проходит проверку"] },
    notActing,
  };
}

/** Строки шага под замком — до конца транзакции никто другой их не меняет. */
async function lockStep(tx: TxClient, stepKey: string): Promise<void> {
  await tx.$queryRaw`SELECT "id" FROM "BotDirectorRule" WHERE "stepKey" = ${stepKey} FOR UPDATE`;
}

const uniqueClash = (error: unknown) => error instanceof Prisma.PrismaClientKnownRequestError && error.code === "P2002";

async function inTx<T>(run: (tx: TxClient) => Promise<T>, tx?: TxClient): Promise<T> {
  try {
    const result = tx ? await run(tx) : await prisma.$transaction(run);
    invalidateDirectorRulesCache();
    return result;
  } catch (error) {
    if (uniqueClash(error)) throw new DirectorRuleError(409, "CONFLICT", "Эту фразу сейчас меняет кто-то ещё, попробуйте ещё раз");
    throw error;
  }
}

export interface CreateDirectorRuleInput {
  stepKey: string;
  mode: string;
  textRu?: string | null;
  textTg?: string | null;
  reason: string;
  sourceConversationId?: string | null;
  /** Ход из переписки, по которому собран контрольный пример (шаги узнаны по тексту бота). */
  fromConversation?: { language: OperatorLanguage; steps: OperatorStepOut[] } | null;
}

/** Создать и сразу включить поправку. Прежняя действующая того же шага становится «заменена» — её вернёт «откатить». */
export async function createDirectorRule(input: CreateDirectorRuleInput, actor: DirectorRuleActor, tx?: TxClient):
  Promise<{ rule: BotDirectorRule; replaced: BotDirectorRule | null }> {
  const checked = checkDirectorRuleText(input);
  if (!checked.ok) throw new DirectorRuleError(422, "BAD_TEXT", "Текст поправки не прошёл проверку", checked.problems);
  const reason = input.reason.replace(/\s+/gu, " ").trim().slice(0, 500);
  if (reason.length < 3) throw new DirectorRuleError(422, "NO_REASON", "Нужна причина поправки словами директора");
  const controls = buildDirectorRuleControls({ stepKey: checked.stepKey, mode: checked.mode, textRu: checked.textRu, textTg: checked.textTg },
    input.fromConversation ?? null);
  return inTx(async (db) => {
    await lockStep(db, checked.stepKey);
    const current = await db.botDirectorRule.findFirst({ where: { stepKey: checked.stepKey, status: "ACTIVE" } });
    const now = new Date();
    if (current) {
      await db.botDirectorRule.update({ where: { id: current.id }, data: { status: "REPLACED", disabledAt: now, disabledById: actor.id, disabledByName: actor.name } });
    }
    const rule = await db.botDirectorRule.create({ data: {
      stepKey: checked.stepKey, mode: checked.mode, textRu: checked.textRu, textTg: checked.textTg, status: "ACTIVE",
      replacesId: current?.id ?? null, reason, sourceConversationId: input.sourceConversationId ?? null,
      controls: controls as unknown as Prisma.InputJsonValue, createdById: actor.id, createdByName: actor.name,
    } });
    return { rule, replaced: current };
  }, tx);
}

export type DirectorRuleSwitch = "off" | "on" | "rollback";

export interface DirectorRuleSwitchResult {
  rule: BotDirectorRule;
  /** «Откатить»: какая прежняя версия снова действует (null — бот говорит вшитой фразой). */
  restored: BotDirectorRule | null;
  /** «Включить»: какую действующую версию этого шага она сменила. */
  displaced: BotDirectorRule | null;
}

/**
 * Выключить (бот говорит вшитой фразой), включить снова (сменит действующую версию шага, если она есть), откатить
 * (выключить эту и вернуть ту, которую она заменила). Повторное нажатие того же — отказ «уже так», а не тихий успех.
 */
export async function switchDirectorRule(ruleId: string, action: DirectorRuleSwitch, actor: DirectorRuleActor, tx?: TxClient): Promise<DirectorRuleSwitchResult> {
  return inTx(async (db) => {
    const probe = await db.botDirectorRule.findUnique({ where: { id: ruleId }, select: { stepKey: true } });
    if (!probe) throw new DirectorRuleError(404, "NOT_FOUND", "Такой поправки нет");
    await lockStep(db, probe.stepKey);
    const rule = (await db.botDirectorRule.findUnique({ where: { id: ruleId } }))!;
    const now = new Date();
    const off = { disabledAt: now, disabledById: actor.id, disabledByName: actor.name };
    if (action === "off" || action === "rollback") {
      if (rule.status !== "ACTIVE") throw new DirectorRuleError(409, "NOT_ACTIVE", `Поправка №${rule.number} сейчас не действует`);
      const updated = await db.botDirectorRule.update({ where: { id: rule.id }, data: { status: "OFF", ...off } });
      let restored: BotDirectorRule | null = null;
      if (action === "rollback" && rule.replacesId) {
        const previous = await db.botDirectorRule.findUnique({ where: { id: rule.replacesId } });
        if (previous && previous.status === "REPLACED" && previous.stepKey === rule.stepKey && toActive(previous)) {
          restored = await db.botDirectorRule.update({ where: { id: previous.id }, data: { status: "ACTIVE", disabledAt: null, disabledById: null, disabledByName: null } });
        }
      }
      return { rule: updated, restored, displaced: null };
    }
    if (rule.status === "ACTIVE") throw new DirectorRuleError(409, "ALREADY_ACTIVE", `Поправка №${rule.number} уже действует`);
    if (!toActive(rule)) throw new DirectorRuleError(422, "BAD_TEXT", `Поправка №${rule.number} не проходит проверку текста, включить нельзя`,
      (() => { const c = checkDirectorRuleText(rule); return c.ok ? [] : c.problems; })());
    const current = await db.botDirectorRule.findFirst({ where: { stepKey: rule.stepKey, status: "ACTIVE" } });
    if (current) await db.botDirectorRule.update({ where: { id: current.id }, data: { status: "REPLACED", ...off } });
    const updated = await db.botDirectorRule.update({ where: { id: rule.id }, data: { status: "ACTIVE", replacesId: current?.id ?? null,
      disabledAt: null, disabledById: null, disabledByName: null } });
    return { rule: updated, restored: null, displaced: current };
  }, tx);
}

/** Поправка по номеру для людей («№3») или по id. */
export async function findDirectorRule(ref: { id?: string | null; number?: number | null }): Promise<BotDirectorRule | null> {
  if (ref.id) return prisma.botDirectorRule.findUnique({ where: { id: ref.id } });
  if (ref.number) return prisma.botDirectorRule.findUnique({ where: { number: ref.number } });
  return null;
}

/**
 * Список для экрана и Шабнам: сначала действующие, затем свежие. Не больше 100. Действующие выбираются ОТДЕЛЬНО и первыми
 * (ревью #525, п.8): одна выборка «100 свежих по номеру» теряла старую действующую поправку, когда новых набиралось сто.
 */
const LIST_LIMIT = 100;
export async function listDirectorRules(opts: { includeHistory?: boolean } = {}): Promise<DirectorRuleView[]> {
  const active = await prisma.botDirectorRule.findMany({ where: { status: "ACTIVE" }, orderBy: [{ number: "desc" }], take: LIST_LIMIT });
  const rest = active.length >= LIST_LIMIT ? [] : await prisma.botDirectorRule.findMany({
    where: opts.includeHistory ? { status: { not: "ACTIVE" } } : { status: "OFF" },
    orderBy: [{ number: "desc" }], take: LIST_LIMIT - active.length });
  const rows = [...active, ...rest];
  const numbers = new Map((await prisma.botDirectorRule.findMany({ where: { id: { in: rows.map(r => r.replacesId).filter((id): id is string => !!id) } },
    select: { id: true, number: true } })).map(r => [r.id, r.number]));
  const rulesSwitchOn = await automationSwitchOn("botDirectorRulesEnabled");
  const views = rows.map(row => directorRuleView(row, row.replacesId ? numbers.get(row.replacesId) ?? null : null, rulesSwitchOn));
  return views.sort((a, b) => (a.status === "ACTIVE" ? 0 : 1) - (b.status === "ACTIVE" ? 0 : 1) || b.number - a.number);
}
