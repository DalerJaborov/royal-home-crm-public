import { formatClientCode, formatPropertyCode, parsePropertyShortCode } from "@royal-home/shared";
import { findActiveAgentByName } from "../../../lib/agentNameLookup.js";
import { z } from "zod";
import { prisma } from "../../../db.js";
import { automationSwitchOn } from "../../../lib/automationSwitches.js";
import { adSpendLastDays, buildAdSpendReport } from "../../../lib/ads/adSpendReport.js";
import { dushanbeDateString, dushanbeDateTimeString } from "../../../lib/dushanbeTime.js";
import { dushanbeDayStartDaysAgo } from "../../../lib/propertyStats.js";
import { matchConfidence, platformName, type MatchReason } from "../../../lib/market/ownMatch.js";
import { findOverpricedPropertiesCached } from "../../../lib/market/overpriced.js";
import { staleDataNote } from "../../../lib/market/sourceFreshness.js";
import { WEAK_CALL_SCORE } from "../../../lib/shabnamRoles/callCoach.js";
import { compareMarket, type OwnerMethod } from "../../../lib/shabnamRoles/marketCompare.js";
import { sendMarketCards } from "../../../lib/shabnamRoles/marketCards.js";
import { sendWhyNotSelling, whyAdvice } from "../../../lib/shabnamRoles/whyNotSelling.js";
import { maskPhonesForViewer, phoneMaskContextOf, propertyTextFor } from "../../../lib/phoneTextMask.js";
import type { AssistantActor } from "../actor.js";
import type { AssistantReadToolPlugin } from "./types.js";

/**
 * «КЛЮЧИ ОТ ВСЕХ ШКАФОВ» (28.11.2026, docs/shabnam/ROLES-2026-11-28.md §1.1). Данные, которые CRM уже копит и
 * показывает на экранах, а Шабнам не видела: оценки звонков ИИ, реклама и её расходы, просмотры объектов на
 * сайте, итоги звонков после показа, баллы и за что, наши объекты на Somon/Paydo, цена против рынка.
 *
 * Права — спрашивающего, как на экранах: агент — своё; кто видит всех (clients.viewAll / calls.transcripts /
 * team.viewFull / marketing.access) — всё. Номера телефонов клиентов не отдаются никогда (в группу — тем более).
 * Цифры считает база; модель только пересказывает. Рубильник «Шабнам видит всю CRM» (shabnamBrainAccessEnabled).
 */

const has = (actor: AssistantActor, p: string) => actor.permissions?.has(p as never) ?? false;
/** Текст про клиента (цитата, сводка звонка): номер по праву clients.viewPhone, в группе — ноль. */
const clientText = <T extends string | null | undefined>(actor: AssistantActor, text: T): T =>
  maskPhonesForViewer(text, { context: phoneMaskContextOf(actor.surface), viewerCanSee: actor.canViewPhone });
const isLeader = (actor: AssistantActor) => actor.role === "DIRECTOR" || actor.role === "ADMIN";
const OFF = { error: "Директор выключил это в Настройках (Шабнам видит всю CRM)." };

const periodArgs = z.object({
  days: z.coerce.number().int().min(1).max(90).optional(),
  agent: z.string().trim().max(80).optional(),
  propertyId: z.string().trim().max(60).optional(),
  day: z.enum(["today", "yesterday"]).optional().catch(undefined),
});

const DAY_PARAM = { type: "string", enum: ["today", "yesterday"], description: "один день: сегодня или вчера; тогда days не нужен" } as const;
const daysParam = (byDefault: number) => ({ type: "number", description: `последние N дней вместе с сегодняшним, 1 — только сегодня, по умолчанию ${byDefault}` });

