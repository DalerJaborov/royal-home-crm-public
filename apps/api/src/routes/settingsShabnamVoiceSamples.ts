import { Router, type NextFunction, type Request, type Response } from "express";
import rateLimit from "express-rate-limit";
import { z } from "zod";
import { requireAuth, requirePermission } from "../auth/middleware.js";
import { logAudit } from "../lib/audit.js";
import { sendVoiceSamplesToOwnTelegram } from "../lib/shabnamVoiceSamples.js";

/**
 * «ПРИСЛАТЬ МНЕ ОБРАЗЦЫ» ГОЛОСА ШАБНАМ (владелец 06.12.2026).
 *   POST /api/v1/settings/shabnam-voice-samples — три коротких голосовых (русский, два таджикских) с фоном и
 *   приветствием в ЛИЧНЫЙ Telegram того, кто нажал. Получателя во входе нет: lib/shabnamVoiceSamples.ts берёт только
 *   привязанный чат самого сотрудника. Только директор и администратор с правом на Настройки.
 */
export const settingsShabnamVoiceSamplesRouter = Router();

const ROLES: ReadonlySet<string> = new Set(["DIRECTOR", "ADMIN"]);
function directorOnly(req: Request, res: Response, next: NextFunction) {
  if (!req.agent || !ROLES.has(req.agent.role)) {
    return res.status(403).json({ error: "Образцы голоса могут запросить только директор и администратор" });
  }
  next();
}

// Каждое нажатие тратит знаки ElevenLabs: три раза за десять минут на сотрудника (ключ — сотрудник, не адрес).
const limiter = rateLimit({
  windowMs: 10 * 60 * 1000,
  limit: 3,
  standardHeaders: true,
  legacyHeaders: false,
  keyGenerator: (req) => `agent:${req.agent!.id}`,
  message: { error: "Слишком часто: образцы можно просить не больше трёх раз за десять минут" },
});

// Вход пустой: ни получателя, ни текста клиент не передаёт. `.strict()` отвергает любые лишние поля (в том числе chatId).
const bodySchema = z.object({}).strict();

settingsShabnamVoiceSamplesRouter.post("/", requireAuth, requirePermission("settings.manage"), directorOnly, limiter, async (req, res, next) => {
  try {
    if (!bodySchema.safeParse(req.body ?? {}).success) return res.status(400).json({ error: "Запрос без параметров" });
    const outcome = await sendVoiceSamplesToOwnTelegram(req.agent!.id);
    logAudit(req, "SHABNAM_VOICE_SAMPLES", "Settings", "singleton", outcome.ok
      ? { delivered: outcome.sent.filter((s) => s.delivered).length, total: outcome.sent.length }
      : { code: outcome.code });
    if (outcome.ok) return res.json(outcome);
    if (outcome.retryAfterSec !== undefined) res.set("Retry-After", String(outcome.retryAfterSec));
    res.status(outcome.status).json({ error: outcome.error, code: outcome.code });
  } catch (error) {
    next(error);
  }
});
