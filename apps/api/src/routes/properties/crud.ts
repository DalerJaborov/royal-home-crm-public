import { ownsProperty, OWNER_OPEN_AFTER_PUBLISH_FIELDS } from "../../lib/propertyAccess.js";
import { dropUnchangedPhoneFields } from "../../lib/unchangedPhoneFields.js";
import { scheduleManualOwnerVerification } from "../../lib/ownerVerificationSources.js";
/** Жизненный цикл карточки объекта: POST /, PATCH /:id, POST /:id/complete-editing,
 * DELETE /:id, POST /:id/restore, DELETE /:id/permanent (Г3, §1.3). Перенос verbatim. */
import { Router, type Request } from "express";
import path from "node:path";
import fs from "node:fs/promises";
import { z } from "zod";
import type { Prisma } from "../../generated/prisma/client.js";
import {
  bulkTrashPropertiesSchema,
  propertyCreateSchema,
  propertyUpdateSchema,
  buildPropertyTitle,
  PROPERTY_PIPELINE_STATUSES,
  PROPERTY_FIELDS_OPEN_AFTER_PUBLISH,
  agentReelLinkClosed,
  floorRuleError,
  normalizePropertyPatchForType,
  propertyFieldShown,
  MIN_PROPERTY_PHOTOS,
  isInstagramLink,
  REEL_AD_LIVE_CODE,
} from "@royal-home/shared";
import { prisma, type PropertyRecord } from "../../db.js";
import { can, canBindClient, requireAuth, requirePermission } from "../../auth/middleware.js";
import { uploadsDir } from "../../upload.js";
import {
  advanceAfterPhotos,
  blockersForSale,
  notifyPendingReview,
  publishAfterEditingComplete,
} from "../../lib/propertyPipeline.js";
import { syncPropertiesToSite } from "../../lib/siteSync.js";
import { priceChangeText, stagedPriceDelivery } from "../../lib/priceChangeOutcome.js";
import { runPostUpdateEffects, seoFieldsForUpdate } from "../../lib/propertyUpdateEffects.js";
import { stagePropertyPriceDelivery, type PropertyPriceDelivery } from "../../lib/propertyPriceDelivery.js";
import { notifyPropertyEditedBeforePublish } from "../../lib/propertyEditNotify.js";
import { notifyWaitingBuyersOfNewProperty } from "../../lib/propertyMatchFilter.js";
import { loadMoneyContext, toTjs } from "../../lib/money.js";
import { logSystemError } from "../../lib/systemError.js";
import { detachPurgedPropertyFromAutoMatch } from "../../lib/autoMatchHistory.js";
import { logAgentAudit, logAudit } from "../../lib/audit.js";
import { detachPropertyFromAds } from "../../lib/ads/adAllocation.js";
import { canCompleteDeal, seesDealMoneyFor } from "../../lib/dealWrites.js";
import { announceDealCurrencyRecalc, DEAL_CURRENCY_CONFIRM_CODE, DealCurrencyError, syncOpenDealCurrency, type DealCurrencyRecalc } from "../../lib/dealCurrency.js";
import { confirmReelAdsStoppedByHand, countLiveReelAds, REEL_AD_STILL_LIVE, stopReelAdsBeforePurge } from "../../lib/ads/reelsAutoBoostStop.js";
import { applySellerPhoneFix, planOwnerPhoneChange, type OwnerPhonePlan } from "../../lib/propertyOwnerRelink.js";
import { removeMessagePhoto } from "../../lib/messagePhoto.js";
import { addFreeExtraPhones, clientPhoneTailsMatch, findPhoneOwners, phoneTail, withClientPhones } from "../../lib/clientPhones.js";
import { sameFlatParams } from "../../lib/propertySameFlat.js";
import { generateSeoFields } from "../../ai/seoGenerator.js";
import { embedAndSaveProperty, EMBEDDING_RELEVANT_FIELDS } from "../../ai/embeddings.js";
import { reelsCaptionValuesFromProperty, withPostFooter } from "../../lib/reelsCaptionTemplate.js";
import { generateReelsCaptionWithAi } from "../../ai/reelsCaptionAi.js";
import { loadEventPoints, recordScoreEvent } from "../../lib/scoreJournal.js";
import { localVideoDelete } from "../../lib/localVideoStorage.js";
import { removePurgedNarrationAudio } from "../../lib/propertyNarrationCleanup.js";
import { startNarrationForNewProperty, wizardNarrationTextRejection } from "../../lib/narrationAutoFlow.js";
import { propertyOwnedFilePaths } from "../../lib/diskCleanup.js";
import {
  skipVideoHandoffOnManualPublish,
} from "../../lib/videoHandoff.js";
import { describeError } from "../../lib/describeError.js";
import { completeEditing } from "../../lib/propertyCompleteEditing.js";
import { restorePropertyFromTrash, trashProperties, trashProperty } from "../../lib/trashProperty.js";
import { ownerContactPhones, propertyRemovalSchema, narrationWizardChoiceSchema, registryChoiceSchema, type PermissionId } from "@royal-home/shared";
import {
  propertyStatusChangeBlock,
  statusStillAllowed,
  recordStatusRemovalInTx,
  runPropertyStatusEffects,
} from "../../lib/propertyStatusChange.js";
import {
  assignableAgentError,
  canManageProperty,
  canReassignPropertyAgents,
  geocodeInBackground,
  normalizePropertyAddress,
  propertyCreateDeniedReason,
  propertyEditLockBody,
} from "./shared.js";
import { changedPropertyFields, describePropertyChanges } from "../../lib/propertyChanges.js";
import { lookupGeoPoint, type GeoLookupResult } from "../../lib/geoLookup.js";
import { districtFromMap } from "../../lib/propertyDistrict.js";
import { attachDraftRows, finishDraftAttachment, type DraftAttachmentPlan } from "./draftAttach.js";
import { DraftConflictError, assertActiveDraft, draftMediaFingerprint, lockOwnDraft, withDraftLock } from "./draftLifecycle.js";
import { findStaffPhone, staffPhoneError, STAFF_PHONE_ERROR_CODE } from "../../lib/staffPhoneGuard.js";
import { isHiddenTextEcho, MASKED_TEXT_ERROR, maskedTextField, presentProperty, PROPERTY_FREE_TEXT_FIELDS, stripOwnerContact } from "../../lib/ownerContact.js";
import { addKnownOwnerPhone } from "../../lib/phoneTextMask.js";

import { publishPropertyUpdated } from "../../lib/livePublish.js";
import { closeAutoTasks } from "../../lib/autoTasks.js";
import { applyRegistryChoice, registryChoiceError } from "../../lib/constructionRegistry/autoLinkOnSave.js";
import { SELF_CREATED_ASSIGN_REASON } from "../../services/leads/firstCall.js";

export const crudRouter = Router();

/** Потолок сканирования «район+этаж» при проверке дублей на создании объекта
 *  (см. POST /, внутри транзакции с pg_advisory_xact_lock ниже). */
const PROPERTY_DUP_SCAN_CAP = 2000;
/** Окно «это повтор того же запроса» для объекта без адреса (находка №193). */
const PROPERTY_REPEAT_WINDOW_MS = 2 * 60_000;

/** Потолок открытых показов по одному удаляемому объекту (DELETE /:id/permanent,
 *  22.09.2026, класс «Пагинация») — реалистично единицы-десятки, предел с запасом. */
const OPEN_SHOWINGS_PER_PROPERTY_CAP = 500;

/**
 * Адрес из результата lookupGeoPoint человеческой строкой — «улица, дом», а если
 * дома нет, честно то, что нашлось грубее (микрорайон/жилой массив).
 *
 * Дом БЕЗ улицы бывает (у 1 695 домов справочника улицы нет — советские
 * микрорайоны, см. Building.street в schema.prisma): тогда «82 мкр, 14». До
 * 23.09.2026 номер здесь терялся, и все объекты одного микрорайона получали
 * один адрес «82 мкр» — а по адресу ищутся дубли.
 *
 * Экспортирована (16.09.2026): тем же приёмом достраивает адрес объекта по
 * координатам из EXIF GPS фото (lib/propertyPhotoGeo.ts) — копия этой функции
 * там не заводится (класс дефектов из CLAUDE.md: копия логики вместо самой логики).
 */
export function formatGeoAddressGuess(geo: GeoLookupResult): string | null {
  if (geo.street && geo.houseNumber) return `${geo.street}, ${geo.houseNumber}`;
  if (geo.street) return geo.street;
  const place = geo.microdistrict ?? geo.livingArea;
  if (place && geo.houseNumber) return `${place}, ${geo.houseNumber}`;
  if (geo.microdistrict) return geo.microdistrict;
  if (geo.livingArea) return geo.livingArea;
  return null;
}

/**
 * Дубль по адресу поймала блокировка ниже (см. DuplicatePropertyError) — несёт
 * саму найденную запись, чтобы внешний catch собрал тот же ответ 409, что и
 * раньше (existingPropertyId/existingShortId), не читая её из базы второй раз.
 */
class DuplicatePropertyError extends Error {
  constructor(public readonly duplicate: { id: string; shortId: number; title: string }) {
    super(`Похоже, такой объект уже есть: ${duplicate.title} (№${duplicate.shortId})`);
  }
}

/**
 * Гонка потерянного обновления (аудит надёжности 13.09.2026, находка 2, см.
 * Property.version в schema.prisma) — PATCH прислал version, но ни одна строка
 * с ним больше не совпала: кто-то уже записал поверх того, что читала эта форма.
 */
class PropertyConflictError extends Error {
  constructor() {
    super("Объект изменён другим пользователем, обновите страницу");
  }
}

/**
 * Ссылка на черновик, из которого создаётся объект (11.09.2026). Отдельной
 * схемой, а не полем propertyCreateSchema: черновик — свойство ЭТОГО запроса, а
 * не свойство объекта, и в общей схеме он немедленно протёк бы в PATCH и в
 * проверки, где ему делать нечего. Zod по умолчанию срезает неизвестные ключи,
 * поэтому в саму карточку draftId всё равно не попадёт.
 */
const createFromDraftSchema = z.object({
  draftId: z.guid().optional(),
  draftRevision: z.number().int().nonnegative().optional(),
  /** Обложка, выбранная тапом по плитке в мастере (StepMedia.tsx) — ключ
   *  отправки снимка, который должен стать первым фото объекта. Тем же
   *  доводом, что и draftId выше: свойство ЭТОГО запроса, не поля объекта. */
  coverUploadKey: z.string().min(8).max(128).optional(),
  /** Выбор агента в конце мастера (CRM и Шабнам): текст, шаблон и голос озвучки. */
  narration: narrationWizardChoiceSchema.optional(),
  /** Поле «Застройщик и разрешение» мастера (25.11.2026): выбор сотрудника; нет поля — решает автосвязь. */
  registry: registryChoiceSchema.optional(),
});

/** Тот же выбор при правке объекта (форма правки): свойство запроса, не поле карточки. */
const registryChoiceBodySchema = z.object({ registry: registryChoiceSchema.optional() });

class PropertySellerAccessError extends Error {
  constructor(message: string, readonly status: 403 | 409 = 403) {
    super(message);
  }
}

interface PropertyCreateInput {
  agent: NonNullable<Request["agent"]>;
  body: unknown;
  forceDuplicate?: boolean;
  source?: "telegram";
  expectedDraftMedia?: string;
}

const createResult = <T>(status: number, body: T) => ({ status, body });

/** Same creation pipeline for the CRM wizard and confirmed employee Telegram drafts. */
export async function createProperty(input: PropertyCreateInput) {
  try {
    return await createPropertyImpl(input);
  } catch (err) {
    if (err instanceof DraftConflictError) return createResult(409, err.response());
    if (err instanceof PropertySellerAccessError) return createResult(err.status, { error: err.message });
    if (err instanceof DuplicatePropertyError) return createResult(409, {
      error: err.message, existingPropertyId: err.duplicate.id, existingShortId: err.duplicate.shortId,
    });
    throw err;
  }
}