/** Календарные дни Душанбе: «за сегодня» — с полуночи, а не последние 24 часа (жалоба владельца 25.12.2026). */
function periodOf(args: { days?: number; day?: "today" | "yesterday" }, byDefault: number, now = new Date()) {
  if (args.day === "yesterday") {
    return { days: 1, day: args.day, at: { gte: dushanbeDayStartDaysAgo(1, now), lt: dushanbeDayStartDaysAgo(0, now) } };
  }
  const days = args.day === "today" ? 1 : args.days ?? byDefault;
  return { days, ...(args.day ? { day: args.day } : {}), at: { gte: dushanbeDayStartDaysAgo(days - 1, now) } };
}

type AgentScope = { agentId?: string; label: string };

/**
 * Чей срез: свой или выбранного по имени (если право позволяет видеть чужих). Имя — через дверь lib/agentNameLookup.ts
 * (охота 22.12.2026: «Маруф» не находил «Маъруфа», а при двух однофамильцах молча брался любой). Совпало несколько —
 * ошибка с вариантами, человек уточняет; нет такого — ошибка «не нашла».
 */
async function scopeAgent(actor: AssistantActor, canAll: boolean, name?: string): Promise<AgentScope | { error: string; options?: string[] }> {
  if (!canAll) return { agentId: actor.id, label: "ваши" };
  if (!name) return { label: "вся команда" };
  const match = await findActiveAgentByName(name);
  if (match.kind === "one") return { agentId: match.agent.id, label: match.agent.fullName };
  if (match.kind === "many") return { error: "Нашла несколько сотрудников, уточните, о ком речь", options: match.candidates.map((c) => c.fullName) };
  return { error: `Не нашла сотрудника «${name}».` };
}

async function propertyIdOf(ref: string): Promise<{ id: string; shortId: number; assignedAgentId: string | null } | null> {
  const short = parsePropertyShortCode(ref); // номер клиента (ПК/ПР) — не объект (22.12.2026)
  return prisma.property.findFirst({
    where: short != null ? { shortId: short } : { id: ref },
    select: { id: true, shortId: true, assignedAgentId: true },
  });
}

// ─────────────────────── Оценки звонков (тренер) ───────────────────────

