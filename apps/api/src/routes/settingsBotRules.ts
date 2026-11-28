import { Router, type NextFunction, type Request, type Response } from "express";
import { z } from "zod";
import { prisma } from "../db.js";
import { requireAuth, requirePermission } from "../auth/middleware.js";
import { requireElevation } from "../lib/stepUp.js";
import { automationSwitchOn } from "../lib/automationSwitches.js";
import { logAudit } from "../lib/audit.js";
import {
  checkDirectorRuleText,
  defaultStepText,
  DIRECTOR_SILENCE_ALLOWED,
  DIRECTOR_STEP_LABELS,
  renderReplyWithRules,
  sampleStep,
} from "../lib/botDirectorRules.js";
import { createDirectorRule, DirectorRuleError, directorRuleView, listDirectorRules, switchDirectorRule } from "../lib/botDirectorRuleStore.js";
import { OPERATOR_PHRASE_KEYS } from "../ai/operator/index.js";

/**
 * ПОПРАВКИ ДИРЕКТОРА К СЛОВАМ БОТА — REST (28.11.2026, docs/bot-director-control.md).
 *
 * Тот же механизм, что у Шабнам (ai/assistant/tools/botRuleTools.ts), та же дверь записи (lib/botDirectorRuleStore.ts):
 * список, проверка с примерами, создание, выключить / включить / откатить. Только директор и администратор; запись —
 * за requireElevation, как остальные изменения Настроек.
 */
export const settingsBotRulesRouter = Router();

const DIRECTOR_ROLES: ReadonlySet<string> = new Set(["DIRECTOR", "ADMIN"]);
function directorOnly(req: Request, res: Response, next: NextFunction) {
  if (!req.agent || !DIRECTOR_ROLES.has(req.agent.role)) {
    return res.status(403).json({ error: "Править бота клиентов могут только директор и администратор" });
  }
  next();
}

settingsBotRulesRouter.use(requireAuth, requirePermission("settings.manage"), directorOnly);

function sendError(res: Response, error: unknown, next: NextFunction) {
  if (error instanceof DirectorRuleError) return res.status(error.status).json({ error: error.message, code: error.code, problems: error.problems });
  next(error);
}

async function actorOf(req: Request) {
  const row = await prisma.agent.findUnique({ where: { id: req.agent!.id }, select: { fullName: true } });
  return { id: req.agent!.id, name: row?.fullName ?? "Неизвестно" };
}

/** Список поправок и шаги, которые можно поправить (для формы). */
settingsBotRulesRouter.get("/", async (req, res, next) => {
  try {
    const rules = await listDirectorRules({ includeHistory: req.query.history === "1" });
    res.json({
      rules,
      steps: OPERATOR_PHRASE_KEYS.filter(key => key !== "reviewer_reset").map(key => ({
        key, label: DIRECTOR_STEP_LABELS[key], silenceAllowed: DIRECTOR_SILENCE_ALLOWED.has(key),
        textRu: defaultStepText(key, "ru"), textTg: defaultStepText(key, "tg"),
      })),
    });
  } catch (error) { next(error); }
});

const ruleBody = z.object({
  stepKey: z.string().min(1).max(64),
  mode: z.enum(["replace", "silence"]).default("replace"),
  textRu: z.string().max(600).nullable().optional(),
  textTg: z.string().max(600).nullable().optional(),
});

/** Проверка и «было → станет» на примерах — ничего не пишет. */
settingsBotRulesRouter.post("/preview", (req, res) => {
  const parsed = ruleBody.safeParse(req.body);
  if (!parsed.success) return res.status(400).json({ error: "Некорректные данные", problems: parsed.error.issues.map(i => i.message) });
  const checked = checkDirectorRuleText(parsed.data);
  if (!checked.ok) return res.json({ ok: false, problems: checked.problems });
  const rule = { id: "preview", number: 0, stepKey: checked.stepKey, mode: checked.mode, textRu: checked.textRu, textTg: checked.textTg };
  res.json({ ok: true, examples: (["ru", "tg"] as const).map(language => ({ language,
    was: defaultStepText(checked.stepKey, language), becomes: renderReplyWithRules([sampleStep(checked.stepKey, language)], language, [rule]) })) });
});

const createBody = ruleBody.extend({
  reason: z.string().min(3).max(500),
  sourceConversationId: z.string().uuid().nullable().optional(),
});

settingsBotRulesRouter.post("/", requireElevation, async (req, res, next) => {
  const parsed = createBody.safeParse(req.body);
  if (!parsed.success) return res.status(400).json({ error: "Некорректные данные", problems: parsed.error.issues.map(i => i.message) });
  try {
    const created = await createDirectorRule(parsed.data, await actorOf(req));
    logAudit(req, "CREATE", "BotDirectorRule", created.rule.id, { number: created.rule.number, stepKey: created.rule.stepKey,
      replaced: created.replaced?.number ?? null, source: "settings" });
    res.status(201).json({ rule: directorRuleView(created.rule, created.replaced?.number ?? null, await automationSwitchOn("botDirectorRulesEnabled")) });
  } catch (error) { sendError(res, error, next); }
});

const stateBody = z.object({ action: z.enum(["off", "on", "rollback"]) });

settingsBotRulesRouter.post("/:id/state", requireElevation, async (req, res, next) => {
  const id = z.string().uuid().safeParse(req.params.id);
  const body = stateBody.safeParse(req.body);
  if (!id.success || !body.success) return res.status(400).json({ error: "Некорректные данные" });
  try {
    const done = await switchDirectorRule(id.data, body.data.action, await actorOf(req));
    logAudit(req, "UPDATE", "BotDirectorRule", id.data, { number: done.rule.number, action: body.data.action, status: done.rule.status,
      restored: done.restored?.number ?? null, displaced: done.displaced?.number ?? null, source: "settings" });
    res.json({ rule: directorRuleView(done.rule, null, await automationSwitchOn("botDirectorRulesEnabled")), restored: done.restored?.number ?? null, displaced: done.displaced?.number ?? null });
  } catch (error) { sendError(res, error, next); }
});
