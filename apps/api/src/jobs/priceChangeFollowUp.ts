import { z } from "zod";
import { prisma } from "../db.js";
import { sendPushToAgents } from "../push.js";
import { CLIP_FRAME_MAX_ATTEMPTS, CLIP_FRAME_PRICE_JOB_TYPE, CLIP_FRAME_RETRY_DELAYS_MS } from "../lib/clipFramePrice.js";
import {
  frameCheckAndAutoRemake,
  frameCheckPending,
  PRICE_CHANGE_CHECK_DELAY_MS,
  PRICE_CHANGE_CHECK_JOB_TYPE,
  PRICE_CHANGE_CHECK_MAX_ATTEMPTS,
  PRICE_CHANGE_COVER_JOB_TYPE,
  priceSyncReport,
  queuePriceSyncCheck,
  refreshCoverAfterPriceChange,
  type PriceSyncIssue,
} from "../lib/priceChangeFollowUp.js";
import { propertyOwnerAgentId } from "../lib/propertyOwner.js";
import { chatLang, type ChatLang } from "../telegram/chatLanguage.js";
import type { JobHandler } from "./registry.js";

/**
 * Три задания двери «после смены цены» (lib/priceChangeFollowUp.ts): обложка, цена на картинке ролика, итог через
 * 15 минут. Каждое читает нынешнее состояние объекта, поэтому повтор безопасен. Сообщение человеку шлёт ТОЛЬКО итог —
 * одно на смену цены (ревью #678: было до четырёх разных сообщений одному агенту).
 */
const schema = z.object({ propertyId: z.string(), actorId: z.string().optional(), receivedClip: z.boolean().optional() });

/** Кому сказать: кто менял цену и ответственный за объект; у каждого — свой язык (как он пишет Шабнам). */
async function recipientsOf(propertyId: string, actorId?: string): Promise<{ shortId: number; people: { id: string; lang: ChatLang }[] } | null> {
  const p = await prisma.property.findUnique({ where: { id: propertyId }, select: { shortId: true, intakeAgentId: true, assignedAgentId: true, createdById: true } });
  if (!p) return null;
  const owner = propertyOwnerAgentId(p);
  const ids = [...new Set([actorId, owner].filter((x): x is string => !!x))];
  const active = ids.length ? await prisma.agent.findMany({ where: { id: { in: ids }, isActive: true }, select: { id: true, telegramChatId: true } }) : [];
  const people = await Promise.all(active.map(async (a) => ({ id: a.id, lang: a.telegramChatId ? await chatLang(a.telegramChatId).catch(() => "ru" as const) : "ru" as const })));
  return { shortId: p.shortId, people };
}

/** Текст итога на языке человека: каждая строка — что случилось и что сделать. Без «—» (правило владельца для текстов людям). */
export function priceSyncSummary(shortId: number, issues: readonly PriceSyncIssue[], lang: ChatLang): { title: string; body: string } {
  return {
    title: lang === "tg" ? `Объекти №${shortId}: баъди иваз кардани нарх` : `Объект №${shortId}: после смены цены`,
    body: issues.map((i) => (lang === "tg" ? i.tg : i.text)).join("\n"),
  };
}

export const priceChangeCoverJob: JobHandler<z.infer<typeof schema>> = {
  type: PRICE_CHANGE_COVER_JOB_TYPE,
  schema,
  backoff: () => 60_000,
  async run({ propertyId }) {
    if ((await refreshCoverAfterPriceChange(propertyId)) === "FAILED") throw new Error("Обложка с новой ценой не нарисовалась");
  },
  // Не вышло трижды — итог покажет «обложка со старой ценой» с кнопкой «Перерисовать обложку».
  async onGiveUp() {},
};

export const clipFramePriceJob: JobHandler<z.infer<typeof schema>> = {
  type: CLIP_FRAME_PRICE_JOB_TYPE,
  schema,
  // Ответа нет (потолок дня, модель, кадры) — повтор через полчаса, 2 и 6 часов (lib/clipFramePrice.ts).
  backoff: (attempt) => CLIP_FRAME_RETRY_DELAYS_MS[Math.min(attempt, CLIP_FRAME_RETRY_DELAYS_MS.length) - 1] ?? CLIP_FRAME_RETRY_DELAYS_MS[0],
  async run({ propertyId, actorId, receivedClip }, context) {
    const out = await frameCheckAndAutoRemake(propertyId);
    if (out.retry && (context?.attempt ?? 1) < CLIP_FRAME_MAX_ATTEMPTS) throw new Error("Картинку ролика пока не удалось проверить");
    // Сам этот шаг людям не пишет: итог через 15 минут скажет всё одним сообщением. Если же проверка шла не сразу
    // после смены цены (приём ролика от монтажёра, повтор через часы) — итог того раза уже ушёл, ставим новый.
    const late = receivedClip || (context?.attempt ?? 1) > 1;
    if (late && (out.picture === "OLD" || out.picture === "UNKNOWN")) await queuePriceSyncCheck(propertyId, actorId, 60_000);
  },
  async onGiveUp() {},
};

export const priceChangeCheckJob: JobHandler<z.infer<typeof schema>> = {
  type: PRICE_CHANGE_CHECK_JOB_TYPE,
  schema,
  backoff: () => PRICE_CHANGE_CHECK_DELAY_MS,
  async run({ propertyId, actorId }, context) {
    const report = await priceSyncReport(propertyId, { afterChange: true });
    const more = (context?.attempt ?? 1) < PRICE_CHANGE_CHECK_MAX_ATTEMPTS;
    if (more && report.voicePreparing) throw new Error("Новая озвучка ещё собирается");
    if (more && (await frameCheckPending(propertyId))) throw new Error("Картинку ролика ещё проверяют");
    if (!report.issues.length) return;
    const who = await recipientsOf(propertyId, actorId);
    if (!who?.people.length) return;
    for (const lang of ["ru", "tg"] as const) {
      const ids = who.people.filter((x) => x.lang === lang).map((x) => x.id);
      if (!ids.length) continue;
      await sendPushToAgents(ids, { kind: "task", ...priceSyncSummary(who.shortId, report.issues, lang),
        url: `/properties/${who.shortId}#rh-price-sync`, tag: `price-sync-${propertyId}` });
    }
  },
  async onGiveUp() {},
};