export const getCallCoachingTool: AssistantReadToolPlugin = {
  name: "get_call_coaching",
  level: "A",
  description:
    "Оценки звонков ИИ: средний балл (0–100: насколько разговор продвинул сделку), что получается и что нет (приветствие, выяснил потребность, рассказал о " +
    "ценности, отработал возражение, договорился о следующем шаге), частые возражения клиентов и советы по последним " +
    "слабым звонкам. Зови на «как я звоню», «разбери мои звонки», «кто как звонит», «на чём теряем клиентов». Агент " +
    "видит только свои звонки, директор и РОП всех (можно назвать агента). Номеров клиентов нет.",
  parameters: {
    type: "object",
    properties: {
      days: daysParam(7),
      day: DAY_PARAM,
      agent: { type: "string", description: "имя агента (только для руководства)" },
    },
  },
  statusPhrase: "Смотрю оценки звонков…",
  async run(raw, { actor }) {
    if (!(await automationSwitchOn("shabnamBrainAccessEnabled"))) return OFF;
    const args = periodArgs.parse(raw ?? {});
    const canAll = has(actor, "calls.transcripts") || isLeader(actor);
    if (!canAll && !has(actor, "calls.ownTranscripts")) return { error: "Разбор звонков вам не открыт." };
    const scope = await scopeAgent(actor, canAll, args.agent);
    if ("error" in scope) return scope;
    const { at, ...period } = periodOf(args, 7);
    const rows = await prisma.callAnalysis.findMany({
      where: { createdAt: at, ...(scope.agentId ? { agentId: scope.agentId } : {}) },
      select: {
        score: true, greeted: true, foundNeed: true, presentedValue: true, handledObjection: true, agreedNextStep: true,
        objections: true, coaching: true, summary: true, createdAt: true, agentId: true,
        agent: { select: { fullName: true } },
        interaction: { select: { client: { select: { shortId: true, kind: true } } } },
      },
      orderBy: { createdAt: "desc" },
      take: 1000,
    });
    if (rows.length === 0) return { scope: scope.label, ...period, n: 0, note: "Оценённых звонков за этот срок нет." };
    const share = (k: "greeted" | "foundNeed" | "presentedValue" | "handledObjection" | "agreedNextStep") =>
      Math.round((rows.filter((r) => r[k]).length / rows.length) * 100);
    const objections = new Map<string, number>();
    for (const r of rows) for (const o of r.objections) objections.set(o.toLowerCase(), (objections.get(o.toLowerCase()) ?? 0) + 1);
    const byAgent = new Map<string, { name: string; n: number; sum: number }>();
    for (const r of rows) {
      const a = byAgent.get(r.agentId) ?? { name: r.agent.fullName, n: 0, sum: 0 };
      a.n++;
      a.sum += r.score;
      byAgent.set(r.agentId, a);
    }
    return {
      scope: scope.label,
      ...period,
      n: rows.length,
      avgScore: Math.round(rows.reduce((s, r) => s + r.score, 0) / rows.length),
      sharePercent: {
        greeted: share("greeted"), foundNeed: share("foundNeed"), presentedValue: share("presentedValue"),
        handledObjection: share("handledObjection"), agreedNextStep: share("agreedNextStep"),
      },
      topObjections: [...objections.entries()].sort((a, b) => b[1] - a[1]).slice(0, 5).map(([text, count]) => ({ text, count })),
      byAgent: scope.agentId ? undefined : [...byAgent.values()].map((a) => ({ name: a.name, n: a.n, avg: Math.round(a.sum / a.n) })).sort((a, b) => b.avg - a.avg),
      weakCalls: rows.filter((r) => r.score < WEAK_CALL_SCORE && r.coaching).slice(0, 5).map((r) => ({
        at: dushanbeDateTimeString(r.createdAt),
        agent: r.agent.fullName,
        client: r.interaction?.client ? formatClientCode(r.interaction.client.shortId, r.interaction.client.kind) : null,
        score: r.score,
        coaching: r.coaching,
        summary: clientText(actor, r.summary.slice(0, 300)),
      })),
    };
  },
};

// ─────────────────────── Реклама ───────────────────────

export const getAdPerformanceTool: AssistantReadToolPlugin = {
  name: "get_ad_performance",
  level: "A",
  description:
    "Реклама в Meta за период: сколько потрачено (в сомони), показы, клики, переписки и цена переписки по объектам. " +
    "Видно, какая реклама тратит без заявок. Зови на «сколько потратили на рекламу», «какая реклама работает», " +
    "«реклама ОБ-88». Только руководству и маркетингу.",
  parameters: {
    type: "object",
    properties: {
      day: { type: "string", enum: ["today", "yesterday"], description: "один день: «сегодня» — today, «вчера» — yesterday" },
      days: { type: "number", description: "последние N дней вместе с сегодняшним, по умолчанию 7" },
    },
  },
  statusPhrase: "Смотрю рекламу…",
  allowed: (actor) => has(actor, "marketing.access") || isLeader(actor) || actor.role === "HEAD_OF_SALES",
  async run(raw, { actor }) {
    if (!(await automationSwitchOn("shabnamBrainAccessEnabled"))) return OFF;
    if (!(has(actor, "marketing.access") || isLeader(actor) || actor.role === "HEAD_OF_SALES")) return { error: "Реклама вам не открыта." };
    const args = periodArgs.extend({ day: z.enum(["today", "yesterday"]).optional().catch(undefined) }).parse(raw ?? {});
    const now = new Date();
    const range = args.day
      ? adSpendLastDays(1, args.day === "yesterday" ? new Date(now.getTime() - 86_400_000) : now)
      : adSpendLastDays(args.days ?? 7, now);
    const report = await buildAdSpendReport(range);
    return {
      from: report.from,
      to: report.to,
      totals: report.totals,
      rows: report.rows.slice(0, 15).map((r) => ({
        property: r.property ? `${formatPropertyCode(r.property.shortId)} ${propertyTextFor(r.property.title, actor)}` : "без объекта",
        spendTjs: Math.round(r.spendTjs),
        impressions: r.impressions,
        clicks: r.clicks,
        conversations: r.conversations,
        costPerConversationTjs: r.conversations > 0 ? Math.round(r.spendTjs / r.conversations) : null,
      })),
      note:
        "Суммы — за дни с from по to включительно, называй именно этот срок. За сегодня цифра ещё растёт. " +
        "Переписки — это начатые диалоги из рекламы, а не заявки с номером.",
    };
  },
};