async function createPropertyImpl(req: PropertyCreateInput) {
  // A12 (владелец 02.10.2026): СБ объекты не заводит — см. propertyCreateDeniedReason.
  const createDenied = propertyCreateDeniedReason(req);
  if (createDenied) return createResult(403, { error: createDenied });
  const parsed = propertyCreateSchema.safeParse(req.body);
  if (!parsed.success) {
    return createResult(400, { error: "Неверные данные", details: parsed.error.flatten() });
  }
  // Текст, скопированный из скрытой карточки, номером не станет — но и обрубок маски в новый объект не пишем.
  const maskedCreateField = maskedTextField(parsed.data as Record<string, unknown>);
  if (maskedCreateField) return createResult(400, { error: MASKED_TEXT_ERROR, field: maskedCreateField, code: "MASKED_TEXT" });
  const parsedDraftRef = createFromDraftSchema.safeParse(req.body);
  if (!parsedDraftRef.success) {
    return createResult(400, { error: "Неверные данные", details: parsedDraftRef.error.flatten() });
  }
  const draftId = parsedDraftRef.data.draftId;
  const draftRevision = parsedDraftRef.data.draftRevision;
  const coverUploadKey = parsedDraftRef.data.coverUploadKey;
  const data = parsed.data;
  if (draftId) {
    try {
      await withDraftLock(req.agent.id, async (tx) => {
        const draft = await assertActiveDraft(tx, req.agent.id, { draftId, revision: draftRevision });
        if (draft.revision > 0 && draftRevision === undefined) throw new DraftConflictError(draft, "Обновите мастер перед созданием объекта");
      });
    } catch (err) {
      if (err instanceof DraftConflictError) return createResult(409, err.response());
      throw err;
    }
  }

  /**
   * ЗАКРЫТЫЙ ОБЪЕКТ БЕЗ РАЙОНА/АДРЕСА (владелец 14.09.2026): «только для своих»
   * требует ровно цену и продавца — район/адрес мастер больше не спрашивает
   * (propertyCreateSchema.superRefine пропускает их для offSite). Побочный эффект
   * решения — такой объект рискует остаться без адреса и не попасть ни на карту,
   * ни в подбор, ни в поиск по улице. Решение владельца: агент заводит объект,
   * СТОЯ В НЁМ — координаты телефона (см. propertyBaseSchema.lat/lng) и есть
   * координаты объекта, сервер сам достраивает остальное через ТОТ ЖЕ
   * lookupGeoPoint, которым уже пользуется GET /geo/lookup (lib/geoLookup.ts) —
   * копия логики здесь не заводится (класс дефектов из CLAUDE.md).
   *
   * Заполняем ТОЛЬКО пустое: адрес/район, введённые агентом руками, эта ветка не
   * трогает никогда. Координат нет или lookupGeoPoint ничего не нашёл — объект
   * создаётся как есть, ничего не выдумываем.
   */
  // Район, который говорит карта, сильнее выбранного в форме — см. шапку
  // lib/propertyDistrict.ts (случай «Шохмансур, улица Дехоти, 8», 20.09.2026).
  // Ставим ДО автозаполнения по точке ниже: там район дописывается только в пустое
  // поле, а здесь исправляется уже заполненное.
  const mapDistrict = await districtFromMap({ lat: data.lat, lng: data.lng, address: data.address });
  if (mapDistrict && data.districtId && data.districtId !== mapDistrict.id) {
    void logSystemError(
      "api",
      `Район объекта исправлен по карте: выбран другой, по адресу «${data.address ?? ""}» это ${mapDistrict.name} ` +
        `(${mapDistrict.source === "point" ? "точка внутри границы района" : `улица ${mapDistrict.street}`})`
    );
  }
  if (mapDistrict) data.districtId = mapDistrict.id;
  if ((!data.districtId || !data.address?.trim()) && data.lat !== undefined && data.lng !== undefined) {
    const geo = await lookupGeoPoint(data.lat, data.lng);
    if (!data.districtId && geo.district) {
      data.districtId = geo.district.id;
    }
    if (!data.address?.trim()) {
      const guessedAddress = formatGeoAddressGuess(geo);
      if (guessedAddress) {
        data.address = guessedAddress;
      }
    }
  }
  // Интейк-агент обязателен: рядовой агент — сам (он и принял продавца), руководитель
  // должен выбрать явно в форме.
  const isAgentRole = !can(req, "properties.editForeign");
  if (!isAgentRole && !data.intakeAgentId) {
    return createResult(400, { error: "Укажите, кто принял объект" });
  }

  /**
   * ЛИМИТ АКТИВНЫХ ОБЪЕКТОВ АГЕНТА (спецификация владельца, Этап 9: «освобождает
   * одно место из лимита активных объектов агента» по завершении). Считаем
   * объекты этого интейкера, ещё не вышедшие из конвейера подготовки — как
   * только объект попадает в продажу, место освобождается само (счёт живой,
   * отдельного «возврата» не требуется). 0 = лимит выключен (владелец пока не
   * назвал число — не выдумываем, ждём настройки).
   */
  const effectiveIntakeAgentId = isAgentRole ? req.agent.id : data.intakeAgentId!;
  /**
   * Дыра 11.09.2026 (Пачка 1 п.9): id, присланный руководителем, никак не
   * проверялся — только собственный ввод рядового агента (он и так активный
   * сотрудник, раз прошёл requireAuth). Здесь единственное место, где
   * intakeAgentId вообще ПРИХОДИТ явно при создании.
   */
  if (!isAgentRole) {
    const error = await assignableAgentError(effectiveIntakeAgentId);
    if (error) return createResult(400, { error });
  }
  const settingsForLimit = await prisma.settings.findUnique({
    where: { id: "singleton" },
    select: { propertyActiveLimit: true, reelsCaptionTemplates: true },
  });
  const propertyLimit = settingsForLimit?.propertyActiveLimit ?? 0;
  if (propertyLimit > 0) {
    const activeCount = await prisma.property.count({
      where: {
        intakeAgentId: effectiveIntakeAgentId,
        deletedAt: null,
        status: { in: [...PROPERTY_PIPELINE_STATUSES] },
      },
    });
    if (activeCount >= propertyLimit) {
      return createResult(409, {
        error: `Лимит активных объектов исчерпан (${activeCount} из ${propertyLimit}) — сначала завершите подготовку текущих`,
      });
    }
  }

  // Координаты, выбранные вручную на карте, задаются только парой — одно поле без
  // второго игнорируем, чтобы не сохранить половину точки.
  const hasManualCoords = data.lat !== undefined && data.lng !== undefined;
  // Название формируется автоматически из типа/комнат/района — единый формат с сайтом.
  // Закрытый объект может остаться вовсе без района (см. геоблок выше) — district
  // тогда null, и buildPropertyTitle/generateSeoFields получают запасное имя.
  const district = data.districtId
    ? await prisma.district.findUnique({ where: { id: data.districtId }, select: { name: true } })
    : null;
  const title = buildPropertyTitle({ type: data.type, rooms: data.rooms, districtName: district?.name });
  // ИИ-описание — всегда в сомони (владелец, 16.09.2026: «у нас так много таких
  // ошибок» — siteSync.ts блокировал публикацию КАЖДОГО объекта в USD, потому
  // что seoGenerator честно писал "$40 000" в тексте по своим же правилам, а
  // гейт перед сайтом требует только сомони в описании. Раньше "$"/USD/доллар в
  // тексте означало «описание устарело после смены валюты», а стало — «объект
  // просто в USD», это подавляющее большинство случаев, не редкий сбой.
  // Цена/валюта самого объекта (property.price/currency) не трогаются — они
  // остаются в реальной валюте сделки для учёта, конвертация только для текста.
  const seoMoney = await loadMoneyContext();
  const seoPriceTjs = toTjs(data.price, data.currency, seoMoney);
  const seo = await generateSeoFields({
    type: data.type,
    rooms: data.rooms,
    areaSqm: data.areaSqm,
    floor: data.floor,
    totalFloors: data.totalFloors,
    price: seoPriceTjs,
    currency: "TJS",
    districtName: district?.name ?? "Душанбе",
    address: data.address ?? "",
    condition: data.condition,
    amenities: data.amenities,
    stage: data.stage,
    marketType: data.marketType,
    urgent: data.urgent ?? false,
  });
  // Форма больше не даёт вводить description вручную — сервер всегда генерирует его.
  // Но если description всё же пришёл (прямой вызов API в обход формы), уважаем его —
  // тот же принцип, что и на PATCH (см. ниже): не затираем явно присланное значение.
  // Ключ убираем из объекта целиком (не ставим undefined) — spread с явным
  // description:undefined после ...data всё равно перетёр бы значение из data.
  const { description: _generatedDescription, ...seoMetaOnly } = seo;
  const seoForCreate = data.description !== undefined ? seoMetaOnly : seo;

  // ПОДПИСЬ ДЛЯ REELS — сразу при создании. Начало и конец пишет Gemini заново
  // на каждый объект (владелец, 16.09.2026), факты собираются детерминированно
  // из карточки — см. ai/reelsCaptionAi.ts. Откажет ИИ — тот же текст, что и
  // раньше (шаблон), объект никогда не остаётся без подписи. Телефон в подписи —
  // интейкера: именно ему звонят по объекту, пока риелтор ещё не назначен.
  const intakeAgentForCaption = await prisma.agent.findUnique({
    where: { id: effectiveIntakeAgentId },
    select: { phone: true, fullName: true },
  });
  const reelsCaption = await generateReelsCaptionWithAi(
    reelsCaptionValuesFromProperty({
      type: data.type,
      rooms: data.rooms ?? null,
      areaSqm: data.areaSqm,
      floor: data.floor ?? null,
      totalFloors: data.totalFloors ?? null,
      price: data.price,
      currency: data.currency,
      condition: data.condition,
      stage: data.stage ?? null,
      marketType: data.marketType ?? null,
      districtName: district?.name ?? "Душанбе",
      phone: intakeAgentForCaption?.phone ?? null,
      agentName: intakeAgentForCaption?.fullName ?? null,
      address: data.address ?? "",
      documents: data.documents ?? null,
      windowCount: data.windowCount ?? null,
      details: data.details,
      landAreaSotka: data.landAreaSotka ?? null,
      amenities: data.amenities ?? null,
      // Цена в сомони рядом с долларами (владелец, 17.09.2026) — курс уже
      // получен парой строк выше для SEO-текста, второй раз не спрашиваем.
      money: seoMoney,
      ownerContact: data.ownerContact ?? null,
    }),
    settingsForLimit?.reelsCaptionTemplates
  );

  /**
   * ОБЪЕКТ БЕЗ КАРТОЧКИ ПРОДАВЦА В CRM (владелец 21.08.2026: «если продавца нет —
   * например сосед — создать его прямо при добавлении объекта»). SellerPicker на форме
   * связывает объект только с УЖЕ СУЩЕСТВУЮЩЕЙ карточкой (clientId выше) — а объект
   * нередко заводят по звонку соседа/знакомого, которого в CRM никогда не было. Если
   * агент вписал имя и телефон продавца руками (sellerName + ownerContact), а карточку
   * не выбрал, находим или заводим Client{kind: SELLER} сами — тем же способом поиска
   * «по последним 9 цифрам», что и остальная CRM (lib/clientPhones.ts), и тем же
   * минимальным набором полей, что и автосоздание клиента по звонку.
   *
   * Раньше ветка работала только для offSite-объектов — на обычном объекте агент
   * с продавцом-не-из-CRM упирался в тупик: выбрать некого, создать нельзя. Теперь
   * путь один для всех объектов; без данных продавца объект по-прежнему создаётся
   * и связывается карточкой позже.
   *
   * Поиск по хвосту НЕ ограничен kind=SELLER: человека, писавшего нам как покупатель
   * (или заведённого ботом покупателем по ошибке), раньше эта ветка не находила и
   * падала на unique(phone) при попытке создать вторую карточку с тем же номером.
   * Карточка SELLER предпочитается, но при её отсутствии связываем любую живую —
   * один человек = одна карточка (правило всей CRM), а продавец он или покупатель,
   * решает жизнь, не форма объекта.
   */
  /**
   * ВЫБРАНА КАРТОЧКА ПРОДАВЦА — «КОНТАКТ ВЛАДЕЛЬЦА» БЕРЁМ ИЗ НЕЁ, С СЕРВЕРА.
   *
   * Форма раньше копировала номер из выбранной карточки на клиенте — но агент без
   * права clients.viewPhone получает номер ЗАМАСКИРОВАННЫМ («+9929300••456»), и ровно
   * эти точки уезжали в ownerContact навсегда. Маска — для глаз агента; сама связь
   * «объект → карточка продавца» номер не раскрывает, поэтому честный телефон в
   * ownerContact кладёт сервер, у которого он есть. Пустой или замаскированный
   * ownerContact при выбранной карточке — не ошибка формы, а норма.
   */
  if (data.clientId) {
    const sellerCard = await prisma.client.findFirst({
      where: { id: data.clientId, deletedAt: null },
      select: { phone: true, assignedAgentId: true },
    });
    if (!sellerCard) return createResult(400, { error: "Карточка продавца не найдена" });
    if (!canBindClient(req, sellerCard)) {
      return createResult(403, { error: "Этот продавец закреплён за другим агентом" });
    }
    // Выбранная карточка с номером сотрудника (заведена до защиты) — та же дыра,
    // что и ручной ввод ниже: её телефон стал бы ownerContact в обход проверки.
    const staffSeller = await findStaffPhone([sellerCard.phone]);
    if (staffSeller) {
      return createResult(409, { error: staffPhoneError(staffSeller), code: STAFF_PHONE_ERROR_CODE });
    }
    if (!data.ownerContact?.trim() || data.ownerContact.includes("•")) {
      data.ownerContact = sellerCard.phone;
    }
  }

  /**
   * ИМЯ ПРОДАВЦА БОЛЬШЕ НЕ ОБЯЗАТЕЛЬНО ДЛЯ ПРИВЯЗКИ (владелец 09.09.2026).
   *
   * Раньше автопривязка требовала И имени, И телефона, а имя в форме
   * необязательно. Агент вписывал номер, имя оставлял пустым — карточка продавца
   * не заводилась, объект оставался непривязанным, и тревога «продавец без
   * объекта» била по добросовестному человеку. Телефон при этом обязателен всегда
   * (propertyCreateSchema), значит привязать есть по чему.
   *
   * Без имени карточка заводится с подписью-заглушкой того же вида, что и у
   * входящего звонка с неизвестного номера, — её потом поправит агент или ИИ.
   */
  const sellerNameForCard = data.sellerName?.trim() || "Собственник объекта";
  // Номера по одному (ownerContactPhones, 24.12.2026): раньше все цифры поля склеивались в один «номер»,
  // и «93…, 98…» заводил продавца с номером из 18 цифр. Первый — основной, остальные — запасные.
  const ownerPhones = !data.clientId ? ownerContactPhones(data.ownerContact) : [];
  const normalizedSellerPhone = ownerPhones[0] ?? "";
  const sellerPhoneTail = phoneTail(normalizedSellerPhone);
  if (sellerPhoneTail.length === 9) {
    const staffMatch = await findStaffPhone(ownerPhones);
    if (staffMatch) {
      return createResult(409, { error: staffPhoneError(staffMatch), code: STAFF_PHONE_ERROR_CODE });
    }
  }

  // clientId уходит в отдельное поле sellerClientId (имя в Prisma-модели другое) —
  // spread ...rest ниже не должен нести его как есть, Prisma такого аргумента не знает.
  // sellerName — тоже не поле Property, использован только что выше для автосоздания
  // карточки продавца, дальше он Prisma не нужен и должен уйти из ...rest.
  /**
   * ДУБЛИ ПО АДРЕСУ ПРИ СОЗДАНИИ (docs/flow-audit-property-11-09.md #3, риск 4).
   * Раньше ничего не мешало завести один и тот же объект дважды — разные агенты
   * со слов одного продавца, повторный ручной ввод. Ключ — район + нормализованный
   * адрес + этаж + площадь с допуском ±2 м² (округляют по-разному при замере).
   * ?force=true обходит проверку, но только для руководителя (properties.editForeign):
   * «соседний подъезд с тем же названием улицы» — реальный случай, не выдумка.
   */
  /**
   * ГОНКА ПРИ СОЗДАНИИ (аудит надёжности 13.09.2026, находка 3). Проверка дубля
   * ниже раньше была обычным findMany, а create() — отдельным, ничем не
   * связанным вызовом секундами позже: два почти одновременных запроса на один
   * и тот же реальный объект (два агента со слов одного продавца) оба читали
   * «дублей нет» ДО того, как второй из них успевал закоммититься, и оба
   * создавали карточку. Уникального ограничения тут не поставить — «дубль»
   * нечёткий (адрес + допуск ±2 м² по площади), поэтому вместо него —
   * `pg_advisory_xact_lock`: блокировка по ключу район+этаж+адрес, снятая сама
   * при коммите/откате транзакции. Второй запрос с тем же ключом ждёт коммита
   * первого и уже СВОИМ findMany (внутри той же транзакции, после снятия
   * блокировки) видит его свежую строку — гонки между чтением и записью не
   * остаётся. `force=true` (properties.editForeign) по-прежнему обходит только
   * сам ОТКАЗ по дублю, не блокировку: два force-запроса всё равно сериализуются,
   * просто оба проходят проверку.
   */
  const normalizedAddress = data.address ? normalizePropertyAddress(data.address) : "";
  // Вынесено ИЗ транзакции ниже: sellerClientId нужен и ПОСЛЕ неё (закрытие
  // договорённости продавца чуть дальше по файлу), а переменная, объявленная
  // внутри async-колбэка $transaction, наружу не видна (та же ловушка, что и
  // priceActuallyChanged в PATCH — см. комментарий там).
  const { clientId: sellerClientId, sellerName: _sellerName, ...rest } = data;
  let draftAttachment: DraftAttachmentPlan | null = null;
  // Номера собственника — под замком, общим со всеми, кто пишет номер в карточку клиента (26.12.2026, lib/clientPhones.ts).
  let property = await withClientPhones(sellerPhoneTail.length === 9 ? ownerPhones : [], async (tx) => {
    draftAttachment = null;
    // Recheck after slow AI/geocoding, then consume in the same transaction as insertion.
    // A deletion or competing tab can no longer create a second object from this generation.
    const sourceDraft = draftId ? (await lockOwnDraft(tx, req.agent.id), await assertActiveDraft(tx, req.agent.id, { draftId, revision: draftRevision })) : null;
    if (sourceDraft && sourceDraft.revision > 0 && draftRevision === undefined) throw new DraftConflictError(sourceDraft);
    if (req.expectedDraftMedia && (!sourceDraft || draftMediaFingerprint(sourceDraft) !== req.expectedDraftMedia)) {
      throw new DraftConflictError(sourceDraft, "Состав файлов изменился. Проверьте черновик ещё раз");
    }
    if (normalizedAddress) {
      const lockKey = `property-dup:${data.districtId}:${data.floor ?? "null"}:${normalizedAddress}`;
      // $executeRaw, НЕ $queryRaw (проверено прогоном тестов, 13.09.2026):
      // pg_advisory_xact_lock возвращает void, а драйверный адаптер Prisma 7
      // (@prisma/adapter-pg) не умеет десериализовать колонку типа void через
      // $queryRaw — падает `DriverAdapterError: UnsupportedNativeDataType`
      // внутри транзакции, и запрос виснет до таймаута теста (P2010, "Failed to
      // deserialize column of type 'void'"). $executeRaw результат не
      // разбирает вовсе (возвращает только число задетых строк) — это ровно тот
      // случай, для которого он существует: SQL ради побочного эффекта, а не
      // ради значения.
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${lockKey}))`;

      // Потолок выборки внутри транзакции с advisory-lock (22.09.2026, класс
      // «Пагинация») — смысл проверки не меняется, только защита от неограниченного
      // сканирования: один район+этаж реалистично не набирает тысяч активных
      // объектов, и в норме этот предел не задевается. Если задет — проверка на
      // дубль честно проходит только по первым PROPERTY_DUP_SCAN_CAP, а не молча
      // читает всё; аномалия уходит в журнал ошибок, а не тонет в тишине.
      const sameDistrictFloor = await tx.property.findMany({
        where: { deletedAt: null, districtId: data.districtId, floor: data.floor ?? null },
        select: {
          id: true,
          shortId: true,
          title: true,
          address: true,
          areaSqm: true,
          rooms: true,
          totalFloors: true,
          type: true,
          marketType: true,
          ownerContact: true,
        },
        take: PROPERTY_DUP_SCAN_CAP,
      });
      if (sameDistrictFloor.length >= PROPERTY_DUP_SCAN_CAP) {
        void logSystemError(
          "api",
          `Проверка дублей объекта: в районе/этаже больше ${PROPERTY_DUP_SCAN_CAP} активных объектов — сверка прошла по первым ${PROPERTY_DUP_SCAN_CAP}`
        );
      }
      const duplicate = sameDistrictFloor.find(
        (p) =>
          p.address &&
          normalizePropertyAddress(p.address) === normalizedAddress &&
          Math.abs(Number(p.areaSqm) - data.areaSqm) <= 2 &&
          sameFlatParams(p, data)
      );
      if (duplicate && !(req.forceDuplicate && can(req, "properties.editForeign"))) {
        throw new DuplicatePropertyError(duplicate);
      }
    }

    // ПОВТОР ЗАПРОСА БЕЗ АДРЕСА (находка №193). Закрытый объект («только для
    // своих») может не иметь адреса, и проверка выше его пропускает: сетевой
    // повтор или повтор из офлайн-очереди без Idempotency-Key создавал вторую
    // такую же карточку. Ключ повтора — тот же человек, те же параметры и тот же
    // собственник за последние две минуты; блокировка по человеку и собственнику
    // не даёт двум одновременным повторам пройти оба. Руководитель может
    // обойти проверку тем же ?force=true, что и дубль по адресу.
    if (!normalizedAddress) {
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${`property-repeat:${req.agent.id}:${phoneTail(data.ownerContact ?? "")}`}))`;
      const repeat = await tx.property.findFirst({
        where: {
          deletedAt: null,
          createdById: req.agent.id,
          createdAt: { gte: new Date(Date.now() - PROPERTY_REPEAT_WINDOW_MS) },
          canonicalAddress: "",
          type: data.type,
          price: data.price,
          currency: data.currency,
          areaSqm: data.areaSqm,
          rooms: data.rooms ?? null,
          floor: data.floor ?? null,
          ownerContact: data.ownerContact ?? null,
          offSite: data.offSite ?? false,
        },
        select: { id: true, shortId: true, title: true },
        orderBy: { createdAt: "desc" },
      });
      if (repeat && !(req.forceDuplicate && can(req, "properties.editForeign"))) {
        throw new DuplicatePropertyError(repeat);
      }
    }

    let autoSellerClientId: string | null = null;
    /** Живая карточка, найденная по номеру: её удаление «между» проверяем ниже. */
    let liveAutoSellerId: string | null = null;
    if (sellerPhoneTail.length === 9) {
      // Keep the seller and the object in the same transaction as draft confirmation.
      // Номеров в поле может быть до трёх: замки на все уже взяты в начале транзакции.
      const ownerTails = [...new Set(ownerPhones.map(phoneTail).filter((t) => t.length === 9))];
      /**
       * ПРОДАВЕЦ ИЩЕТСЯ ПО КАЖДОМУ НОМЕРУ ПОЛЯ ПО ПОРЯДКУ (ревью #650, п.1): первый новый, а второй — у
       * существующей карточки собственника; поиск только по первому заводил дубль, и объект уходил к нему.
       * Первый нашёлся — берём его карточку, даже если второй у другой: ничего не сливаем.
       */
      let existing: { id: string; assignedAgentId: string | null } | undefined;
      let foundByTail = "";
      for (const tail of ownerTails) {
        const rows = await tx.$queryRaw<{ id: string; assignedAgentId: string | null }[]>`
          SELECT "id", "assignedAgentId" FROM "Client"
          WHERE "deletedAt" IS NULL AND ${clientPhoneTailsMatch([tail])}
            AND right(regexp_replace("phone", '[^0-9]', '', 'g'), 9) = ${tail}
          ORDER BY ("kind" = 'SELLER') DESC, "createdAt" ASC LIMIT 1`;
        existing = rows.at(0);
        if (existing) {
          foundByTail = tail;
          liveAutoSellerId = existing.id;
          break;
        }
      }
      const exact = () => tx.client.findUnique({
        where: { phone: normalizedSellerPhone }, select: { id: true, assignedAgentId: true },
      });
      let card = existing ?? await exact();
      if (!card) {
        // Второй номер поля — запасным у новой карточки, если он ничей (чужой номер к продавцу не пишем).
        const extraOwnerPhones = ownerPhones.length > 1
          ? ownerPhones.slice(1).filter((p) => phoneTail(p) !== sellerPhoneTail)
          : [];
        const takenExtras = extraOwnerPhones.length ? await findPhoneOwners(extraOwnerPhones, { db: tx, limit: 5 }) : [];
        const takenTails = new Set(takenExtras.flatMap((o) => [o.phone, o.whatsappPhone, ...o.extraPhones]).filter((p): p is string => !!p).map(phoneTail));
        await tx.client.createMany({
          data: {
            fullName: sellerNameForCard,
            phone: normalizedSellerPhone,
            extraPhones: extraOwnerPhones.filter((p) => !takenTails.has(phoneTail(p))),
            source: "WALK_IN",
            kind: "SELLER",
            status: "NEW",
            currency: data.currency,
            /**
             * ХОЗЯИН У ЭТОЙ КАРТОЧКИ ИЗВЕСТЕН СРАЗУ — ЭТО ТОТ, КТО ПРИНЁС ОБЪЕКТ.
             *
             * Найдено 12.09.2026 владельцем на живом примере: он завёл объект,
             * вписал продавца на последнем шаге мастера — и через несколько
             * минут этот же продавец вернулся ему окном «Новый клиент ·
             * Принять / Отклонить», с историей «лид назначен утренней волной
             * распределения».
             *
             * Причина была здесь: карточка создавалась со status=NEW и БЕЗ
             * assignedAgentId, то есть выглядела ровно как ничейный лид с
             * улицы. Дальше её штатно подбирала волна разбора
             * (services/leads/reassignment.ts::assignPendingLeads —
             * `where: { assignedAgentId: null, status: { in: ["NEW", ...] } }`)
             * и раздавала агентам.
             *
             * Это не косметика: волна могла отдать продавца ДРУГОМУ агенту, и
             * тот, кто привёл объект, терял собственника своего же объекта.
             *
             * acceptedAt проставляем вместе с агентом: пустой acceptedAt — это
             * и есть признак «лид ждёт, пока его примут» (см.
             * services/leads/assignment.ts), а принимать тут нечего — агент
             * только что вписал этого человека руками.
             */
            assignedAgentId: effectiveIntakeAgentId,
            assignedAt: new Date(),
            acceptedAt: new Date(),
            // Не лид из очереди: окно «первый звонок за 15 минут» (firstCall.ts)
            // его не касается — 22.09.2026 крон отобрал так продавца у Нозы.
            assignReason: SELF_CREATED_ASSIGN_REASON,
          },
          skipDuplicates: true,
        });
        card = await exact();
        if (!card) throw new Error("Seller card was not created");
      }
      if (card.assignedAgentId && card.assignedAgentId !== effectiveIntakeAgentId && !canBindClient(req, card)) {
        throw new PropertySellerAccessError("Этот номер у клиента другого агента — объект к нему не привязать");
      }
      if (foundByTail && foundByTail !== sellerPhoneTail) {
        // Продавец найден по второму номеру: первый (и прочие ничьи) — его запасными, чтобы входящий звонок с него
        // узнал человека (ревью #650, п.5). Основной номер карточки не меняем; чужие номера не пишем.
        const others = ownerPhones.filter((p) => phoneTail(p) !== foundByTail);
        await addFreeExtraPhones(tx, card.id, others);
      }
      autoSellerClientId = card.id;
    }

    /**
     * ПРОДАВЕЦ ЕЩЁ НЕ В КОРЗИНЕ — ПОД ЗАМКОМ ЕГО КАРТОЧКИ (26.12.2026). Удаление клиента проверяет «нет объектов в
     * работе» под тем же замком (lib/trashClient.ts): без него объект, заведённый в эту секунду, оставался без
     * собственника. Карточку, которая и так лежала в Корзине с этим номером, не трогаем — как раньше.
     */
    const liveSellerId = sellerClientId ?? liveAutoSellerId;
    if (liveSellerId) {
      const [seller] = await tx.$queryRaw<{ deletedAt: Date | null }[]>`SELECT "deletedAt" FROM "Client" WHERE "id" = ${liveSellerId} FOR UPDATE`;
      if (!seller || seller.deletedAt) throw new PropertySellerAccessError("Карточку продавца только что удалили. Обновите страницу и выберите продавца заново", 409);
    }

    // контакт собственника — сразу во вторую сетку маски номеров (группа, подписи, бот).
    addKnownOwnerPhone(data.ownerContact ?? null);
    const createdProperty = await tx.property.create({
      data: {
        ...rest,
        title,
        // Заведён мастером CRM или Шабнам: догоняющий проход автоозвучки трогает только такие (12.11.2026).
        createdInCrmWizard: true,
        // Канонный адрес — считается один раз при сохранении (см. комментарий у
        // normalizePropertyAddress) и используется точным равенством в проверке
        // «этот адрес уже заведён» на шаге «Где» (routes/properties/duplicateCheck.ts).
        canonicalAddress: normalizedAddress,
        sellerClientId: sellerClientId ?? autoSellerClientId ?? null,
        ...seoForCreate,
        reelsCaption,
        // НОВЫЙ ОБЪЕКТ НЕ В ПРОДАЖЕ (решение владельца 02.08.2026). Он входит в
        // конвейер подготовки: проверка карточки → фото → видео → монтаж. Последний
        // этап — монтажёр публикует видео-обзор в Instagram и вставляет ссылку в
        // карточку; только после этого объект выходит в продажу.
        //
        // ИСКЛЮЧЕНИЕ — НЕСАЙТОВЫЙ ОБЪЕКТ (offSite, решение владельца 18.08.2026,
        // docs/plan-18-08-private-listings-and-video.md §1). Он никогда не идёт на сайт
        // и не проходит модерацию видео с монтажом — сам конвейер существует ради
        // публикации, а публикации не будет.
        //
        // НО ФОТОГРАФИИ ЕМУ ВСЁ РАВНО НУЖНЫ (владелец 09.09.2026). Раньше такой объект
        // создавался сразу в AVAILABLE и мог стоять «в продаже» с нулём снимков: пока
        // подбор его не видел, это было терпимо — нашёл бы его только тот агент,
        // который сам же и завёл. Теперь подбор его предлагает (lib/propertyMatchFilter.ts),
        // и без этого шага он начал бы рассылать пустые карточки в ту же секунду, как
        // их заводят. Поэтому offSite проходит ОДИН этап конвейера — «ожидает фото», —
        // и выходит в продажу сам, как только снимков станет шесть
        // (routes/properties/photos.ts). Модерация, видео и монтаж его по-прежнему
        // не касаются.
        //
        // Форма создания статус не спрашивает вовсе (его нет в propertyCreateSchema),
        // поэтому других исключений здесь нет и быть не может. Перенос старых
        // объявлений идёт мимо этого маршрута — прямой записью в базу, где умолчание
        // колонки AVAILABLE.
        //
        // НАХОДКА 12.09.2026 (сквозной тест добавления объекта на проде): здесь стояло
        // безусловное PENDING_REVIEW для сайтового объекта, хотя фотографии в этот
        // момент ещё физически не существуют — они приезжают из черновика ЧЕРЕЗ
        // attachDraftToProperty НИЖЕ, уже после этой записи (см. draftId). На проде
        // это давало два объекта с нулём фото в очереди проверки маркетинга,
        // просроченных на 7 и 17 дней, а стадия «Ждут фото» показывала 0 — смотреть
        // там было нечего, хотя объекты без единого снимка реально существовали.
        // Здесь фотографий заведомо ещё нет ни у offSite, ни у обычного объекта —
        // ставим AWAITING_PHOTOS всегда. Обычный объект (не offSite) переводится в
        // PENDING_REVIEW сразу после переноса файлов черновика, КОГДА уже известно,
        // сколько снимков реально доехало (см. блок attachDraftToProperty ниже).
        status: "AWAITING_PHOTOS",
        offSite: data.offSite ?? false,
        // Риелтор (assignedAgentId) при создании НЕ назначается — он появится
        // автоматически в момент сделки (агент клиента, выбравшего объект).
        // Интейк-агента рядовой агент не выбирает — им становится он сам.
        intakeAgentId: isAgentRole ? req.agent.id : data.intakeAgentId!,
        createdById: req.agent.id,
        // geocodedAt — отметка АВТОГЕОКОДЕРА, а не «когда появились координаты»:
        // ручной пин обязан оставлять её пустой, иначе фоновый джоб его затрёт
        // (см. jobs/geocode.ts, условие OR: [{ lat: null }, { geocodedAt: { not: null } }]).
        //
        // Раньше здесь было исключение: адрес, достроенный сервером ПО ТОЧКЕ,
        // ставил отметку «не человек» на саму точку (23.09.2026, пункт 11 Nur:
        // «точка на карте сбивается»). Достроен адрес, а точку поставил агент, и
        // первая же загрузка фото после создания (routes/properties/photos.ts)
        // переносила её на координаты из снимка: условие там то же, что у
        // джоба. Точка из запроса всегда принадлежит человеку.
        ...(hasManualCoords ? { geocodedAt: null } : {}),
      },
      include: { district: true, photos: true },
    });
    if (sourceDraft) draftAttachment = await attachDraftRows(tx, sourceDraft, createdProperty, req.agent.id, coverUploadKey);
    await scheduleManualOwnerVerification(tx, createdProperty.id, req.agent.id);
    return createdProperty;
  });

  /**
   * ПОДВАЛ ПОДПИСИ — ПОСЛЕ СОЗДАНИЯ, А НЕ ДО (23.09.2026). Номер объекта
   * присваивает база, и до этой строки его не существует: подпись собрана выше
   * без него. Дописываем подвал одним обновлением — генерацию не повторяем, у
   * неё платный вызов модели.
   */
  const captionWithFooter = withPostFooter(property.reelsCaption ?? "", property.shortId);
  property = await prisma.property.update({
    where: { id: property.id },
    data: { reelsCaption: captionWithFooter },
    include: { district: true, photos: true },
  });

  /**
   * КТО ЗАВЁЛ КАРТОЧКУ — В ЖУРНАЛ ДЕЙСТВИЙ (12.09.2026). Раньше здесь записи не
   * было, хотя правка, удаление и восстановление объекта её пишут. Автор
   * восстанавливался только по полям самой карточки (`createdById`/`createdAt`),
   * а они исчезают вместе с ней: после удаления навсегда в журнале оставалась
   * запись «удалил такой-то», и ни одной — «завёл такой-то». Журнал обязан
   * переживать сущность, иначе спор о том, чей это был объект, разбирать нечем.
   */
  // «Добавьте объект по заявке…» (lib/dealStalePipeline.ts) — повод исчез, у
  // продавца появился объект (21.09.2026, lib/autoTasks.ts).
  if (property.sellerClientId) {
    void closeAutoTasks(property.sellerClientId, ["deal_stale_seller_add_property"]).catch((err) =>
      console.error("[объект] автозакрытие «добавьте объект»:", err instanceof Error ? err.message : err)
    );
  }

  logAgentAudit(req.agent.id, "PROPERTY_CREATED", "Property", property.id, {
    ...(req.source ? { source: req.source } : {}),
    shortId: property.shortId,
    title: property.title,
    address: property.address,
    status: property.status,
    offSite: property.offSite,
    intakeAgentId: property.intakeAgentId,
  });

  // Реестр строек — СРАЗУ после создания, до любых веток ответа (25.11.2026): раньше вызов стоял в самом конце, после
  // раннего выхода «объект в конвейере», и новый объект почти никогда не сверялся с реестром при создании.
  // Выбор сотрудника в поле «Застройщик и разрешение» — той же дверью (25.11.2026); без выбора — автосвязь.
  // Явный выбор ждём: карточка, которую мастер откроет сразу, должна его уже показать. Без выбора — фоном, как раньше.
  const registryActor = { agentId: req.agent.id, can: (permission: PermissionId) => can({ agent: req.agent }, permission) };
  const registryError = parsedDraftRef.data.registry
    ? registryChoiceError(await applyRegistryChoice(property.id, parsedDraftRef.data.registry, registryActor))
    : null;
  if (!parsedDraftRef.data.registry) void applyRegistryChoice(property.id, undefined, registryActor);
  // Выбор не сохранился — объект создан, а сотрудник видит «повторите» (ревью PR #441): поле в ответе создания.
  const registryNote = registryError ? { registryError } : {};

  /**
   * ФАЙЛЫ ЧЕРНОВИКА ПЕРЕЕЗЖАЮТ В КАРТОЧКУ (11.09.2026). Снимки и ролики агент
   * отдал ещё на первом шаге мастера, пока заполнял остальные, — они уже лежат на
   * диске в готовом виде, и переезд создаёт только строки (см.
   * routes/properties/draftAttach.ts). Черновик после этого удаляется той же
   * транзакцией: оставить его значило бы предложить агенту при следующем заходе
   * «продолжить» с уже перенесёнными файлами и залить их второй раз.
   *
   * Ответ отдаём с актуальным списком фотографий: без этого карточка открывалась
   * бы пустой ровно до следующего обновления, хотя снимки уже на месте.
   */
  /**
   * ЧЕСТНЫЙ ОТЧЁТ О ФАЙЛАХ МАСТЕРА (07.10.2026): сколько файлов доехало и сколько
   * нет. Клиент показывает «не дошло N файлов — добавьте в карточке» вместо
   * молчаливого успеха. Поле необязательное и только прибавляется к прежнему
   * ответу — старые клиенты его просто не читают. Есть только когда пришёл draftId.
   */
  let mediaReport: {
    attached: { photos: number; videos: number };
    skipped: { photos: number; videos: number };
    error?: string;
  } | null = null;
  if (draftId) {
    const attached = await finishDraftAttachment(draftAttachment!, property, req.agent.id);
    mediaReport = {
      attached: { photos: attached.photos, videos: attached.videos },
      skipped: { photos: attached.skippedPhotos, videos: attached.skippedVideos },
      ...(attached.reason === "error" || attached.reason === "not-found" || attached.reason === "foreign"
        ? {
            error:
              attached.reason === "error"
                ? "Файлы из мастера не удалось перенести — добавьте их в карточке объекта"
                : "Черновик с файлами не найден — добавьте фото и видео в карточке объекта",
          }
        : {}),
    };
    if (attached.photos > 0) {
      property.photos = await prisma.propertyPhoto.findMany({
        where: { propertyId: property.id },
        orderBy: { order: "asc" },
      });
      /**
       * СТАТУС ПО ФАКТУ, А НЕ ПО НАМЕРЕНИЮ (находка 12.09.2026, см. комментарий у
       * status при create() выше). Ровно здесь, а не раньше — потому что раньше
       * фотографий из черновика ещё нет ни строкой: они появляются только что,
       * переездом файлов (attachDraftToProperty). Отдельным update, а не в той же
       * транзакции — сам переезд уже закоммитился своей транзакцией (и никогда не
       * бросает, см. комментарий в draftAttach.ts), досчитывать статус можно и
       * нужно только после того, как переезд подтверждён.
       */
      if (property.status === "AWAITING_PHOTOS" && property.photos.length >= MIN_PROPERTY_PHOTOS) {
        const next = await advanceAfterPhotos({ id: property.id, offSite: property.offSite });
        if (next) property.status = next;
      }
    }
  }

  // Ручной выбор точнее автоугадывания — при нём фоновый геокодер не трогаем.
  // Закрытый объект без адреса (см. геоблок выше) форвард-геокодировать нечем —
  // координат ждать неоткуда, пропускаем без ошибки. Район не обязателен
  // (24.09.2026): задание ищет по адресу и само дописывает район в пустое поле.
  if (!hasManualCoords && property.address) {
    geocodeInBackground(property.id);
  }
  // СЕМАНТИЧЕСКИЙ ВЕКТОР — фоново, не блокируя ответ на создание карточки (та же
  // философия, что у geocodeInBackground выше). embedAndSaveProperty никогда не
  // бросает: отказ Gemini не должен ронять создание объекта.
  void embedAndSaveProperty(property.id);
  /* Здесь закрывалась договорённость «Объект принят» — механизм обязательных
     окон удалён 13.09.2026, закрывать нечего. Сама привязка объекта к продавцу
     (sellerClientId) выше не изменилась. */
  // Royal Score: «Объект добавлен» — таблица владельца, п. 18. intakeAgentId уже
  // обязателен на этой ветке (проверка выше), sourceId = id объекта защищает от
  // повторного начисления, если создание вызовут второй раз с тем же id (не бывает
  // в норме, но правило Fair Play «одно действие — одни баллы» безусловное).
  {
    const points = await loadEventPoints();
    recordScoreEvent({
      agentId: property.intakeAgentId!,
      kind: "property_added",
      delta: points.property_added,
      reason: `Объект добавлен: ${property.title}`,
      sourceId: property.id,
    });
  }
  // Новый объект всегда попадает на проверку маркетинга/директора/админа — то есть
  // всем с правом properties.moderate (то же право, что даёт кнопку «Одобрить»).
  // Раньше об этом никто не узнавал, пока не заглянет в список сам.
  if (property.status === "PENDING_REVIEW") {
    void notifyPendingReview(property.id, property.shortId, property.title).catch((err) =>
      console.error("[push] новый объект на проверку:", err)
    );
  }
  // Несайтовый объект создаётся сразу в AVAILABLE, минуя конвейер (см. status выше) —
  // единственное место создания, где карточка может стать AVAILABLE в этот же запрос.
  if (property.status === "AVAILABLE") {
    void notifyWaitingBuyersOfNewProperty(property).catch((err) =>
      console.error("[автоподбор] новый объект создан сразу в продаже:", err instanceof Error ? err.message : err)
    );
  }

  // Озвучка ролика: сразу ставится в очередь, агенту придёт на одобрение (lib/narrationAutoFlow.ts).
  // Под рубильником autoGenerate; ошибка не роняет создание объекта.
  void startNarrationForNewProperty(property.id, req.agent.id, parsedDraftRef.data.narration, req.source === "telegram" ? "TELEGRAM" : "CRM");
  // Текст агента не принят (доллары и т.п., ревью 21.11): мастеру — честно и сразу, в ответе сохранения.
  const narrationTextRejected = await wizardNarrationTextRejection(parsedDraftRef.data.narration, { price: Number(property.price), currency: property.currency });
  const narrationNote = narrationTextRejected ? { narrationTextRejected } : {};

  // Автопубликации у объекта в конвейере нет: пока не сняли видео, публиковать
  // нечего, и попытка кончилась бы отказом сайта на каждом созданном объекте.
  //
  // НЕСАЙТОВЫЙ ОБЪЕКТ (offSite) СЮДА НЕ ПОПАДАЕТ НИКОГДА — тот же инвариант, что и
  // в bulk-sync/siteSync.ts: он выходит в AVAILABLE в обход конвейера (см. выше), но
  // это не значит «готов к публикации», это значит «публикации не будет вовсе».
  if (property.status !== "AVAILABLE" || property.offSite) {
    publishPropertyUpdated({ propertyId: property.id, agentId: property.assignedAgentId, stage: property.status, actorId: req.agent.id });
    return createResult(201, { ...presentProperty(property, req), ...(mediaReport ? { media: mediaReport } : {}), ...narrationNote, ...registryNote });
  }

  // Автопубликация сразу при создании — по решению директора. Best-effort и молча:
  // у свежесозданного объекта обычно ещё нет фото (их грузят отдельным запросом
  // следом) или цена/валюта не финализирована — syncPropertiesToSite сам откажет
  // публикацию в таком случае (см. проверки там), это ожидаемо, а не ошибка.
  // Агент просто нажмёт «Опубликовать» вручную позже, когда объект будет готов.
  void syncPropertiesToSite([property], "publish")
    .catch((err) => console.error(`[siteSync] Автопубликация объекта ${property.id}:`, err instanceof Error ? err.message : err));
  publishPropertyUpdated({ propertyId: property.id, agentId: property.assignedAgentId, stage: property.status, actorId: req.agent.id });
  return createResult(201, { ...presentProperty(property, req), ...(mediaReport ? { media: mediaReport } : {}), ...narrationNote, ...registryNote });
}

