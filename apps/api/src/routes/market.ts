import { Router } from "express";
import { can, requireAuth, requirePermission } from "../auth/middleware.js";
import { prisma } from "../db.js";
import { cardWhereFromParam } from "../lib/cardIdParam.js";
import { phoneTail } from "../lib/clientPhones.js";
import { canSeeCrmContactPhones, crmContactTails } from "../lib/crmContactPhones.js";
import { emptyDynamics, findDynamics } from "../lib/market/dynamics.js";
import { evaluatePropertyAgainstMarket, PROPERTY_MARKET_SELECT } from "../lib/market/propertyMarket.js";
import { loadMoneyContext } from "../lib/money.js";
import { findOverpricedPropertiesCached } from "../lib/market/overpriced.js";
import { findSegmentsCached } from "../lib/market/segments.js";
import { loadStaleSources } from "../lib/market/sourceFreshness.js";
import {
  marketHistoryQuerySchema,
  marketHistorySegmentsQuerySchema,
  marketPriceReviewParamsSchema,
  marketSegmentsQuerySchema,
  type MarketHistoryResponse,
  type MarketHistorySegmentsResponse,
  type MarketSegmentsResponse,
} from "@royal-home/shared";
import { logAudit } from "../lib/audit.js";
import { requestPriceReview } from "../lib/market/priceReview.js";
import { MIN_SAMPLE } from "../lib/market/comps.js";
import { ANY_ROOMS, readMedianHistory, readSegmentSeriesCached } from "../lib/market/medianHistory.js";

export const marketRouter = Router();

/**
 * GET /api/v1/market/property/:id — блок «Рынок» в карточке объекта: стоит ли цена
 * владельца своих денег. Объект и его цена читаются на сервере (одна дверь:
 * ремонт/признак дома/курс считаются здесь, а не на каждом экране); права те же,
 * что у самой карточки (GET /properties/:id: удалённый — только с archive.view).
 */
marketRouter.get("/property/:id", requireAuth, async (req, res) => {
  const where = cardWhereFromParam(String(req.params.id));
  if (!where) return res.status(404).json({ error: "Объект не найден" });
  const p = await prisma.property.findUnique({ where, select: PROPERTY_MARKET_SELECT });
  if (!p || (p.deletedAt && !can(req, "archive.view"))) return res.status(404).json({ error: "Объект не найден" });

  // Сборка предмета сравнения и вердикт — одно место (lib/market/propertyMarket.ts), его же зовёт помощница.
  res.json(await evaluatePropertyAgainstMarket(p, await loadMoneyContext()));
});

/**
 * GET /api/v1/market/property/:id/dynamics — динамика рынка по ушедшим объявлениям
 * похожих (район, комнаты, площадь ±25%): как быстро уходят, по какой цене, снижали
 * ли цену, кто продаёт. «Ушло с площадки» не значит «продано» — формулировки на фронте.
 * Права те же, что у /property/:id.
 */
marketRouter.get("/property/:id/dynamics", requireAuth, async (req, res) => {
  const where = cardWhereFromParam(String(req.params.id));
  if (!where) return res.status(404).json({ error: "Объект не найден" });
  const p = await prisma.property.findUnique({
    where,
    select: { id: true, type: true, rooms: true, areaSqm: true, deletedAt: true, district: { select: { name: true } } },
  });
  if (!p || (p.deletedAt && !can(req, "archive.view"))) return res.status(404).json({ error: "Объект не найден" });

  const areaSqm = Number(p.areaSqm);
  if ((p.type !== "APARTMENT" && p.type !== "HOUSE") || !(areaSqm > 0)) {
    return res.json(emptyDynamics("для этого типа объекта динамика рынка не считается", "unsupported"));
  }
  const dynamics = await findDynamics({ propertyId: p.id, propertyType: p.type, districtName: p.district?.name ?? null, rooms: p.rooms, areaSqm });
  // «Недавно ушли» несут публичный номер объявления. Если этот номер уже записан у нас (продавец,
  // клиент, контакт владельца), а сотрудник номеров не видит — прячем (lib/crmContactPhones.ts).
  if (!canSeeCrmContactPhones(req) && dynamics.recentlyGone.length > 0) {
    const crmTails = await crmContactTails(dynamics.recentlyGone.map((g) => g.sellerPhone));
    dynamics.recentlyGone = dynamics.recentlyGone.map((g) =>
      g.sellerPhone && crmTails.has(phoneTail(g.sellerPhone)) ? { ...g, sellerPhone: null } : g
    );
  }
  res.json(dynamics);
});