// ─────────────────────── Интерес к объекту на сайте ───────────────────────

export const getPropertyInterestTool: AssistantReadToolPlugin = {
  name: "get_property_interest",
  level: "A",
  description:
    "Интерес к объекту на сайте royalhome.tj по дням: просмотры, посетители, нажатия на телефон, WhatsApp, Telegram, " +
    "«поделиться», «в избранное». Без объекта — самые просматриваемые объекты (агенту — его). Зови на «сколько " +
    "смотрели ОБ-140», «какие объекты смотрят».",
  parameters: { type: "object", properties: { propertyId: { type: "string", description: "номер объекта (ОБ-140, 140) или id" }, days: daysParam(14), day: DAY_PARAM } },
  statusPhrase: "Смотрю просмотры на сайте…",
  async run(raw, { actor }) {
    if (!(await automationSwitchOn("shabnamBrainAccessEnabled"))) return OFF;
    const args = periodArgs.parse(raw ?? {});
    const { at, ...period } = periodOf(args, 14);
    const canAll = actor.canViewAllClients || isLeader(actor) || has(actor, "marketing.access");
    if (args.propertyId) {
      const p = await propertyIdOf(args.propertyId);
      if (!p) return { error: "Объект не найден" };
      if (!canAll && p.assignedAgentId !== actor.id) return { error: "Это не ваш объект: просмотры видит его агент и руководство." };
      const rows = await prisma.sitePropertyDay.findMany({ where: { propertyId: p.id, day: at }, orderBy: { day: "asc" }, take: 120 });
      const sum = (k: "views" | "visitors" | "phoneClicks" | "whatsappClicks" | "telegramClicks" | "favoriteClicks") => rows.reduce((s, r) => s + r[k], 0);
      return {
        property: formatPropertyCode(p.shortId), ...period,
        totals: { views: sum("views"), visitors: sum("visitors"), phoneClicks: sum("phoneClicks"), whatsappClicks: sum("whatsappClicks"), telegramClicks: sum("telegramClicks"), favoriteClicks: sum("favoriteClicks") },
        byDay: rows.map((r) => ({ day: dushanbeDateString(r.day), views: r.views, phone: r.phoneClicks + r.whatsappClicks + r.telegramClicks })),
      };
    }
    const grouped = await prisma.sitePropertyDay.groupBy({
      by: ["propertyId"],
      where: { day: at, ...(canAll ? {} : { property: { assignedAgentId: actor.id } }) },
      _sum: { views: true, phoneClicks: true, whatsappClicks: true, telegramClicks: true },
      orderBy: { _sum: { views: "desc" } },
      take: 10,
    });
    const props = await prisma.property.findMany({ where: { id: { in: grouped.map((g) => g.propertyId) } }, select: { id: true, shortId: true, title: true } });
    const byId = new Map(props.map((p) => [p.id, p]));
    return {
      ...period,
      top: grouped.map((g) => ({
        property: byId.get(g.propertyId) ? `${formatPropertyCode(byId.get(g.propertyId)!.shortId)} ${propertyTextFor(byId.get(g.propertyId)!.title, actor)}` : g.propertyId,
        views: g._sum.views ?? 0,
        contactClicks: (g._sum.phoneClicks ?? 0) + (g._sum.whatsappClicks ?? 0) + (g._sum.telegramClicks ?? 0),
      })),
    };
  },
};