crudRouter.post("/", requireAuth, async (req, res) => {
  const result = await createProperty({ agent: req.agent!, body: req.body, forceDuplicate: req.query.force === "true" });
  return res.status(result.status).json(result.body);
});

crudRouter.patch("/:id", requireAuth, async (req, res) => {
  const removal = propertyRemovalSchema.safeParse(req.body);
  if (!removal.success) return res.status(400).json({ error: removal.error.issues[0]?.message ?? "Неверная причина снятия" });
  const registryChoice = registryChoiceBodySchema.safeParse(req.body ?? {});
  if (!registryChoice.success) return res.status(400).json({ error: "Неверные данные", details: registryChoice.error.flatten() });
  const existing = await prisma.property.findUnique({ where: { id: req.params.id } });
  if (!existing || existing.deletedAt) return res.status(404).json({ error: "Объект не найден" });
  if (!canManageProperty(req, existing)) {
    return res.status(403).json({ error: "Недостаточно прав" });
  }
  // Номер собственника, который не меняли, заново не проверяется (lib/unchangedPhoneFields.ts, 24.12.2026) —
  // сравнение после проверки доступа, чтобы ответ чужому не выдавал, совпал ли номер с сохранённым.
  const parsed = propertyUpdateSchema.safeParse(dropUnchangedPhoneFields(req.body, existing, ["ownerContact"]));
  if (!parsed.success) {
    return res.status(400).json({ error: "Неверные данные", details: parsed.error.flatten() });
  }
  // «[текст скрыт] + балкон» — не эхо, а правка поверх маски: исходный текст пропал бы. Ровно «[текст скрыт]» —
  // эхо формы, его ниже просто отбрасываем. Неизменённое поле (уже лежит в базе с «•••») — не правка.
  const maskedField = maskedTextField(parsed.data as Record<string, unknown>, existing as unknown as Record<string, unknown>);
  if (maskedField) return res.status(400).json({ error: MASKED_TEXT_ERROR, field: maskedField, code: "MASKED_TEXT" });
  // Поля, которых у типа нет (этаж у дома, «новостройка» у участка), не
  // сохраняются, а при смене типа очищаются (владелец 08.10.2026,
  // packages/shared/src/propertyTypeFields.ts).
  parsed.data = normalizePropertyPatchForType(parsed.data, existing);
  // Этаж не выше этажности — сверяем с тем, что уже лежит в карточке: правка
  // одного этажа без этажности иначе прошла бы мимо проверки схемы.
  const floorError = propertyFieldShown(parsed.data.type ?? existing.type, "floor") && floorRuleError(
    parsed.data.floor !== undefined ? parsed.data.floor : existing.floor,
    parsed.data.totalFloors !== undefined ? parsed.data.totalFloors : existing.totalFloors
  );
  if (floorError) {
    return res.status(400).json({ error: floorError, details: { formErrors: [], fieldErrors: { floor: [floorError] } } });
  }

  /**
   * ЧТО РЕАЛЬНО МЕНЯЕТСЯ (23.09.2026). Форма шлёт карточку целиком, поэтому и
   * замок, и хронология, и платный пересчёт SEO смотрят на этот список, а не на
   * «поле пришло в запросе». version — служебное поле запроса, не колонка.
   * clientId — тоже не колонка (см. ниже, где он снимается), иначе он попадал
   * бы в список «изменилось» и включал замок монтажа на пустом месте.
   */
  const changedFields = changedPropertyFields(
    Object.fromEntries(Object.entries(parsed.data).filter(([k]) => k !== "version" && k !== "clientId" && k !== "recalcDealCurrency")),
    existing as unknown as Record<string, unknown>
  );

  // МАРКЕТИНГ И МОНТАЖЁР РАБОТАЮТ С МАТЕРИАЛАМИ, НЕ С ЦЕНОЙ (аудит прав М9/Д3,
  // владелец 16.11.2026). Право «правка чужих карточек» им нужно для фото, видео и
  // описания; цену, валюту и контакт собственника чужого объекта они меняют только
  // заявкой через агента или руководство.
  // Контакт собственника сюда не входит: скрытый от них контакт форма шлёт как null, и сервер
  // отбрасывает его ниже (stripOwnerContact), так что маркетолог не может его изменить.
  if (
    (req.agent!.role === "MARKETING" || req.agent!.role === "EDITOR") &&
    !ownsProperty(req.agent!.id, existing) &&
    changedFields.some((f) => f === "price" || f === "currency" || f === "soldPrice")
  ) {
    return res.status(403).json({ error: "Цену и контакт собственника меняет агент объекта или руководитель" });
  }

  // ЦЕНА ПРОДАННОГО ОБЪЕКТА — ТОЛЬКО РУКОВОДСТВУ (глубокая проверка 02.10.2026,
  // D12). Выгрузка бухгалтерии (routes/expenses.ts) берёт soldPrice ?? price и
  // валюту объекта: агент, поправивший их после закрытия сделки, менял сумму в
  // отчёте, а сделка оставалась прежней. Правка руководителя попадает в журнал
  // изменений карточки тем же путём, что и остальные поля.
  if (
    existing.status === "SOLD" &&
    changedFields.some((f) => f === "soldPrice" || f === "currency" || f === "price") &&
    !can(req, "properties.editForeign")
  ) {
    return res.status(403).json({ error: "Цену и валюту проданного объекта исправляет руководитель" });
  }

  // Резерв = открытая сделка: цена объекта — запасная база комиссии и цена продажи при автопродаже,
  // поэтому её меняет руководство (ревью 03.11.2026), даже когда замок публикации для хозяина снят.
  if (
    existing.status === "RESERVED" &&
    changedFields.some((f) => f === "price" || f === "currency") &&
    !can(req, "properties.editForeign")
  ) {
    return res.status(403).json({ error: "Цену объекта в резерве меняет руководитель" });
  }

  // ЗАМОК ПОСЛЕ ПУБЛИКАЦИИ (владелец 07.10.2026, правило — @royal-home/shared
  // propertyEditLocked): агент не меняет опубликованный объект, кроме статуса
  // (зарезервирован / продан / снят) — остальное через заявку директору или
  // админу. На проверке и на монтаже правка открыта, а монтажёр и модератор
  // получают уведомление «было → стало» (lib/propertyEditNotify.ts ниже).
  // Цена и валюта СВОЕГО объекта замком не держатся (владелец 03.11.2026); проданный — выше, руководству.
  const lockedFields = ownsProperty(req.agent!.id, existing)
    ? changedFields.filter((f) => !OWNER_OPEN_AFTER_PUBLISH_FIELDS.includes(f))
    : changedFields;
  if (lockedFields.some((f) => !(PROPERTY_FIELDS_OPEN_AFTER_PUBLISH as readonly string[]).includes(f))) {
    const lock = propertyEditLockBody(req, existing);
    if (lock) return res.status(409).json(lock);
  }

  /**
   * ДО ОДОБРЕНИЯ ССЫЛКУ НА РОЛИК АГЕНТ НЕ ВСТАВЛЯЕТ (23.09.2026, аудит к
   * стабильной версии, правило — @royal-home/shared agentReelLinkClosed).
   * Ссылка — пропуск в продажу (blockersForSale ниже): агент вписывал любую
   * ссылку на проверке или на этапе фото и уводил объект в продажу мимо
   * монтажа. С «Ждём видео» ссылку вставляет сам агент, как и было.
   */
  if (
    changedFields.includes("instagramUrl") &&
    agentReelLinkClosed(existing.status, can(req, "properties.editForeign") || can(req, "properties.moderate"))
  ) {
    return res.status(403).json({
      error: "Ссылку на ролик можно вставить после одобрения объекта.",
    });
  }

  /**
   * СМЕНА СТАТУСА ВРУЧНУЮ — ОДНА ДВЕРЬ С ПОМОЩНИКОМ И ЗАЯВКАМИ (17.11.2026,
   * lib/propertyStatusChange.ts, тот же порядок и те же тексты, что жили здесь):
   *  1. открытая сделка (SOLD/WITHDRAWN, резерв → в продаже), переходы, которых нет ни в
   *     одной таблице (находка №182), «Резерв»/«Продано» ставит сделка;
   *  2. КОНВЕЙЕР ДВИГАЕТ МАРКЕТИНГ (дыра 16.08.2026): шаг вне PROPERTY_AGENT_TRANSITIONS
   *     без properties.moderate — 403. Проверяется ЯВНЫЙ статус из запроса: автовозврат по
   *     видео и автопубликация из монтажа ниже — решения сервера;
   *  3. выход в продажу из подготовки или из «Снято» — только готовым (фото и ссылка на
   *     ролик; ссылку форма может менять в этом же запросе — передаём её);
   *  4. обратный переход из SOLD при закрытой сделке запрещён.
   */
  if (parsed.data.status !== undefined) {
    const block = await propertyStatusChangeBlock(existing, parsed.data.status, {
      canModerate: can(req, "properties.moderate"),
      instagramUrl: parsed.data.instagramUrl !== undefined ? parsed.data.instagramUrl : existing.instagramUrl,
    });
    if (block) return res.status(block.status).json({ error: block.error });
  }

  /**
   * clientId — поле ТОЛЬКО создания (ночная проверка 24.09.2026): в POST выше связь
   * с карточкой продавца уходит в колонку sellerClientId, а колонки clientId у
   * Property нет. propertyUpdateSchema наследует поле из propertyBaseSchema, и
   * PATCH с clientId в теле доезжал до Prisma как есть — 500 вместо ответа.
   * Снимаем его здесь, там же, где ниже снимается version; на связь с продавцом
   * PATCH никогда не влиял, так что поведение не меняется — только код ответа.
   */
  const { clientId: _sellerClientId, recalcDealCurrency, ...data } = parsed.data;

  // Скрытый номер владельца форма получает пустым и шлёт обратно `null` — правка
  // этажа стирала номер собственника у того, кому он не показан (аудит 23.09.2026,
  // №31). Кому номер скрыт, тот его и не меняет: поле отбрасывается целиком.
  if (data.ownerContact !== undefined && stripOwnerContact(existing, can(req, "properties.viewOwners")).ownerContactHidden) {
    delete data.ownerContact;
  }
  // Свободный текст с номером такой зритель получил «[текст скрыт]» (lib/ownerContact.ts,
  // hidePropertyFreeText); форма шлёт его обратно — это не правка, исходный текст не трогаем.
  for (const key of PROPERTY_FREE_TEXT_FIELDS) {
    if (isHiddenTextEcho((data as Record<string, unknown>)[key])) delete (data as Record<string, unknown>)[key];
  }

  const newOwnerPhones = data.ownerContact?.trim() ? ownerContactPhones(data.ownerContact) : [];
  if (newOwnerPhones.length && phoneTail(newOwnerPhones[0]) !== phoneTail(ownerContactPhones(existing.ownerContact)[0] ?? existing.ownerContact ?? "")) {
    // Тот же запрет, что и на создании (см. lib/staffPhoneGuard.ts) — объекты
    // №41/№44 на проде получили номер сотрудника в контакт владельца именно
    // правкой, а не только при заведении объекта. Неизменённый контакт не
    // проверяем: форма шлёт ownerContact всегда, и те же №41/№44 иначе нельзя
    // было бы поправить ни в одном поле.
    const staffMatch = await findStaffPhone(newOwnerPhones);
    if (staffMatch) {
      return res.status(409).json({ error: staffPhoneError(staffMatch), code: STAFF_PHONE_ERROR_CODE });
    }
  }

  // Новый номер собственника — карточка продавца следует за ним (24.09.2026,
  // lib/propertyOwnerRelink.ts): имя и номер в «Кто ведёт объект» от одного человека.
  const ownerPhonePlan: OwnerPhonePlan = data.ownerContact?.trim()
    ? await planOwnerPhoneChange(req, existing, data.ownerContact)
    : { kind: "none" };
  if (ownerPhonePlan.kind === "error") {
    return res.status(ownerPhonePlan.status).json({ error: ownerPhonePlan.error });
  }

  /**
   * КТО ПРИНЯЛ ОБЪЕКТ — МЕНЯЕТ ТОЛЬКО РУКОВОДСТВО.
   *
   * Схема правки собрана как «create.partial()», поэтому в неё попал и intakeAgentId,
   * а проверок на него не было ни одной. Отчёт по агентам считает долю за приём
   * объекта по ЖИВОМУ полю карточки: агенту, закрывшему сделку (он становится
   * ответственным и потому проходит canManageProperty), достаточно было прислать
   * PATCH с собственным id — и доля за приём перетекала к нему с коллеги, без следа
   * и без отказа. Молча игнорировать поле честнее, чем отвергать всю правку: форма
   * шлёт карточку целиком, и агент, поправивший этаж, не виноват.
   */
  // С 02.10.2026 (владелец, «да, по советам») — editForeign мало: маркетинг и
  // монтажёр правят чужие карточки, но приёмщика и ведущего не меняют. См.
  // canReassignPropertyAgents. Поле так же молча игнорируется.
  if (data.intakeAgentId !== undefined && data.intakeAgentId !== existing.intakeAgentId) {
    if (!canReassignPropertyAgents(req)) {
      delete data.intakeAgentId;
    } else {
      // Дыра 11.09.2026 (Пачка 1 п.9): значение, присланное руководителем, не
      // проверялось вовсе — карточка могла закрепить ответственным уволенного.
      const error = data.intakeAgentId ? await assignableAgentError(data.intakeAgentId) : null;
      if (error) return res.status(400).json({ error });
      logAudit(req, "PROPERTY_INTAKE_CHANGED", "Property", existing.id, {
        was: existing.intakeAgentId,
        becomes: data.intakeAgentId,
      });
    }
  }

  /**
   * КТО ВЕДЁТ СДЕЛКУ (assignedAgentId) — МЕНЯЕТ ТОЛЬКО РУКОВОДСТВО (дыра
   * 11.09.2026, Пачка 1 п.8 — доп. к обследованию 11.09: «любой агент с
   * доступом к объекту может PATCH {assignedAgentId: <себя>} и перехватить
   * «ведёт сделку»).
   *
   * Раньше это резал отдельный ранний гейт (`canAccessAssignedProperty(req,
   * parsed.data.assignedAgentId ?? existing.assignedAgentId ?? req.agent!.id)`),
   * но он сверял право доступа с НОВЫМ значением поля: агент с доступом к
   * объекту (интейкер/риелтор/создатель — их пускает canManageProperty выше)
   * присылал PATCH `{assignedAgentId: <себя>}`, `req.agent.id` совпадал с
   * ПРИСЫЛАЕМЫМ значением — проверка проходила сама на себя, и самоназначение
   * не отличалось от смены поля на чьё угодно другое. Симметрично intakeAgentId
   * выше: без `properties.editForeign` поле молча игнорируется (форма шлёт
   * карточку целиком, агент, поправивший этаж, не виноват), самоназначение
   * запрещено так же, как и назначение коллеги.
   */
  if (data.assignedAgentId !== undefined && data.assignedAgentId !== existing.assignedAgentId) {
    if (!canReassignPropertyAgents(req)) {
      delete data.assignedAgentId;
    } else if (data.assignedAgentId) {
      // Дыра 11.09.2026 (Пачка 1 п.9): та же проверка, что у intakeAgentId выше —
      // риелтором сделки не может стать уволенный, замороженный или не-агент.
      const error = await assignableAgentError(data.assignedAgentId);
      if (error) return res.status(400).json({ error });
    }
  }

  // АВТОВОЗВРАТ «ВИДЕО» ЖИВЁТ НЕ ЗДЕСЬ (владелец 17.08.2026). Раньше объект
  // возвращала на проверку вставка ссылки на Instagram — но на этапе «Ждём видео»
  // ждут не ссылку, а новые сырые ролики агента; ссылку делает монтажёр двумя
  // этапами позже. Теперь возврат привязан к самой загрузке видео
  // (lib/propertyPipeline.ts::revertToReviewAfterVideoUpload), симметрично фото.

  /**
   * АВТОПУБЛИКАЦИЯ ИЗ МОНТАЖА (решение владельца 05.08.2026): монтажёр вписывает
   * ссылку на Reels впервые (объект в EDITING), а фото и видео уже одобрены маркетингом —
   * объект выходит в продажу САМ, без отдельного нажатия «Готово». Проверяем
   * только когда статус в запросе не задан явно — ручной выбор статуса
   * руководителем через этот же PATCH не подменяем своим решением.
   */
  const autoPublishFromEditing =
    existing.status === "EDITING" &&
    data.status === undefined &&
    data.instagramUrl !== undefined &&
    data.instagramUrl !== null &&
    data.instagramUrl.trim().length > 0;
  let willAutoPublish = false;
  if (autoPublishFromEditing) {
    const photoCount = await prisma.propertyPhoto.count({ where: { propertyId: existing.id } });
    const blockers = blockersForSale({ instagramUrl: data.instagramUrl!, photoCount });
    if (blockers.length === 0) {
      data.status = "AVAILABLE";
      willAutoPublish = true;
    }
  }
  // ЯВНЫЙ ВЫБОР «В ПРОДАЖЕ» ИЗ МОНТАЖА — ТОТ ЖЕ ПУТЬ, ЧТО «ГОТОВО» (глубокая
  // проверка 02.10.2026, D7). Таблица агента разрешает EDITING → AVAILABLE
  // списком, готовность (ссылка на Reels, фото) проверена выше — но без этой
  // строки объект выходил в продажу мимо publishAfterEditingComplete: ни
  // записи «вышел из монтажа» (на ней стоят повторные показы и отчёт
  // маркетинга), ни пуша «опубликован», ни сайта, а место монтажёра оставалось
  // занятым этим объектом.
  if (!willAutoPublish && existing.status === "EDITING" && data.status === "AVAILABLE") {
    willAutoPublish = true;
  }

  // null — очистка точки (№184): новой точкой не считается, по ней район не ищем.
  const hasManualCoords = data.lat != null && data.lng != null;
  // Тот же разбор, что и при создании (lib/propertyDistrict.ts): правка адреса или
  // точки обязана переставить район, иначе ошибка живёт ровно столько, сколько живёт
  // карточка.
  //
  // НО ТОЛЬКО ПРАВКА АДРЕСА ИЛИ ТОЧКИ (24.09.2026). Раньше разбор шёл на КАЖДЫЙ
  // PATCH по сохранённой точке: агент правил цену — и район, выбранный им руками,
  // молча переставлялся по старой точке. А при смене адреса без новой точки
  // спрашивали ту же старую точку — геокод прежнего адреса, — и район уезжал
  // туда, откуда объект «переехал». Теперь:
  //   — прислана НОВАЯ точка (форма шлёт карточку целиком, так что прежние
  //     координаты новой точкой не считаются) — район по ней и по адресу;
  //   — сменился адрес без новой точки — только по адресу: старая точка устарела;
  //   — района нет вовсе — по тому, что есть (точка, иначе адрес);
  //   — иначе карту не спрашиваем: выбор человека остаётся.
  const coordsChanged =
    hasManualCoords &&
    (existing.lat == null || existing.lng == null || Number(existing.lat) !== data.lat || Number(existing.lng) !== data.lng);
  const addressTextChanged = data.address !== undefined && data.address !== existing.address;
  // Точка — геокод прежнего адреса, новой не прислали: см. запись ниже.
  const clearStalePoint = addressTextChanged && !hasManualCoords && existing.geocodedAt != null && existing.lat != null;
  const districtEmpty = !(data.districtId ?? existing.districtId);
  const effAddress = data.address !== undefined ? data.address : existing.address;
  const mapDistrictPatch = coordsChanged
    ? await districtFromMap({ lat: data.lat, lng: data.lng, address: effAddress })
    : addressTextChanged
      ? await districtFromMap({ address: effAddress })
      : districtEmpty
        ? await districtFromMap({
            lat: existing.lat != null ? Number(existing.lat) : null,
            lng: existing.lng != null ? Number(existing.lng) : null,
            address: effAddress,
          })
        : null;
  if (mapDistrictPatch && mapDistrictPatch.id !== (data.districtId ?? existing.districtId)) {
    void logSystemError(
      "api",
      `Район объекта №${existing.shortId} исправлен по карте на ${mapDistrictPatch.name} ` +
        `(${mapDistrictPatch.source === "point" ? "точка внутри границы района" : `улица ${mapDistrictPatch.street}`})`
    );
  }
  if (mapDistrictPatch) data.districtId = mapDistrictPatch.id;
  // Пересобираем название из актуальных полей (поле убрано из формы, ведётся сервером).
  const effDistrictId = data.districtId ?? existing.districtId;
  const effDistrict = effDistrictId
    ? await prisma.district.findUnique({ where: { id: effDistrictId }, select: { name: true } })
    : null;
  const title = buildPropertyTitle({
    type: data.type ?? existing.type,
    rooms: data.rooms !== undefined ? data.rooms : existing.rooms,
    districtName: effDistrict?.name,
  });
  // Если поменялось что-то, от чего зависит SEO-текст — пересобираем его тоже
  // (см. SEO_RELEVANT_FIELDS), чтобы описание не разъезжалось с фактическими параметрами.
  // Только поля, которые реально поменялись: форма шлёт карточку целиком, и
  // раньше каждое «Сохранить» без правок гоняло платный запрос к ИИ.
  // ИИ-текст — всегда в сомони, той же причине, что и при создании выше (owner
  // 16.09.2026): metaTitle/metaDescription/h1/seoDesc идут на сайт и в поиск.
  // Сама сборка — в lib/propertyUpdateEffects.ts (общая с исполнителем заявок).
  const seo = await seoFieldsForUpdate(existing, data, effDistrict?.name, changedFields);
  const writesPrice = data.price !== undefined || data.currency !== undefined;

  /**
   * ОПТИМИСТИЧНАЯ БЛОКИРОВКА (13.09.2026, находка 2 — см. Property.version в
   * schema.prisma). version — служебное поле запроса, а не колонка объекта:
   * убираем его из того, что летит в data целиком, и пишем через increment
   * отдельно, иначе на PATCH записалось бы ровно то число, что прислал клиент, —
   * а не «на единицу больше того, что было».
   */
  const { version: clientVersion, ...dataWithoutVersion } = data;

  let updated: PropertyRecord;
  let priceBefore: PropertyRecord;
  let priceDelivery: PropertyPriceDelivery | null;
  let dealRecalc: DealCurrencyRecalc | null = null;
  try {
    ({ updated, priceBefore, priceDelivery } = await withClientPhones(ownerPhonePlan.kind === "fixSellerPhone" ? [ownerPhonePlan.phone] : [], async (tx) => {
      dealRecalc = null;
      // Порядок тот же, что у правки карточки клиента (card.ts): номер, клиент, объект — иначе две правки ждут друг друга.
      if (ownerPhonePlan.kind === "fixSellerPhone") await tx.$queryRaw`SELECT "id" FROM "Client" WHERE "id" = ${ownerPhonePlan.clientId} FOR UPDATE`;
      // The price, its audit record and outbound work use the same locked predecessor.
      if (data.status !== undefined) {
        if (!await statusStillAllowed(tx, { id: existing.id, status: existing.status }, data.status, can(req, "properties.moderate"), data.instagramUrl)) {
          throw new PropertyConflictError();
        }
      } else if (writesPrice) await tx.$queryRaw`SELECT id FROM "Property" WHERE id = ${existing.id} FOR NO KEY UPDATE`;
      const before = writesPrice ? await tx.property.findUniqueOrThrow({ where: { id: existing.id } }) : existing;
      if (ownerPhonePlan.kind === "fixSellerPhone" && !(await applySellerPhoneFix(tx, ownerPhonePlan, req.agent!.id, existing.shortId))) {
        throw new PropertyConflictError();
      }
      // description сюда сознательно не подмешиваем: агент мог вручную выбрать вариант
      // текста через «Сгенерировать описание (ИИ)» (см. /ai/generate-listing) — обычное
      // изменение цены/площади не должно молча затирать его выбор. metaTitle/metaDescription/
      // h1/seoDesc — чисто техническое SEO, ручного UI для них нет, их обновляем всегда.
      const { description: _seoDescription, ...seoMeta } = seo ?? {};
      // updateMany, не update(): update() принимает в where только уникальные поля,
      // а version им не является — условие «id И версия совпали» нечем выразить
      // иначе. Старый вызывающий, ещё не присылающий version (clientVersion===
      // undefined), обновляется безусловно — обратная совместимость, — но версия
      // растёт ВСЕГДА, чтобы поле стало осмысленным сразу для всех новых PATCH,
      // а не только когда каждый вызывающий на фронтенде подтянется.
      const result = await tx.property.updateMany({
        where:
          clientVersion !== undefined
            ? { id: req.params.id, version: clientVersion }
            : { id: req.params.id },
        // Каст нужен, потому что часть полей теперь принимает null (явная очистка),
        // и вывод типов перестаёт выбирать ветку Unchecked* автоматически.
        data: {
          ...dataWithoutVersion,
          title,
          // Канонный адрес пересчитываем только когда адрес реально пришёл в PATCH —
          // иначе любая правка карточки (цена, статус…) без изменения адреса
          // перетирала бы уже посчитанное значение на то же самое, лишний раз.
          ...(data.address !== undefined ? { canonicalAddress: normalizePropertyAddress(data.address) } : {}),
          ...seoMeta,
          // Ссылка на пост Instagram, вписанная руками, — тот же факт «вышел в Instagram»,
          // что отметка канала (05.10.2026, ОБ-000088): без неё сверка, фото-посты,
          // повторные показы, «Где вышел ролик» и бот монтажёра считали объект нигде
          // не опубликованным. Только добавляем; снимает отметку «Убрать из соцсетей».
          ...(isInstagramLink(data.instagramUrl) && !(existing.publishedChannels ?? []).includes("INSTAGRAM")
            ? { publishedChannels: [...(existing.publishedChannels ?? []), "INSTAGRAM"] }
            : {}),
          // Ручной пин ГАСИТ отметку автогеокодера (а не ставит её): объект мог быть
          // геокодирован раньше, и оставшаяся отметка разрешила бы джобу затереть
          // точку, поставленную человеком, — см. комментарий при создании выше.
          ...(hasManualCoords ? { geocodedAt: null } : {}),
          // Адрес сменился, а точка — догадка автогеокодера по СТАРОМУ адресу
          // (24.09.2026): стираем её сразу, в той же записи. Иначе до ответа
          // задания карта показывает прежнее место, а если новый адрес не
          // найдётся — показывает его навсегда, без единого признака ошибки.
          // Ручной пин (geocodedAt пуст) не трогаем: его ставил человек.
          ...(clearStalePoint ? { lat: null, lng: null, geocodedAt: null } : {}),
          // Отметку этапа двигаем ТОЛЬКО при смене статуса. Обновлять её на каждой
          // правке карточки нельзя: просрочка «второй день ждём фото» сбрасывалась бы
          // от исправленной опечатки в адресе, и конвейер показывал бы, что всё в срок.
          ...(data.status !== undefined && data.status !== existing.status ? { stageEnteredAt: new Date() } : {}),
          ...(ownerPhonePlan.kind === "relink" ? { sellerClientId: ownerPhonePlan.clientId } : {}),
          version: { increment: 1 },
        } as Prisma.PropertyUncheckedUpdateManyInput,
      });
      if (clientVersion !== undefined && result.count === 0) {
        throw new PropertyConflictError();
      }
      if (result.count) {
        await recordStatusRemovalInTx(tx, {
          propertyId: existing.id,
          from: existing.status,
          to: data.status,
          removal: removal.data,
          actorId: req.agent!.id,
        });
      }
      const after = await tx.property.findUniqueOrThrow({ where: { id: req.params.id } });
      const amountChanged = !before.price.equals(after.price);
      const currencyChanged = before.currency !== after.currency;
      if (!writesPrice || (!amountChanged && !currencyChanged)) {
        return { updated: after, priceBefore: before, priceDelivery: null };
      }
      // Живая сделка помнит прежнюю валюту: без явной отметки вся правка откатывается (lib/dealCurrency.ts).
      dealRecalc = await syncOpenDealCurrency(tx, {
        propertyId: before.id, before, after, confirmed: recalcDealCurrency === true,
        actorId: req.agent!.id, canReturnForRevision: canCompleteDeal(req),
      });

      await tx.priceChange.create({
        data: {
          propertyId: before.id,
          oldPrice: before.price,
          oldCurrency: before.currency,
          newPrice: after.price,
          newCurrency: after.currency,
          changedById: req.agent!.id,
        },
      });
      const deliveryFields = new Set(changedFields);
      if (amountChanged) deliveryFields.add("price");
      if (currencyChanged) deliveryFields.add("currency");
      const delivery = await stagePropertyPriceDelivery(tx, before, after, [...deliveryFields], "правка цены");
      const updated = delivery.caption.captionRewritten || delivery.caption.descriptionChanged
        ? await tx.property.findUniqueOrThrow({ where: { id: after.id } })
        : after;
      return { updated, priceBefore: before, priceDelivery: delivery };
    }));
  } catch (err) {
    if (err instanceof PropertyConflictError) {
      return res.status(409).json({ error: err.message });
    }
    if (err instanceof DealCurrencyError) {
      // Суммы чужой сделки — только тем, кому они видны и в самих сделках.
      const recalc = err.recalc;
      return res.status(409).json({
        error: err.message,
        ...(recalc ? { code: DEAL_CURRENCY_CONFIRM_CODE } : {}),
        ...(recalc && seesDealMoneyFor(req, recalc) ? { before: recalc.before, after: recalc.after } : {}),
      });
    }
    throw err;
  }
  if (dealRecalc) announceDealCurrencyRecalc(req, dealRecalc, existing.id, "Исправлена валюта объекта");

  // СЕМАНТИЧЕСКИЙ ВЕКТОР — пересчитываем фоново, только если поменялось что-то,
  // от чего зависит его текст (см. EMBEDDING_RELEVANT_FIELDS, тот же приём, что и
  // seoNeedsRefresh чуть выше). Не блокирует ответ, никогда не бросает.
  if (ownerPhonePlan.kind === "relink") {
    logAudit(req, "PROPERTY_SELLER_RELINKED", "Property", existing.id, {
      was: existing.sellerClientId,
      becomes: ownerPhonePlan.clientId,
    });
    // Как на создании: у нового продавца объект есть — задача «добавьте объект» гаснет.
    void closeAutoTasks(ownerPhonePlan.clientId, ["deal_stale_seller_add_property"]).catch((err) =>
      console.error("[объект] автозакрытие «добавьте объект»:", err instanceof Error ? err.message : err)
    );
  }

  if (EMBEDDING_RELEVANT_FIELDS.some((f) => data[f] !== undefined)) {
    void embedAndSaveProperty(updated.id);
  }

  /**
   * ИСТОРИЯ ОБЪЕКТА (спецификация владельца): каждая смена статуса и
   * ответственного пишется в журнал действий — раньше не писалась вовсе, и
   * руководитель не мог увидеть, кто и когда двигал объект по конвейеру.
   * Отдельные шаги (одобрение фото/видео, приём) уже логируются точечно выше
   * по файлу под своими action — здесь ловится ОБЩИЙ случай: любая смена
   * статуса или ответственного через обычный PATCH, включая ручную (не через
   * кнопки конвейера) правку статуса руководителем.
   *
   * Журнал статуса и всё, что следует за сменой статуса (пуши конвейера, автоподбор,
   * карточка продавца, монтаж, фото-посты, сайт), — одна функция с помощником и
   * исполнителем заявок (lib/propertyStatusChange.ts, 17.11.2026). Автопубликация из
   * монтажа зовёт автоподбор сама (publishAfterEditingComplete ниже) — здесь его не дублируем.
   */
  const statusFx = await runPropertyStatusEffects({
    actorId: req.agent!.id,
    before: existing,
    updated,
    to: data.status,
    removalReason: removal.data.removalReason ?? null,
    autoPublished: willAutoPublish,
  });
  // Остальные поля — одной записью «было → стало» (владелец 23.09.2026). Считаем
  // заново по data: сервер мог сам дописать поля выше (статус автопубликации).
  const fieldChanges = describePropertyChanges(
    changedFields,
    data as unknown as Record<string, unknown>,
    existing as unknown as Record<string, unknown>,
    changedFields.includes("districtId")
      ? new Map(
          (
            await prisma.district.findMany({
              where: { id: { in: [existing.districtId, data.districtId].filter((x): x is string => !!x) } },
              select: { id: true, name: true },
            })
          ).map((d) => [d.id, d.name])
        )
      : undefined
  );
  if (fieldChanges.length > 0) {
    logAudit(req, "PROPERTY_FIELDS_CHANGED", "Property", existing.id, { shortId: existing.shortId, changes: fieldChanges });
  }
  if (data.assignedAgentId !== undefined && data.assignedAgentId !== existing.assignedAgentId) {
    logAudit(req, "PROPERTY_ASSIGNED_AGENT_CHANGED", "Property", existing.id, {
      was: existing.assignedAgentId,
      becomes: data.assignedAgentId,
    });
  }

  // Пуши конвейера при смене статуса (на проверку, в монтаж, гашение) — в
  // runPropertyStatusEffects выше, ровно один раз за реальную смену.
  // ПРАВКА ДО ПУБЛИКАЦИИ (владелец 07.10.2026): карточку поправили, пока она на
  // проверке или на монтаже, — модератору/монтажёру уходит «было → стало»
  // (lib/propertyEditNotify.ts). Фоном и без ожидания: отказ уйдёт в журнал, а не в 500.
  if (fieldChanges.length > 0 && (data.status === undefined || data.status === existing.status)) {
    void notifyPropertyEditedBeforePublish({
      before: {
        id: existing.id,
        shortId: existing.shortId,
        title: existing.title,
        status: existing.status,
        currency: existing.currency,
        videoHandoffStatus: existing.videoHandoffStatus,
        clipReviewStatus: existing.clipReviewStatus,
      },
      after: { status: updated.status, currency: updated.currency },
      changes: fieldChanges,
      actorId: req.agent!.id,
    });
  }
  // Объект встал в AVAILABLE напрямую (не «Готово») — автоподбор зовёт
  // runPropertyStatusEffects выше (autoPublished: willAutoPublish).

  // СНИЖЕНИЕ ЦЕНЫ → автоподбор покупателей (блок D плана 12.09.2026) живёт теперь в
  // runPostUpdateEffects (lib/propertyUpdateEffects.ts) и вызывается ниже.

  // Адрес или район сменился — старые координаты больше не точны, перегеокодируем.
  // Но если координаты пришли вручную с картой, ручной выбор в приоритете — не трогаем.
  // Задание само прочтёт актуальный адрес и район из базы (jobs/geocode.ts).
  const addressChanged =
    addressTextChanged || (data.districtId !== undefined && data.districtId !== existing.districtId);
  if (addressChanged && !hasManualCoords && updated.address) {
    geocodeInBackground(updated.id);
  }

  // Сайт, карточка продавца, монтаж, фото-посты при переходах «Продано»/«Снято»/«Резерв»/
  // в подготовку — в runPropertyStatusEffects выше (lib/propertyStatusChange.ts).
  const { becameSold, becameUnsold, becameWithdrawn, enteredPipeline } = statusFx;

  /**
   * ЭФФЕКТЫ ПОСЛЕ ПРАВКИ — вынесены в lib/propertyUpdateEffects.ts без смены поведения
   * (07.10.2026: ту же цепочку зовёт исполнитель заявок на изменение опубликованного
   * объекта). Что делает, с историей решений владельца:
   *
   *  — ЛЮБАЯ ПРАВКА ОПУБЛИКОВАННОГО ОБЪЕКТА ДОЕЗЖАЕТ ДО САЙТА (аудит №4, 27.08): смена
   *    ЦЕНЫ, описания, площади или комнат писала PriceChange в CRM, а витрина
   *    royalhome.tj показывала старую цену бессрочно. Досылка — задание site-resync (полный
   *    снимок объекта), dedupe на объект схлопывает серию правок. Статусные переходы выше
   *    не дублируются: у них свои действия (sold/unsold/unpublish).
   *  — Снижение цены → автоподбор покупателей (12.09.2026, блок D, «все да» п.5).
   *  — Факты в подписи ролика (этаж, площадь, район…) — точечно в базе сразу, в посты уходит
   *    по «Готово» (POST /:id/finish-edit, владелец 23.09.2026).
   *  — Цена в опубликованные посты Facebook/Telegram/YouTube (владелец 16.09.2026: «цена
   *    снизилась, а пост не надо добавлять второй раз»); Instagram Graph API не даёт править
   *    caption, см. lib/publishedListingSync.ts. Только на реальной смене цены.
   */
  const effects = await runPostUpdateEffects({
    existing: priceBefore,
    updated,
    changedFields,
    priceActuallyChanged: priceDelivery !== null,
    staysAvailable: data.status === undefined || data.status === "AVAILABLE",
    resyncSite: !priceDelivery?.siteQueued && existing.publishedOnSite && !becameSold && !becameUnsold && !becameWithdrawn && !enteredPipeline,
    resyncReason: "правка карточки (PATCH)",
    awaitPriceSync: false,
    priceCaptionStage: priceDelivery?.caption,
    actorId: req.agent!.id,
  });
  // Цена поменялась — тот же ответ по площадкам и ролику, что у Шабнам (26.12.2026): экран показывает его строкой.
  const priceNote = priceDelivery ? { priceChangeNote: priceChangeText(stagedPriceDelivery(updated.publishedChannels ?? [], priceDelivery), effects.narration, "done") } : {};

  // Реестр строек: пересчёт связи до ветки автопубликации (25.11.2026), иначе правка «Готово» уходила мимо сверки.
  // Выбор сотрудника в поле «Застройщик и разрешение» формы правки — той же дверью; без выбора — автосвязь.
  const patchRegistryActor = { agentId: req.agent!.id, can: (permission: PermissionId) => can(req, permission) };
  const registryError = registryChoice.data.registry
    ? registryChoiceError(await applyRegistryChoice(updated.id, registryChoice.data.registry, patchRegistryActor))
    : null;
  if (!registryChoice.data.registry) void applyRegistryChoice(updated.id, undefined, patchRegistryActor);

  // АВТОПУБЛИКАЦИЯ (см. autoPublishFromEditing выше) — тот же код-путь, что и
  // ручная кнопка «Готово»: сырое видео из R2, аудит, синхронизация с сайтом.
  if (willAutoPublish) {
    const { updated: published, siteSyncError } = await publishAfterEditingComplete(req, updated);
    // Объект мог всё ещё стоять в очереди/висеть у монтажёра через бота (lib/videoHandoff.ts) —
    // публикация этим путём (ссылка вписана руками) закрывает хендофф сама, иначе место
    // монтажёра остаётся занятым этим объектом навсегда и очередь за ним не двигается.
    void skipVideoHandoffOnManualPublish(published.id).catch((err) =>
      console.error("[video-handoff] закрытие хендоффа при автопубликации:", err)
    );
    publishPropertyUpdated({ propertyId: published.id, agentId: published.assignedAgentId, stage: published.status, actorId: req.agent!.id });
    if (siteSyncError || registryError) {
      return res.status(207).json({ ...presentProperty(published, req), ...(siteSyncError ? { siteSyncError } : {}), ...(registryError ? { registryError } : {}) });
    }
    return res.json(presentProperty(published, req));
  }

  publishPropertyUpdated({ propertyId: updated.id, agentId: updated.assignedAgentId, stage: updated.status, actorId: req.agent!.id });
  // Карточка сохранена, а выбор застройщика нет — 207 и текст, как у siteSyncError (ревью PR #441).
  if (registryError) return res.status(207).json({ ...presentProperty(updated, req), ...priceNote, registryError });
  res.json({ ...presentProperty(updated, req), ...priceNote });
});

