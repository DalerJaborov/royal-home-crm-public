import { z } from "zod";
import { prisma } from "../db.js";
import { sendPushToAgents } from "../push.js";
import { CLIP_FRAME_PRICE_JOB_TYPE } from "../lib/clipFramePrice.js";
import {
  frameCheckAndAutoRemake,
  PRICE_CHANGE_CHECK_DELAY_MS,
  PRICE_CHANGE_CHECK_JOB_TYPE,
  PRICE_CHANGE_CHECK_MAX_ATTEMPTS,
  PRICE_CHANGE_COVER_JOB_TYPE,
  priceSyncReport,
  refreshCoverAfterPriceChange,
} from "../lib/priceChangeFollowUp.js";
import { propertyOwnerAgentId } from "../lib/propertyOwner.js";
import type { JobHandler } from "./registry.js";

/**
 * Три задания двери «после смены цены» (lib/priceChangeFollowUp.ts): обложка, цена на картинке ролика, итоговая
 * проверка через 15 минут. Каждое читает нынешнее состояние объекта, поэтому повтор безопасен.
 */
const schema = z.object({ propertyId: z.string(), actorId: z.string().optional() });

/** Кому сказать: кто менял цену и ответственный за объект. */
async function recipientsOf(propertyId: string, actorId?: string): Promise<{ shortId: number; ids: string[] } | null> {
  const p = await prisma.property.findUnique({ where: { id: propertyId }, select: { shortId: true, intakeAgentId: true, assignedAgentId: true, createdById: true } });
  if (!p) return null;
  const owner = propertyOwnerAgentId(p);
  const ids = [...new Set([actorId, owner].filter((x): x is string => !!x))];
  const active = ids.length ? await prisma.agent.findMany({ where: { id: { in: ids }, isActive: true }, select: { id: true } }) : [];
  return { shortId: p.shortId, ids: active.map((a) => a.id) };
}

export const priceChangeCoverJob: JobHandler<z.infer<typeof schema>> = {
  type: PRICE_CHANGE_COVER_JOB_TYPE,
  schema,
  backoff: () => 60_000,
  async run({ propertyId }) {
    if ((await refreshCoverAfterPriceChange(propertyId)) === "FAILED") throw new Error("Обложка с новой ценой не нарисовалась");
  },
  // Не вышло трижды — итоговая проверка покажет «обложка со старой ценой» с кнопкой «Перерисовать обложку».
  async onGiveUp() {},
};

export const clipFramePriceJob: JobHandler<z.infer<typeof schema>> = {
  type: CLIP_FRAME_PRICE_JOB_TYPE,
  schema,
  backoff: () => 60_000,
  async run({ propertyId, actorId }) {
    const out = await frameCheckAndAutoRemake(propertyId, actorId);
    if (out.remake !== "SENT") return;
    // Ролик сам ушёл монтажёру: ответственному — понятным языком, что случилось и что дальше (тадж. и рус.).
    const who = await recipientsOf(propertyId, actorId);
    if (!who?.ids.length) return;
    await sendPushToAgents(who.ids, {
      kind: "task",
      title: `Объект №${who.shortId}: ролик ушёл на перемонтаж`,
      body:
        "Нарх дар худи видео навишта шудааст, CRM онро худаш иваз карда наметавонад. Видеоро ба монтажёр фиристодем, " +
        "ӯ нархро дар расм дуруст мекунад. Вақте ролики нав омад, шумо онро мебинед ва тасдиқ мекунед, баъд он худаш нашр мешавад.\n\n" +
        "Цена была нарисована на самом ролике, CRM не может её заменить. Ролик ушёл монтажёру, он поправит цену на картинке. " +
        "Новый ролик придёт вам на проверку, после одобрения он выйдет сам.",
      url: `/properties/${who.shortId}#rh-price-sync`,
      tag: `price-in-picture-${propertyId}`,
    }).catch((err) => console.error("[price-change] пуш о перемонтаже:", err));
  },
  async onGiveUp() {},
};

export const priceChangeCheckJob: JobHandler<z.infer<typeof schema>> = {
  type: PRICE_CHANGE_CHECK_JOB_TYPE,
  schema,
  backoff: () => PRICE_CHANGE_CHECK_DELAY_MS,
  async run({ propertyId, actorId }, context) {
    const report = await priceSyncReport(propertyId, { afterChange: true });
    if (report.voicePreparing && (context?.attempt ?? 1) < PRICE_CHANGE_CHECK_MAX_ATTEMPTS) throw new Error("Новая озвучка ещё собирается");
    // Подпись в TikTok / Instagram / Threads уже сказана отдельным уведомлением (lib/publishedListingSync.ts):
    // сама по себе второй пуш не даёт, но в списке строк остаётся.
    if (!report.issues.some((i) => i.code !== "CAPTION_MANUAL")) return;
    const who = await recipientsOf(propertyId, actorId);
    if (!who?.ids.length) return;
    await sendPushToAgents(who.ids, {
      kind: "task",
      title: `Объект №${who.shortId}: после смены цены не всё обновилось`,
      body: report.issues.map((i) => i.text).join("\n"),
      url: `/properties/${who.shortId}#rh-price-sync`,
      tag: `price-sync-${propertyId}`,
    });
  },
  async onGiveUp() {},
};