// ─────────────────────── Итоги звонков после показа ───────────────────────

export const getPostShowingResultsTool: AssistantReadToolPlugin = {
  name: "get_post_showing_results",
  level: "A",
  description:
    "Что сказал клиент роботу после показа: понравилось или нет, цитата, что смутило (красные флаги), кратко. Зови на " +
    "«что сказал клиент после показа», «почему отказались от ОБ-120». Агент видит свои показы, руководство все.",
  parameters: { type: "object", properties: { propertyId: { type: "string" }, days: daysParam(30), day: DAY_PARAM, agent: { type: "string" } } },
  statusPhrase: "Смотрю итоги показов…",
  async run(raw, { actor }) {
    if (!(await automationSwitchOn("shabnamBrainAccessEnabled"))) return OFF;
    const args = periodArgs.parse(raw ?? {});
    const canAll = actor.canViewAllClients || isLeader(actor);
    const scope = await scopeAgent(actor, canAll, args.agent);
    if ("error" in scope) return scope;
    const p = args.propertyId ? await propertyIdOf(args.propertyId) : null;
    if (args.propertyId && !p) return { error: "Объект не найден" };
    const { at, ...period } = periodOf(args, 30);
    const where = {
      talkedAt: { not: null, ...at },
      previewOnly: false,
      ...(scope.agentId ? { agentId: scope.agentId } : {}),
      ...(p ? { propertyId: p.id } : {}),
    };
    // Всего — счётом базы: в списке только последние 15.
    const n = await prisma.postShowingCall.count({ where });
    const rows = await prisma.postShowingCall.findMany({
      where,
      select: {
        talkedAt: true, outcome: true, quote: true, redFlags: true, summary: true,
        client: { select: { shortId: true, kind: true } },
        property: { select: { shortId: true, title: true } },
        agent: { select: { fullName: true } },
      },
      orderBy: { talkedAt: "desc" },
      take: 15,
    });
    return {
      scope: scope.label,
      ...period,
      n,
      calls: rows.map((r) => ({
        at: r.talkedAt ? dushanbeDateTimeString(r.talkedAt) : null,
        agent: r.agent.fullName,
        client: formatClientCode(r.client.shortId, r.client.kind),
        property: r.property ? `${formatPropertyCode(r.property.shortId)} ${propertyTextFor(r.property.title, actor)}` : null,
        outcome: r.outcome, quote: clientText(actor, r.quote), redFlags: r.redFlags, summary: clientText(actor, r.summary),
      })),
    };
  },
};

// ─────────────────────── Баллы и за что ───────────────────────