/**
 * «Готово» у монтажёра — спецификация владельца, Этап 7/9: «нажать кнопку
 * «Готово»» завершает подготовку объекта; после этого CRM «снимает
 * ответственность со всех сотрудников; статус объекта → «Активный объект»;
 * публикует объект на сайте... освобождает одно место из лимита активных
 * объектов агента».
 *
 * «СНИМАЕТ ОТВЕТСТВЕННОСТЬ» — не отдельное поле для очистки: пока объект в
 * конвейере (EDITING), «ответственный» — это РОЛЬ (PROPERTY_STAGE_OWNER),
 * а не конкретный сотрудник в отдельной колонке. Как только статус выходит
 * из конвейера, роль-ответственность снимается сама — ей просто больше не по
 * чему определяться. intakeAgentId не трогаем: это агент, принявший объект,
 * его доля в комиссии сделки не связана с этапом подготовки.
 *
 * «ОСВОБОЖДАЕТ МЕСТО В ЛИМИТЕ» — тоже не отдельное действие: лимит
 * (propertyActiveLimit выше) считает объекты интейкера ЖИВЫМ запросом по
 * PROPERTY_PIPELINE_STATUSES, и место освобождается самим фактом смены
 * статуса на AVAILABLE — без него.
 *
 * ПУБЛИКАЦИЯ — синхронно и честно, а не best-effort, как при создании:
 * создание случается на пустой карточке, где отказ ожидаем (нет фото), а
 * «Готово» — намеренное завершающее действие монтажёра, который должен
 * узнать, если сайт объект не принял, а не увидеть в CRM «опубликован»
 * молча разошедшийся с реальностью.
 *
 * Тело: пусто (обычное нажатие) или `{ withoutInstagram: true }` — явное «вывести без Instagram»
 * (директор/админ, 17.11.2026; правило — в lib/propertyCompleteEditing.ts).
 */
