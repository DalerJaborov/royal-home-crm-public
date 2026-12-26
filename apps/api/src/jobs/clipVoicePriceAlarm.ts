import { z } from "zod";
import { NARRATION_CLOSED_STATUSES } from "../lib/narrationOptOut.js";
import { prisma } from "../db.js";
import { clipVoicePriceProblem } from "../lib/clipVoicePrice.js";
import { narrationAwaitsHuman } from "../lib/narrationAutoFlow.js";
import { narrationRenewal } from "../lib/narrationPlan.js";
import { CLIP_VOICE_PRICE_ALARM_JOB_TYPE, CLIP_VOICE_PRICE_ALARM_MAX_ATTEMPTS, CLIP_VOICE_PRICE_ALARM_STEP_MS, notifyWrongVoicePrice } from "../lib/videoHandoff.js";
import type { JobHandler } from "./registry.js";

/**
 * «РОЛИК НЕ ВЫШЕЛ, ЗАКАЖИТЕ ОЗВУЧКУ» — ТОЛЬКО ЕСЛИ CRM НЕ СПРАВИЛАСЬ САМА (26.12.2026). Публикация попала в минуты между
 * сменой цены и новым голосом: ролик задержан (lib/videoHandoff.ts::blockWrongVoicePriceBeforePublish), а людей не
 * дёргаем — CRM голос уже собирает. Задание смотрит через десять минут: голос лёг — тихо; ждёт одобрения — человека
 * уже попросили карточкой; ещё собирается — ждём (ошибка = повтор, как у истории «цена снижена»); не вышло — пуш.
 * Идемпотентность: читает нынешнее состояние, пуш с одним тегом на объект.
 */
const schema = z.object({ propertyId: z.string() });

export const clipVoicePriceAlarmJob: JobHandler<z.infer<typeof schema>> = {
  type: CLIP_VOICE_PRICE_ALARM_JOB_TYPE,
  schema,
  backoff: () => CLIP_VOICE_PRICE_ALARM_STEP_MS,
  async run({ propertyId }, context) {
    const p = await prisma.property.findUnique({ where: { id: propertyId }, include: { narrationVersions: { orderBy: { revision: "desc" }, take: 1 } } });
    if (!p || p.deletedAt || (NARRATION_CLOSED_STATUSES as readonly string[]).includes(p.status)) return;
    const problem = await clipVoicePriceProblem(propertyId);
    if (!problem) return;
    const renewal = await narrationRenewal(propertyId);
    const latest = p.narrationVersions[0];
    if (renewal === "READY" && latest && await narrationAwaitsHuman(propertyId, p, latest)) return;
    if ((renewal === "PREPARING" || renewal === "READY") && (context?.attempt ?? 1) < CLIP_VOICE_PRICE_ALARM_MAX_ATTEMPTS) throw new Error("Новая озвучка ещё собирается");
    await notifyWrongVoicePrice(propertyId, p.shortId, problem, renewal);
  },
  async onGiveUp() { /* Последняя попытка сама решает «пуш или тихо»; сюда попадает только сбой базы, он уже в журнале очереди. */ },
};