export const getScoreEventsTool: AssistantReadToolPlugin = {
  name: "get_score_events",
  level: "A",
  description:
    "Royal Score: за что начислены или сняты баллы (журнал), итог за период. Зови на «за что мне сняли баллы», «почему " +
    "у меня мало баллов», «кто набрал больше всех». Свои — каждому, чужие — руководству.",
  parameters: { type: "object", properties: { days: daysParam(7), day: DAY_PARAM, agent: { type: "string" } } },
  statusPhrase: "Смотрю баллы…",
  async run(raw, { actor }) {
    if (!(await automationSwitchOn("shabnamBrainAccessEnabled"))) return OFF;
    const args = periodArgs.parse(raw ?? {});
    const canAll = has(actor, "team.viewFull") || isLeader(actor);
    const scope = await scopeAgent(actor, canAll, args.agent);
    if ("error" in scope) return scope;
    const { at, ...period } = periodOf(args, 7);
    if (!scope.agentId) {
      const grouped = await prisma.royalScoreEvent.groupBy({ by: ["agentId"], where: { at }, _sum: { delta: true }, orderBy: { _sum: { delta: "desc" } }, take: 30 });
      const names = new Map((await prisma.agent.findMany({ where: { id: { in: grouped.map((g) => g.agentId) } }, select: { id: true, fullName: true } })).map((a) => [a.id, a.fullName]));
      return { scope: scope.label, ...period, ranking: grouped.map((g) => ({ name: names.get(g.agentId) ?? "?", delta: Math.round((g._sum.delta ?? 0) * 10) / 10 })) };
    }
    const where = { agentId: scope.agentId, at };
    // Итог — суммой базы: в списке только последние 40 событий.
    const sum = await prisma.royalScoreEvent.aggregate({ where, _sum: { delta: true } });
    const events = await prisma.royalScoreEvent.findMany({ where, orderBy: { at: "desc" }, take: 40 });
    return {
      scope: scope.label,
      ...period,
      total: Math.round((sum._sum.delta ?? 0) * 10) / 10,
      events: events.map((e) => ({ at: dushanbeDateTimeString(e.at), delta: e.delta, reason: e.reason })),
    };
  },
};

// ─────────────────────── Наш объект на площадках и цена против рынка ───────────────────────

export const getMarketWatchTool: AssistantReadToolPlugin = {
  name: "get_market_watch",
  level: "A",
  description:
    "Наши объекты на рынке: (1) где наш объект висит в чужом объявлении на Somon/Paydo (ссылка, цена там, насколько " +
    "уверены: «точно» — совпали телефон собственника или фото, «возможно» — только точка на карте) и (2) какие наши " +
    "квартиры дороже рынка своего сегмента (район, комнаты, ремонт; n объявлений). Агенту — его объекты, руководству " +
    "все. Зови на «наш объект на Somon», «какие объекты дороже рынка», «ОБ-55 висит у конкурентов?».",
  parameters: { type: "object", properties: { propertyId: { type: "string" } } },
  statusPhrase: "Смотрю наши объекты на площадках…",
  async run(raw, { actor }) {
    if (!(await automationSwitchOn("shabnamBrainAccessEnabled"))) return OFF;
    const args = periodArgs.parse(raw ?? {});
    const canAll = actor.canViewAllClients || isLeader(actor) || has(actor, "marketing.access");
    const p = args.propertyId ? await propertyIdOf(args.propertyId) : null;
    if (args.propertyId && !p) return { error: "Объект не найден" };
    if (p && !canAll && p.assignedAgentId !== actor.id) return { error: "Это не ваш объект." };
    const matches = await prisma.propertyMarketMatch.findMany({
      where: {
        status: { in: ["CANDIDATE", "CONFIRMED"] },
        listing: { isActive: true },
        property: { deletedAt: null, ...(p ? { id: p.id } : canAll ? {} : { assignedAgentId: actor.id }) },
      },
      select: {
        reasons: true, foundAt: true,
        property: { select: { shortId: true, title: true } },
        listing: { select: { source: true, sourceUrl: true, priceTjs: true } },
      },
      orderBy: { foundAt: "desc" },
      take: 20,
    });
    const overpriced = await findOverpricedPropertiesCached();
    let ownOverpriced = p ? overpriced.items.filter((i) => i.propertyId === p.id) : overpriced.items;
    if (!canAll && !p) {
      const ids = new Set((await prisma.property.findMany({ where: { assignedAgentId: actor.id, deletedAt: null }, select: { id: true }, take: 500 })).map((x) => x.id));
      ownOverpriced = overpriced.items.filter((i) => ids.has(i.propertyId));
    }
    return {
      onPlatforms: matches.map((m) => ({
        property: `${formatPropertyCode(m.property.shortId)} ${propertyTextFor(m.property.title, actor)}`,
        site: platformName(m.listing.source),
        url: m.listing.sourceUrl,
        priceTjs: m.listing.priceTjs != null ? Math.round(Number(m.listing.priceTjs)) : null,
        confidence: matchConfidence(Array.isArray(m.reasons) ? (m.reasons as unknown as MatchReason[]) : []) === "sure" ? "точно" : "возможно",
        foundAt: dushanbeDateString(m.foundAt),
      })),
      aboveMarket: ownOverpriced.slice(0, 10).map((i) => ({
        property: `${formatPropertyCode(i.shortId)} ${propertyTextFor(i.title, actor)}`,
        askingTjs: i.askingPriceTjs, marketTjs: i.estimatedPriceTjs, diffPercent: i.diffPercent, segment: i.basis, n: i.sampleSize,
      })),
      ...(await staleDataNote()),
      note: "Цены объявлений, не сделок. Сегмент меньше 8 объявлений не сравниваем.",
    };
  },
};