crudRouter.post("/:id/complete-editing", requireAuth, async (req, res) => {
  const body = z.object({ withoutInstagram: z.boolean().optional() }).safeParse(req.body ?? {});
  if (!body.success) return res.status(400).json({ error: "Неверные данные: поле withoutInstagram — да или нет" });
  // Само «Готово» — lib/propertyCompleteEditing.ts: ту же дверь зовёт ИИ-помощник (complete_property_editing).
  const outcome = await completeEditing({
    propertyId: req.params.id,
    actor: { agentId: req.agent!.id, can: (permission) => can(req, permission) },
    audit: req,
    withoutInstagram: body.data.withoutInstagram,
  });
  if (!outcome.ok) {
    // code/blockers/withoutInstagram — экрану, чтобы директору показать «Вывести без Instagram», а
    // остальным — понятную причину; текст ошибки остаётся главным.
    return res.status(outcome.status).json({
      error: outcome.error,
      code: outcome.code,
      ...(outcome.blockers ? { blockers: outcome.blockers } : {}),
      ...(outcome.withoutInstagram ? { withoutInstagram: outcome.withoutInstagram } : {}),
    });
  }
  if (outcome.siteSyncError) {
    return res.status(207).json({ ...presentProperty(outcome.property, req), siteSyncError: outcome.siteSyncError });
  }
  res.json(presentProperty(outcome.property, req));
});

