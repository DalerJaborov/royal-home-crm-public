/**
 * ПОБОЧНЫЕ ЭФФЕКТЫ ОБНОВЛЕНИЯ КАРТОЧКИ ОБЪЕКТА — ОДНО МЕСТО НА ДВА ВХОДА (07.10.2026).
 *
 * Вынесено из `PATCH /properties/:id` (routes/properties/crud.ts) БЕЗ смены
 * поведения: тот же код теперь зовут и сам PATCH, и «Принять» по заявке агента на
 * изменение опубликованного объекта (lib/propertyChangeExecutor.ts). Копия этой
 * цепочки в исполнителе заявок однажды забыла бы то, что в PATCH добавили позже
 * (автоподбор покупателей на снижение цены, пересбор подписи в базе, сайт) — тот же
 * урок, что и с trashProperty.
 *
 * Что здесь:
 *  — SEO-мета после правки (платный запрос к ИИ только если поменялось нужное поле);
 *  — «после обновления»: автоподбор покупателей на снижение цены, досылка на сайт,
 *    точечная перепись подписи в базе, цена в посты соцсетей.
 */
import { coverFollowUpText, schedulePriceChangeFollowUp, type PriceFollowUpScheduled } from "./priceChangeFollowUp.js";
import { prisma, type PropertyRecord } from "../db.js";
import { generateSeoFields, type SeoFields } from "../ai/seoGenerator.js";
import { notifyWaitingBuyersOfNewProperty } from "./propertyMatchFilter.js";
import { addKnownOwnerPhone } from "./phoneTextMask.js";
import { loadMoneyContext, toTjs } from "./money.js";
import { resyncPhotosIfPublished } from "./siteSync.js";
import { reportPublishedPriceChange, type PriceCaptionStage, type PriceSyncResult } from "./publishedListingSync.js";
import { CAPTION_FACT_FIELDS, rewriteStoredCaptionAfterEdit } from "./publishedVideoFix.js";
import { logSystemError } from "./systemError.js";
import type { EditNarrationPlan } from "./narrationForecast.js";

/** Поля объекта, от которых зависит автосгенерированный SEO-текст — при их изменении
 * текст пересобирается заново, чтобы не разъезжаться с фактическими параметрами. */
export const SEO_RELEVANT_FIELDS = [
  "type",
  "rooms",
  "areaSqm",
  "floor",
  "totalFloors",
  "price",
  "currency",
  "districtId",
  "address",
  "condition",
  "amenities",
  "stage",
  "marketType",
  "urgent",
] as const;

/** Что правка может поменять в исходных данных SEO (форма и значения — как у propertyUpdateSchema). */
export interface SeoPatch {
  type?: string;
  rooms?: number | null;
  areaSqm?: number;
  floor?: number | null;
  totalFloors?: number | null;
  price?: number;
  currency?: string;
  address?: string;
  condition?: string;
  amenities?: string[];
  stage?: string | null;
  marketType?: string | null;
  urgent?: boolean;
}

/**
 * SEO-поля после правки или null, если ничего из SEO_RELEVANT_FIELDS не менялось
 * (форма шлёт карточку целиком, и раньше каждое «Сохранить» без правок гоняло
 * платный запрос к ИИ — поэтому смотрим на `changedFields`, а не на «поле пришло»).
 * ИИ-текст — всегда в сомони (владелец 16.09.2026): metaTitle/metaDescription/h1/
 * seoDesc идут на сайт и в поиск, «$» там неуместен.
 */
export async function seoFieldsForUpdate(
  existing: PropertyRecord,
  data: SeoPatch,
  districtName: string | undefined,
  changedFields: readonly string[]
): Promise<SeoFields | null> {
  if (!SEO_RELEVANT_FIELDS.some((f) => changedFields.includes(f))) return null;
  const seoMoney = await loadMoneyContext();
  return generateSeoFields(
    {
      type: data.type ?? existing.type,
      rooms: data.rooms !== undefined ? data.rooms : existing.rooms,
      areaSqm: data.areaSqm ?? Number(existing.areaSqm),
      floor: data.floor !== undefined ? data.floor : existing.floor,
      totalFloors: data.totalFloors !== undefined ? data.totalFloors : existing.totalFloors,
      price: toTjs(data.price ?? Number(existing.price), data.currency ?? existing.currency, seoMoney),
      currency: "TJS",
      districtName: districtName ?? "Душанбе",
      address: data.address ?? existing.address ?? "",
      condition: data.condition ?? existing.condition,
      amenities: data.amenities ?? existing.amenities,
      stage: data.stage !== undefined ? data.stage : existing.stage,
      marketType: data.marketType !== undefined ? data.marketType : existing.marketType,
      urgent: data.urgent !== undefined ? data.urgent : existing.urgent,
    },
    { includeDescription: false } // description здесь всё равно выбрасывается — не платим за него
  );
}