// ─────────────────────── Просмотры роликов (ежедневный снимок) ───────────────────────

export const getVideoStatsTool: AssistantReadToolPlugin = {
  name: "get_video_stats",
  level: "A",
  description:
    "Просмотры, лайки и комментарии наших роликов на площадках (Instagram, Facebook, YouTube, TikTok) по ежедневным " +
    "снимкам: сколько набрал за день и за неделю, какие ролики лучшие. Зови на «сколько просмотров у ролика ОБ-140», " +
    "«какие ролики смотрят».",
  parameters: { type: "object", properties: { propertyId: { type: "string" }, days: { type: "number" } } },
  statusPhrase: "Смотрю просмотры роликов…",
  async run(raw, { actor }) {
    if (!(await automationSwitchOn("shabnamBrainAccessEnabled"))) return OFF;
    const args = periodArgs.parse(raw ?? {});
    const p = args.propertyId ? await propertyIdOf(args.propertyId) : null;
    const days = args.days ?? 7;
    // Прирост считается от снимка накануне, поэтому здесь на день больше, чем в периоде.
    const fromDay = dushanbeDateString(new Date(Date.now() - days * 86_400_000));
    const rows = await prisma.videoStatsDaily.findMany({
      where: { day: { gte: fromDay }, ...(p ? { propertyId: p.id } : {}) },
      orderBy: [{ postKey: "asc" }, { channel: "asc" }, { day: "asc" }],
      take: 5000,
    });
    if (rows.length === 0) return { n: 0, note: "Снимков просмотров за этот срок нет: CRM начала сохранять их 28.11.2026, раз в сутки." };
    const series = new Map<string, typeof rows>();
    for (const r of rows) series.set(`${r.postKey}|${r.channel}`, [...(series.get(`${r.postKey}|${r.channel}`) ?? []), r]);
    const out = [...series.values()].map((s) => {
      const first = s[0]!;
      const last = s[s.length - 1]!;
      return {
        title: propertyTextFor(last.title, actor), channel: last.channel, property: last.shortId != null ? formatPropertyCode(last.shortId) : null,
        views: last.views, gainedViews: last.views != null && first.views != null ? last.views - first.views : null,
        likes: last.likes, comments: last.comments, lastDay: last.day,
      };
    });
    out.sort((a, b) => (b.gainedViews ?? b.views ?? 0) - (a.gainedViews ?? a.views ?? 0));
    return { days, n: out.length, videos: out.slice(0, 15) };
  },
};


// ─────────────────────── Аналитик рынка ───────────────────────

const compareArgs = z.object({
  district: z.string().trim().max(60).optional(),
  rooms: z.coerce.number().int().min(1).max(10).optional(),
  building: z.enum(["new", "secondary"]).optional(),
  repair: z.string().trim().max(30).optional(),
  sendCards: z.boolean().optional(),
});