/**
 * МАССОВОЕ УДАЛЕНИЕ В КОРЗИНУ (владелец 03.09.2026) — галочки в списке объектов
 * умели только публикацию, а чистить каталог приходилось по одной карточке.
 *
 * Право то же, что у одиночного удаления (`properties.delete`): массовая кнопка
 * не должна открывать агенту то, чего ему не даёт обычная. Пообъектной проверки
 * canManageProperty здесь сознательно нет — её нет и у DELETE /:id, и разная
 * строгость двух входов в одно и то же действие путала бы сильнее, чем помогала;
 * агент без права удаления по-прежнему идёт через заявку (deleteRequests.ts).
 *
 * ⚠️ ПОРЯДОК РЕГИСТРАЦИИ: путь статичный и односегментный. Пересечений нет
 * (POST /:id в crud не объявлен, остальные POST — двухсегментные), но объявлен
 * он всё равно ДО DELETE /:id — рядом с тем, что делает то же самое.
 */
crudRouter.post("/bulk-trash", requireAuth, requirePermission("properties.delete"), async (req, res) => {
  const removal = propertyRemovalSchema.safeParse(req.body);
  if (!removal.success) return res.status(400).json({ error: removal.error.issues[0]?.message ?? "Неверная причина снятия" });
  const parsed = bulkTrashPropertiesSchema.safeParse(req.body);
  if (!parsed.success) {
    return res.status(400).json({ error: "Неверные данные", details: parsed.error.flatten() });
  }

  const results = await trashProperties(parsed.data.ids, req.agent!.id, removal.data);

  // Журнал — построчно и тем же действием TRASH, что и одиночное удаление:
  // история объекта не должна зависеть от того, каким входом его удалили.
  for (const item of results.filter((r) => r.ok)) {
    logAudit(req, "TRASH", "Property", item.id, {
      shortId: item.shortId,
      title: item.title,
      publishedOnSite: item.publishedOnSite,
      bulk: true,
    });
  }

  const trashed = results.filter((r) => r.ok).length;
  for (const item of results.filter((r) => r.ok)) {
    publishPropertyUpdated({ propertyId: item.id, actorId: req.agent!.id, stage: "TRASHED" });
  }
  res.json({
    trashed,
    failed: results.length - trashed,
    // status — служебное поле одиночного входа, наружу не отдаём.
    results: results.map(({ id, shortId, title, ok, error }) => ({ id, shortId, title, ok, error })),
  });
});