export interface PostUpdateEffectsInput {
  /** Карточка ДО правки. */
  existing: PropertyRecord;
  /** Карточка ПОСЛЕ правки (свежая из базы). */
  updated: PropertyRecord;
  /** Что реально изменилось (changedPropertyFields). */
  changedFields: readonly string[];
  /** Цена или валюта реально изменились — даже если число то же, а валюта другая. */
  priceActuallyChanged: boolean;
  /** Объект остаётся «в продаже» этим же обновлением (статус не уходит из AVAILABLE) —
   *  условие автоподбора покупателей на снижение цены. */
  staysAvailable: boolean;
  /** Досылать ли карточку на сайт (в PATCH false, если статусный переход уже досылает сам). */
  resyncSite: boolean;
  /** Причина для журнала досылки на сайт. */
  resyncReason: string;
  /** Ждать ли ответа посылки цены в соцсети: PATCH не ждёт (void), исполнитель заявок — ждёт и
   *  читает результат, чтобы собрать «что осталось руками». */
  awaitPriceSync: boolean;
  /** Подпись, описание и цели уже записаны в транзакции цены. */
  priceCaptionStage?: PriceCaptionStage;
  /** Кто правил (21.11.2026): новая озвучка после правки фактов одобряется им сразу. Нет — ждёт человека, как раньше. */
  actorId?: string;
  /** Просили и озвучить, и выложить ролик (26.12.2026): озвучки у объекта ещё не было — создаётся первая. */
  renewVoice?: boolean;
}

export interface PostUpdateEffectsResult {
  /** Итог посылки цены в посты; null — цена не менялась или посылка шла «в отрыве» (awaitPriceSync=false). */
  priceSync: PriceSyncResult | null;
  /** Блок фактов в подписи нашёлся и переписан (true), не нашёлся — подпись правили руками (false),
   *  null — факты не менялись. */
  captionRewritten: boolean | null;
  /** Что будет с голосом и роликом после смены цены, словами человеку (26.12.2026); null — цена не менялась. */
  narration: EditNarrationPlan | null;
  /** Что поставлено после смены цены (lib/priceChangeFollowUp.ts): обложка, цена на картинке ролика, итоговая
   *  проверка трёх пунктов. null — цена не менялась. */
  followUp: PriceFollowUpScheduled | null;
}

/**
 * ЭФФЕКТЫ ПОСЛЕ ЗАПИСИ ПРАВКИ (тот же порядок и те же условия, что были в PATCH):
 *  1. автоподбор покупателей на СНИЖЕНИЕ цены (12.09.2026, docs/geo-match-plan-12-09.md блок D);
 *  2. досылка на сайт — любая правка опубликованного объекта доезжает до витрины (аудит №4, 27.08);
 *  3. факты подписи ролика — точечно в базе сразу, в посты уходит по «Готово» (23.09.2026);
 *  4. цена в посты соцсетей: Facebook / Telegram / YouTube, остальное — в журнал и «руками» (16.09.2026).
 * Ни один шаг не бросает наружу: сбой — в logSystemError, как и было.
 */