export const compareMarketTool: AssistantReadToolPlugin = {
  name: "compare_market",
  level: "A",
  sideEffect: "own",
  description:
    "Аналитик рынка квартир Душанбе по объявлениям Somon и Paydo: медиана цены и цены за м² (с n и датами) по району, " +
    "комнатам, новостройке/вторичке (building: new/secondary) и ремонту; отдельно собственники и риэлторы ТРЕМЯ " +
    "способами (flag — отметка площадки, crm — правило CRM, strict — одно объявление у продавца). В ответе назови способ " +
    "и n, скажи, что это цены объявлений, и оговорку про двух продавцов на двух площадках. Зови на «сколько стоит м² в " +
    "Сино», «собственники дешевле риэлторов?», на присланную статью или картинку с ценами (сравни их цифры с нашими). " +
    "sendCards=true — ещё и прислать спросившему в личку карточки на русском и таджикском.",
  parameters: {
    type: "object",
    properties: {
      district: { type: "string" }, rooms: { type: "number" }, building: { type: "string", enum: ["new", "secondary"] },
      repair: { type: "string" }, sendCards: { type: "boolean" },
    },
  },
  statusPhrase: "Считаю рынок…",
  async run(raw, { actor }) {
    if (!(await automationSwitchOn("shabnamBrainAccessEnabled"))) return OFF;
    const parsed = compareArgs.safeParse(raw ?? {});
    if (!parsed.success) return { error: "Не поняла, какой сегмент рынка посчитать." };
    const { sendCards, ...q } = parsed.data;
    const res = await compareMarket(q);
    let cards: string | undefined;
    if (sendCards && res.all.medianPerSqmTjs != null) {
      cards = (await sendMarketCards(actor.id, res).catch(() => false)) ? "Карточки отправлены в личку." : "Карточки отправить не вышло (нет Telegram или выключено).";
    }
    return { ...res, ...(await staleDataNote()), cards, methodsHint: ((["flag", "crm", "strict"] as OwnerMethod[]).join(", ")) };
  },
};

export const whyNotSellingTool: AssistantReadToolPlugin = {
  name: "why_not_selling",
  level: "A",
  sideEffect: "own",
  description:
    "«Почему не продаётся» для собственника: Шабнам присылает агенту в личку две карточки по объекту (цена против рынка " +
    "сегмента с графиком; сколько дней в продаже, просмотры на сайте, показы, что смущало после показов) и совет. Агент " +
    "пересылает собственнику сам. Зови на «сделай для собственника почему не продаётся ОБ-55», «объясни хозяину цену». " +
    "Только агент объекта и руководство.",
  parameters: { type: "object", properties: { propertyId: { type: "string" } }, required: ["propertyId"] },
  statusPhrase: "Собираю карточки для собственника…",
  async run(raw, { actor }) {
    if (!(await automationSwitchOn("shabnamBrainAccessEnabled"))) return OFF;
    const ref = periodArgs.parse(raw ?? {}).propertyId;
    const p = ref ? await propertyIdOf(ref) : null;
    if (!p) return { error: "Объект не найден" };
    const canAll = actor.canEditForeignProperties || isLeader(actor) || actor.role === "HEAD_OF_SALES";
    if (!canAll && p.assignedAgentId !== actor.id) return { error: "Это не ваш объект." };
    const me = await prisma.agent.findUnique({ where: { id: actor.id }, select: { telegramChatId: true } });
    if (!me?.telegramChatId) return { error: "Привяжите Telegram в профиле: карточки я присылаю туда." };
    const f = await sendWhyNotSelling(me.telegramChatId, p.id);
    return f ? { sent: true, facts: f, advice: whyAdvice(f) } : { error: "Объект не найден" };
  },
};

export const shabnamBrainTools: AssistantReadToolPlugin[] = [
  getCallCoachingTool, getAdPerformanceTool, getPropertyInterestTool, getPostShowingResultsTool, getScoreEventsTool,
  getMarketWatchTool, getVideoStatsTool, compareMarketTool, whyNotSellingTool,
];