/** Удаление объекта — только ADMIN (директор проходит автоматически). Мягкое:
 * объект уходит в Корзину (deletedAt), снимается с сайта, но запись/фото остаются
 * на диске — «Восстановить» в Корзине возвращает всё как было. Физически стереть
 * можно только оттуда же, отдельной кнопкой (см. DELETE /:id/permanent).
 * Объект со сделками удалять нельзя — Deal.propertyId обязателен (FK без каскада),
 * да и терять историю сделок нельзя.
 *
 * Само удаление (проверка сделок, снятие с сайта, deletedAt) живёт в
 * lib/trashProperty.ts: тот же путь проходит одобрение заявки агента
 * (routes/properties/deleteRequests.ts), и второй копии этой логики быть не
 * должно — см. комментарий там и урок trashClient.ts. */
crudRouter.delete("/:id", requireAuth, requirePermission("properties.delete"), async (req, res) => {
  const removal = propertyRemovalSchema.safeParse(req.body ?? {});
  if (!removal.success) return res.status(400).json({ error: removal.error.issues[0]?.message ?? "Неверная причина снятия" });
  const result = await trashProperty(req.params.id, req.agent!.id, removal.data);
  if (!result.ok) return res.status(result.status).json({ error: result.error });

  logAudit(req, "TRASH", "Property", result.property.id, {
    shortId: result.property.shortId,
    title: result.property.title,
    publishedOnSite: result.property.publishedOnSite,
  });
  publishPropertyUpdated({ propertyId: result.property.id, actorId: req.agent!.id, stage: "TRASHED" });
  res.status(204).send();
});