export async function runPostUpdateEffects(input: PostUpdateEffectsInput): Promise<PostUpdateEffectsResult> {
  const { existing, updated, changedFields, priceActuallyChanged } = input;
  // ДЕДУП И ПОВТОРНОЕ УВЕДОМЛЕНИЕ (решение владельца 12.09.2026, «все да» п.5):
  // notifyWaitingBuyersOfNewProperty пропускает клиента, которому этот объект уже предлагался,
  // ТОЛЬКО пока цена с тех пор не упала на 5% и больше от цены последнего уведомления
  // (AutoMatchNotice.priceTjs, lib/autoMatchHistory.ts) — иначе шлёт снова. Новые клиенты, которым объект по
  // старой цене не подходил по бюджету, дедупом не затронуты.
  // Условие: объект был И остаётся в AVAILABLE этим же обновлением — если он вошёл в AVAILABLE
  // только сейчас, сработал хук статуса (existing.status==="AVAILABLE" делает ветки взаимоисключающими).
  // Сравниваем в сомони — валюта могла смениться вместе с ценой.
  if (priceActuallyChanged && existing.status === "AVAILABLE" && input.staysAvailable) {
    const money = await loadMoneyContext();
    const oldTjs = toTjs(existing.price, existing.currency, money);
    const newTjs = toTjs(updated.price, updated.currency, money);
    if (newTjs < oldTjs) {
      void notifyWaitingBuyersOfNewProperty(updated).catch((err) =>
        console.error("[автоподбор] снижение цены объекта:", err instanceof Error ? err.message : err)
      );
    }
  }

  if (input.resyncSite) {
    void resyncPhotosIfPublished(updated.id, input.resyncReason);
  }

  // НОВАЯ ОЗВУЧКА СРАЗУ ПОСЛЕ ПРАВКИ (18.11.2026, владелец: «поменял данные — послушал — утвердил»). Поменялось то,
  // что звучит в озвучке (вид, комнаты, площадь, этаж, этажность, район, цена), — черновик ставится сейчас, а не
  // через минуту обхода; карточка тут же показывает «Готовим озвучку». Ремонт, ориентир, документы ролик не трогают:
  // хэш фактов озвучки от них не зависит. Импорт динамический — без цикла через ролики и публикацию.
  // Ждём (это одна запись в базу): ответ на правку возвращается, когда черновик уже есть, и карточка его видит.
  const firstVoice = !!input.renewVoice && !(await prisma.propertyNarrationVersion.count({ where: { propertyId: updated.id } }));
  const voiced = await import("./narrationAutoFlow.js").then((m) => m.requestNarrationAfterEdit(updated.id, new Date(), input.actorId, { first: input.renewVoice })).catch((err) =>
    console.error("[озвучка] черновик после правки:", err instanceof Error ? err.message : err));
  const voiceProblem = voiced?.status === "INVALID" ? voiced.error : voiced?.status === "BUSY" && !voiced.stuck ? "прежняя озвучка ещё готовится, закажите новую через пару минут" : voiced === undefined ? "сбой, попробуйте ещё раз" : null;
  // Итог словами — тем же решением, по которому ролик потом собирается (раньше исход правки здесь терялся молча).
  const narration = priceActuallyChanged
    ? await import("./narrationForecast.js").then((m) => m.narrationPlanAfterPrice(updated.id, { actorId: input.actorId, renewVoice: input.renewVoice, firstVoice })).catch(async (err) => {
      await logSystemError("api", `Объект ${updated.id}: прогноз ролика после смены цены — ${err instanceof Error ? err.message : String(err)}`, { dedupKey: "narration-plan-after-price" });
      return null;
    }) : null;
  // Обещали озвучку, а текст не собрался (модель, голоса, длина ролика) — говорим это, а не обещание.
  if (narration && voiceProblem) Object.assign(narration, { willVoice: false, releases: false, warning: null, text: `Новой озвучки не будет: ${voiceProblem}. Ролик остался прежним.` });

  // новый контакт собственника — сразу во вторую сетку маски номеров (не ждать обновления списка).
  if (updated.ownerContact && updated.ownerContact !== existing.ownerContact) addKnownOwnerPhone(updated.ownerContact);

  let captionRewritten = input.priceCaptionStage?.captionRewritten ?? null;
  if (!input.priceCaptionStage && changedFields.some((f) => (CAPTION_FACT_FIELDS as readonly string[]).includes(f))) {
    captionRewritten = await rewriteStoredCaptionAfterEdit(existing, updated).catch(async (err) => {
      await logSystemError(
        "meta",
        `Объект ${updated.id}: подпись после правки — ${err instanceof Error ? err.message : String(err)}`
      );
      return false;
    });
  }

  let priceSync: PriceSyncResult | null = null;
  if (priceActuallyChanged && input.priceCaptionStage) {
    const run = reportPublishedPriceChange(existing, updated, input.priceCaptionStage);
    if (input.awaitPriceSync) priceSync = await run;
    else void run;
  }

  // ОПИСАНИЕ, ОБЛОЖКА, ОЗВУЧКА — ВСЕГДА (28.12.2026, правило владельца): обложка с новой ценой, цена на картинке
  // ролика (по кадрам) и итоговая проверка через 15 минут. Одно место для всех входов смены цены.
  const followUp = priceActuallyChanged ? await schedulePriceChangeFollowUp(updated.id, input.actorId) : null;
  // Человеку — и про обложку, тем же ответом, что про голос и ролик (карточка, Шабнам, заявка).
  const coverText = followUp ? coverFollowUpText(followUp.cover) : null;
  if (narration && coverText) narration.text = `${narration.text} ${coverText}`;
  // Прогноз «ролик выйдет с новым голосом» посчитан ДО проверки картинки ролика (ревью #678): не обещаем без оговорки.
  if (narration?.text && followUp?.frameCheck) {
    narration.text = `${narration.text} Сначала CRM посмотрит, нет ли старой цены на самой картинке ролика: если есть, ролик уйдёт монтажёру на перемонтаж, а не выйдет с новым голосом.${followUp.check ? " Итог пришлю одним сообщением минут через 15." : ""}`;
  }

  return { priceSync, captionRewritten, narration, followUp };
}