/**
 * GET /api/v1/market/segments — средние цены по сегментам (район × комнаты × ремонт) по активным
 * объявлениям всех площадок каталога. Доступ тот же, что у блока «Рынок» в карточке объекта:
 * любой вошедший сотрудник (данные публичные, из чужих объявлений, личных данных в ответе нет).
 * Сегмент меньше порога MIN_SAMPLE приходит без чисел (enough=false).
 */
marketRouter.get("/segments", requireAuth, async (req, res) => {
  const parsed = marketSegmentsQuerySchema.safeParse(req.query);
  if (!parsed.success) return res.status(400).json({ error: "Неверные параметры", details: parsed.error.flatten() });
  // Кэш на 10 минут на процесс (lib/market/segments.ts): каталог обновляется раз в 15 минут.
  // Сбор площадки стоит: цифры прежние, но экран говорит, от какого они числа (lib/market/sourceFreshness.ts).
  const [segments, staleSources] = await Promise.all([findSegmentsCached(parsed.data), loadStaleSources().catch(() => [])]);
  res.json({ ...segments, staleSources } satisfies MarketSegmentsResponse);
});

/**
 * GET /api/v1/market/history — ряд медиан цены по дням для района (или города) и комнат; копится ночной
 * записью (lib/market/medianHistory.ts), прошлое до 14.11.2026 восстановить нельзя. Район «*» (по
 * умолчанию) — весь город. Данные публичные (чужие объявления), доступ — любой вошедший сотрудник.
 * Предел: `days` (окно) и `limit` (точек), оба ограничены схемой.
 */
marketRouter.get("/history", requireAuth, async (req, res) => {
  const parsed = marketHistoryQuerySchema.safeParse(req.query);
  if (!parsed.success) return res.status(400).json({ error: "Неверные параметры", details: parsed.error.flatten() });
  const q = parsed.data;
  const points = await readMedianHistory({
    city: q.city,
    districtName: q.districtName,
    rooms: q.rooms ?? ANY_ROOMS,
    building: q.building === "new" ? "NEW" : q.building === "secondary" ? "SECONDARY" : "ANY",
    audience: q.audience === "owners" ? "OWNERS" : "ALL",
    days: q.days,
    limit: q.limit,
  });
  const body: MarketHistoryResponse = {
    minSample: MIN_SAMPLE,
    city: q.city,
    districtName: q.districtName,
    rooms: q.rooms ?? null,
    building: q.building ?? null,
    audience: q.audience,
    points,
  };
  res.json(body);
});

/**
 * GET /api/v1/market/history/segments — ряды цены за м² СРАЗУ по всем сегментам «район × комнаты» (06.12.2026):
 * страница «Рынок» рисует по ряду на каждой карточке и делает на это ОДИН запрос, а не по запросу на карточку.
 * Ремонта в ряду нет (запись копится по району, комнатам и типу дома). Доступ — любой вошедший сотрудник
 * (публичные цены чужих объявлений). Предел строк и кэш на 10 минут — в lib/market/medianHistory.ts.
 */