/** Восстановление объекта из Корзины — директор/админ или хозяин объекта. Публикация на сайте
 * сознательно не возвращается автоматически: снятие с сайта было осознанным
 * действием при удалении, повторную публикацию решают отдельно кнопкой.
 *
 * publishedOnSite сбрасываем в false здесь же (ночная проверка 24.09.2026,
 * №128): trashProperties снимает объявление с сайта, но не трогает эту
 * отметку (её заголовок сам объясняет почему — расчёт был на restore), а
 * restore её тоже не трогал — карточка выходила из Корзины с
 * publishedOnSite: true при том, что на сайте объявления уже нет. Кнопка на
 * карточке показывала «Снять с публикации» вместо «Опубликовать», а первая
 * же правка карточки (PATCH) видела publishedOnSite: true и молча
 * досылала объект на сайт через resyncPhotosIfPublished — тот же довод, что
 * у сброса флага при WITHDRAWN выше по файлу. */
// Право — не одним `properties.delete` на входе, а общим правилом Корзины (07.11.2026,
// решение владельца): директор/админ ИЛИ хозяин объекта (lib/trashAccess.ts). Само
// восстановление — lib/trashProperty.ts::restorePropertyFromTrash, та же дверь у помощника.
crudRouter.post("/:id/restore", requireAuth, async (req, res) => {
  const result = await restorePropertyFromTrash(req.params.id, {
    agentId: req.agent!.id,
    can: (permission) => can(req, permission),
  });
  if (!result.ok) return res.status(result.status).json({ error: result.error });
  const property = result.property;

  logAudit(req, "RESTORE", "Property", property.id, { shortId: property.shortId, title: property.title });
  publishPropertyUpdated({ propertyId: property.id, agentId: property.assignedAgentId, stage: property.status, actorId: req.agent!.id });
  res.status(204).send();
});

/**
 * «Я остановил рекламу в Ads Manager» (25.12.2026): Meta недоступна, пауза не ставится, а объект надо удалить
 * навсегда. Только директор и только для объекта в Корзине; номера объявлений остаются в истории действий.
 * Meta ответила «включено» — отказ; не ответила — номер сверяется каждый проход, пока она не подтвердит
 * остановку (lib/ads/reelsAutoBoostReconcile.ts::checkReleasedAds).
 */
crudRouter.post("/:id/reel-ad-stopped", requireAuth, requirePermission("properties.purge"), async (req, res) => {
  if (req.agent!.role !== "DIRECTOR" && req.agent!.role !== "ADMIN") {
    return res.status(403).json({ error: "Подтвердить остановку рекламы может только директор" });
  }
  const property = await prisma.property.findUnique({ where: { id: req.params.id }, select: { id: true, shortId: true, deletedAt: true } });
  if (!property?.deletedAt) return res.status(404).json({ error: "Объект не найден в корзине" });
  const metaAdIds = await confirmReelAdsStoppedByHand(property.id);
  if (!metaAdIds) {
    return res.status(409).json({ error: "Объявление ещё идёт, остановите его в Ads Manager", code: REEL_AD_LIVE_CODE });
  }
  if (metaAdIds.length > 0) {
    logAudit(req, "REEL_AD_STOPPED_BY_HAND", "Property", property.id, { shortId: property.shortId, metaAdIds });
  }
  res.json({ ok: true });
});

/** Безвозвратное удаление — только из Корзины (объект уже должен быть в deletedAt),
 * только ADMIN. Стирает запись, фото на диске и отвязывает взаимодействия — именно
 * этим шагом раньше был обычный DELETE, теперь он доступен только как вторая,
 * осознанная кнопка «Удалить навсегда», чтобы сервер не копил мусор в Корзине вечно. */
crudRouter.delete("/:id/permanent", requireAuth, requirePermission("properties.purge"), async (req, res) => {
  const property = await prisma.property.findUnique({
    where: { id: req.params.id },
    include: {
      photos: { orderBy: { order: "asc" } },
      // Видео поднимаем ДО удаления записи: PropertyVideo уходит каскадом
      // (ON DELETE CASCADE), и вместе с ним пропадает единственная ссылка на файл
      // в закрытом хранилище — storageKey. Сами файлы при этом остаются на диске
      // навсегда, до 30 роликов на объект. Тот же урок уже был с папкой uploads/msg ниже.
      videos: { select: { id: true, storageKey: true } },
      _count: { select: { deals: true } },
    },
  });
  if (!property || !property.deletedAt) return res.status(404).json({ error: "Объект не найден в корзине" });
  if (property._count.deals > 0) {
    return res.status(409).json({ error: "У объекта есть сделки — удалить навсегда нельзя" });
  }

  // Реклама ролика (25.12.2026): строка объявления уходит каскадом, поэтому сначала пауза в Meta.
  const adStillLive = await stopReelAdsBeforePurge(property.id);
  if (adStillLive) return res.status(409).json(adStillLive);

  /**
   * ЗАДАЧА С ПОКАЗОМ ПО УДАЛЁННОМУ ОБЪЕКТУ (07.09.2026, разведка «осиротевшие
   * спутники»). Interaction.propertyId ниже нулится у ВСЕХ записей — история,
   * FK без каскада. Но если по объекту ещё висел незакрытый показ (nextAction,
   * задача в календаре), тот превращался в пустую строку: клиент есть, дата
   * есть, а какой объект и куда ехать — было только в propertyId, который
   * только что обнулили. Отменяем такие показы явно, тем же приёмом, что и
   * applyCancellation (lib/showingBooking.ts): nextAction: null, declinedAt,
   * след в notes, гашение «Итога показа» — иначе показ навсегда остаётся в
   * календаре без единого слова о том, что случилось.
   */
  const now = new Date();
  const openShowings = await prisma.interaction.findMany({
    where: { propertyId: property.id, nextAction: { not: null }, completedAt: null },
    select: { id: true, notes: true },
    take: OPEN_SHOWINGS_PER_PROPERTY_CAP,
  });
  if (openShowings.length >= OPEN_SHOWINGS_PER_PROPERTY_CAP) {
    void logSystemError(
      "api",
      `Удаление объекта навсегда (${property.id}): открытых показов больше ${OPEN_SHOWINGS_PER_PROPERTY_CAP} — сняты только первые`
    );
  }

  /**
   * РЕКЛАМА ОБЪЕКТА (ревью 03.10.2026, п. 3). Связи «объявление → объект» (AdProperty)
   * каскадом стирались вместе с объектом, а Ad.propertyId обнулялся даже при живых
   * связях: доля удалённого объекта навсегда перекладывалась на соседей. Теперь в той же
   * транзакции объявления отвязываются явно (lib/ads/adAllocation.ts): остальные связи
   * сохраняются, основной объект пересчитывается, assetCount не уменьшается — объявление
   * встаёт в «нужна проверка», а не тихо переписывает деньги.
   */
  const purge = await prisma.$transaction(async (tx) => {
    // Тот же замок объекта, что у автоподбора (lib/propertyMatchFilter.ts): удаление ждёт идущий подбор, а не сцепляется с ним.
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${property.id}))`;
    await tx.$queryRaw`SELECT id FROM "Property" WHERE id = ${property.id} FOR UPDATE`;
    const current = await tx.property.findUnique({ where: { id: property.id }, select: { deletedAt: true, _count: { select: { deals: true } } } });
    if (!current?.deletedAt || current._count.deals > 0) return null;
    if ((await countLiveReelAds(tx, property.id)) > 0) return { liveAd: true as const };
    const narration = await tx.propertyNarrationVersion.findMany({ where: { propertyId: property.id }, select: { id: true, status: true } });
    if (narration.some(version => version.status === "GENERATING")) return null;
    /**
     * ПОКАЗЫ С ДОКАЗАТЕЛЬСТВОМ НЕЛЬЗЯ ОСТАВИТЬ БЕЗ ОБЪЕКТА (28.11.2026, журнал ошибок,
     * Prisma 23514). База держит проверку Interaction_future_showing_evidence_check:
     * показ версии ≥1 обязан иметь либо объект, либо пометку «вне CRM» с описанием
     * (≥10 знаков). Общий updateMany с propertyId: null её нарушал — удаление объекта
     * падало целиком, и мусор копился в Корзине. Поэтому такие показы переводим в
     * «показ вне CRM» с названием и адресом удалённого объекта: он остаётся засчитанным
     * (lib/conductedShowing.ts), а читаемый след не теряется. Остальные записи — как раньше.
     */
    const offCrmDetails = `Объект ${property.shortId} удалён навсегда: ${property.address ?? property.title ?? "адрес не указан"}`.slice(0, 300);
    await tx.interaction.updateMany({
      where: { propertyId: property.id, type: "SHOWING", showingEvidenceVersion: { gt: 0 } },
      data: { propertyId: null, showingOffCrm: true, showingOffCrmDetails: offCrmDetails.length >= 10 ? offCrmDetails : `${offCrmDetails} (удалён)` },
    });
    await tx.interaction.updateMany({ where: { propertyId: property.id }, data: { propertyId: null } });
    // Суточные строки автоподбора держат объект не в propertyId, а в списке объектов дня:
    // id обнуляется (ссылки на 404 нет), задача «Позвонить» только по нему снимается.
    // До удаления объекта: строки ищутся по дедупу, а он уходит каскадом.
    await detachPurgedPropertyFromAutoMatch(tx, property.id, now);
    for (const s of openShowings) {
      await tx.interaction.update({
        where: { id: s.id },
        data: {
          nextAction: null,
          declinedAt: now,
          notes: `${s.notes}\nОбъект удалён навсегда — показ снят с календаря`,
        },
      });
    }
    const detached = await detachPropertyFromAds(tx, property.id);
    await tx.property.delete({ where: { id: property.id } });
    return { detached, narrationIds: narration.map(version => version.id) };
  });
  if (purge && "liveAd" in purge) return res.status(409).json({ error: REEL_AD_STILL_LIVE, code: REEL_AD_LIVE_CODE });
  if (!purge) return res.status(409).json({ error: "Объект изменился или озвучка ещё генерируется. Обновите карточку перед удалением." });
  await removePurgedNarrationAudio(property.id, purge.narrationIds);
  // Ролик без голоса (11.11.2026) — в том же закрытом хранилище, ссылка уходит вместе с объектом.
  if (property.videoMasterStorageKey && !await localVideoDelete(property.videoMasterStorageKey)) {
    void logSystemError("storage", `Объект ${property.shortId}: ролик без голоса ${property.videoMasterStorageKey} не удалён`);
  }
  for (const d of purge.detached) {
    logAudit(req, "UPDATE", "Ad", d.adId, {
      reason: "property-purged",
      propertyId: property.id,
      shortId: property.shortId,
      remainingProperties: d.remaining,
      primaryPropertyId: d.propertyId,
      manual: d.manual,
    });
  }

  if (openShowings.length > 0) {
    await prisma.pendingSummary
      .updateMany({
        where: { kind: "meeting", subjectId: { in: openShowings.map((s) => s.id) }, doneAt: null },
        data: { doneAt: now },
      })
      .catch((err) =>
        logSystemError(
          "api",
          `«Итог показа» по удалённому навсегда объекту не погашен (${property.id}): ${err instanceof Error ? err.message : err}`
        )
      );
  }

  for (const photo of property.photos) {
    await fs.rm(path.join(uploadsDir, path.basename(photo.url)), { force: true });
    await fs.rm(path.join(uploadsDir, "thumbs", path.basename(photo.thumbUrl)), { force: true });
    // JPEG-копия для мессенджеров — производная от оригинала и без него не нужна.
    // Пока её тут не убирали, папка uploads/msg росла навсегда.
    await removeMessagePhoto(photo.url);
    /**
     * УЛУЧШЕННАЯ И ИСХОДНАЯ КОПИИ ФОТО (аудит №4, 27.08). Улучшение ждёт решения
     * агента в enhancedUrl, а после одобрения оригинал переезжает в originalUrl —
     * оба варианта с миниатюрами. Их тут не удаляли: единственные ссылки на файлы
     * (строки PropertyPhoto) стирались вместе с объектом, и файлы оставались на
     * диске VPS навсегда, уже неопознаваемые. Тот же урок, что с uploads/msg выше.
     */
    for (const extra of [photo.enhancedUrl, photo.originalUrl]) {
      if (extra) await fs.rm(path.join(uploadsDir, path.basename(extra)), { force: true });
    }
    for (const extraThumb of [photo.enhancedThumbUrl, photo.originalThumbUrl]) {
      if (extraThumb) await fs.rm(path.join(uploadsDir, "thumbs", path.basename(extraThumb)), { force: true });
    }
  }

  // Сжатый ролик карточки — тоже локальный файл, и ссылок на него после
  // удаления строки не остаётся (аудит №4, 27.08).
  if (property.clipVideoUrl) {
    await fs.rm(path.join(uploadsDir, "video", path.basename(property.clipVideoUrl)), { force: true });
  }
  // Файлы удалённого автомонтажа (04.09.2026) — колонки autoMontageUrl/
  // autoMontageCoverUrl оставлены в схеме сиротами ради старых объектов, и
  // именно у них файл ещё может лежать на диске. Локальная уборка вместо
  // импорта из удалённой lib/reelsAutoMontage.ts.
  for (const legacyUrl of [property.autoMontageUrl, property.autoMontageCoverUrl]) {
    if (legacyUrl?.startsWith("/uploads/")) {
      await fs.rm(path.join(uploadsDir, legacyUrl.replace(/^\/uploads\//, "")), { force: true });
    }
  }

  // Финал приёма ролика (uploads/handoff) и обе обложки ChatGPT (uploads/covers)
  // (Б8, 25.09.2026) — до этой правки удаление навсегда стирало запись, но эти
  // три файла оставались на диске без единой ссылки. Правило Корзины здесь
  // НЕ действует: это осознанное «удалить навсегда» той же кнопкой, которая
  // объект уже держала в Корзине.
  const ownedFiles = propertyOwnedFilePaths(property);
  for (const file of ownedFiles) {
    await fs.rm(file, { force: true }).catch((err) =>
      logSystemError("storage", `Объект ${property.shortId}: файл ${path.basename(file)} не удалён — ${describeError(err)}`)
    );
  }

  // Видео на диске — тем же порядком, что и в DELETE /:id/videos/:videoId: сначала
  // запись, потом файл. Отказ хранилища не должен ронять уже совершённое удаление,
  // поэтому без await — но и молчать о нём нельзя, иначе место на диске утекает тихо.
  for (const video of property.videos) {
    void localVideoDelete(video.storageKey).catch((err) =>
      logSystemError(
        "storage",
        `Видео объекта ${property.shortId} (${video.storageKey}) не удалено из хранилища: ${err instanceof Error ? err.message : String(err)}`
      )
    );
  }

  logAudit(req, "PERMANENT_DELETE", "Property", property.id, {
    shortId: property.shortId,
    title: property.title,
    videosRemoved: property.videos.length,
    filesRemoved: ownedFiles.length,
  });
  res.status(204).send();
});