marketRouter.get("/history/segments", requireAuth, async (req, res) => {
  const parsed = marketHistorySegmentsQuerySchema.safeParse(req.query);
  if (!parsed.success) return res.status(400).json({ error: "Неверные параметры", details: parsed.error.flatten() });
  const q = parsed.data;
  const { series, truncated } = await readSegmentSeriesCached({
    city: q.city,
    building: q.building === "new" ? "NEW" : q.building === "secondary" ? "SECONDARY" : "ANY",
    days: q.days,
  });
  const body: MarketHistorySegmentsResponse = { city: q.city, building: q.building ?? null, days: q.days, truncated, series };
  res.json(body);
});

/**
 * GET /api/v1/market/property/:id/history — ряд медиан цены за м² по району и числу комнат объекта
 * (весь рынок, любой тип дома): ряд «по району» для блока «Динамика рынка» в карточке объекта.
 * Объект без района/комнат или не квартира — пустой ряд.
 */
marketRouter.get("/property/:id/history", requireAuth, async (req, res) => {
  const where = cardWhereFromParam(String(req.params.id));
  if (!where) return res.status(404).json({ error: "Объект не найден" });
  const p = await prisma.property.findUnique({
    where,
    select: { type: true, rooms: true, deletedAt: true, district: { select: { name: true } } },
  });
  if (!p || (p.deletedAt && !can(req, "archive.view"))) return res.status(404).json({ error: "Объект не найден" });
  const districtName = p.district?.name ?? null;
  const rooms = p.rooms && p.rooms > 0 ? p.rooms : null;
  const points =
    p.type === "APARTMENT" && districtName && rooms
      ? await readMedianHistory({ city: "Душанбе", districtName, rooms, building: "ANY", audience: "ALL", days: 90, limit: 120 })
      : [];
  const body: MarketHistoryResponse = {
    minSample: MIN_SAMPLE,
    city: "Душанбе",
    districtName: districtName ?? "",
    rooms,
    building: null,
    audience: "all",
    points,
  };
  res.json(body);
});

/**
 * GET /api/v1/market/overpriced — наши объекты в продаже, которые просят дороже рынка (14.11.2026).
 * Права те же, что у блока «Рынок» и таблицы сегментов: любой вошедший сотрудник (в ответе только то, что
 * и так видно в карточках объектов, и цены чужих объявлений в сводке; телефонов нет). Сравнение одним
 * проходом по сегментам, предел выборки в lib/market/overpriced.ts, ответ кэшируется на 10 минут (один на всех).
 * Ориентировочно: точный разбор в карточке.
 */
marketRouter.get("/overpriced", requireAuth, async (_req, res) => {
  res.json(await findOverpricedPropertiesCached());
});

/**
 * POST /api/v1/market/overpriced/:propertyId/price-review — «Предложить снизить цену» (06.12.2026): ответственному агенту
 * объекта уходит одно уведомление «обсудите цену с собственником». Только с правом market.priceReview
 * (директор, админ, менеджер, РОП; не агент и не монтажёр); свой объект, объект без ответственного и объект, цена
 * которого СЕЙЧАС (по свежей цене из базы) не выше рынка или похожа на ошибку в карточке, получают отказ. Повтор по тому же объекту за 24 часа
 * ничего не шлёт и отвечает alreadySent. Вся логика и единственная дверь отправки — lib/market/priceReview.ts.
 */
marketRouter.post("/overpriced/:propertyId/price-review", requireAuth, requirePermission("market.priceReview"), async (req, res) => {
  const parsed = marketPriceReviewParamsSchema.safeParse(req.params);
  if (!parsed.success) return res.status(400).json({ error: "Неверный объект" });
  const result = await requestPriceReview(parsed.data.propertyId, req.agent!.id);
  if (!result.ok) return res.status(result.status).json({ error: result.error });
  if (!result.body.alreadySent) {
    logAudit(req, "PRICE_REVIEW_REQUEST", "Property", parsed.data.propertyId, {
      recipientAgentId: result.recipientId,
      diffPercent: result.diffPercent,
    });
  }
  res.json(result.body);
});
