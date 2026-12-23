/**
 * ПОИСК ОБЪЕКТА ПО «ССЫЛКЕ» ЛЮБОГО ВИДА — для ИИ-помощника (П3, группа «read»,
 * 31.10.2026, docs/design/internal-assistant-architecture-2026-10-31.md §3).
 *
 * Агент говорит «ОБ-000088», «88», кидает ссылку на пост Instagram или называет адрес.
 * Один разбор на всё:
 *  - номер карточки — `parsePropertyShortCode` (@royal-home/shared), тот же, что у списка
 *    объектов (routes/properties/list.ts) и поиска клиентов;
 *  - ссылка Instagram — по КОДУ поста (`propertyIdsByInstagramLink` ниже, одна дверь с быстрым путём):
 *    один пост приходит десятком разных ссылок (www, /reel/ и /p/, хвост `?igsh=`);
 *    ищется и в `Property.instagramUrl`, и в фото-постах (PropertyPhotoPost.permalink);
 *  - иначе слова — по названию/адресу, каждое слово должно найтись (`toSearchTokens`).
 *
 * В отличие от `findAgentByInstagramPost` БЕЗ фильтра «в продаже»: проданный или
 * снятый объект находится и показывается со своим статусом. Корзина (`deletedAt`) —
 * скрыта, как у REST-списка.
 *
 * Ссылок Somon в карточке объекта НЕТ (поля в схеме нет): отдельный признак
 * `somonLink`, чтобы помощник честно сказал «в карточке не хранится».
 */
import { PROPERTY_OBJECT_STEM } from "../ai/propertyObjectWord.js";
import { classifyShortCode, formatClientCode, formatPropertyCode, parsePropertyShortCode } from "@royal-home/shared";
import { prisma } from "../db.js";
import type { Prisma } from "../generated/prisma/client.js";
import { toSearchTokens, toTokenVariants } from "./searchTokens.js";
import { instagramLinkCodes } from "./instagramPostLead.js";

/** То, что нужно карточке-превью и полной карточке помощника. Без вектора embedding. */
export const PROPERTY_REF_INCLUDE = {
  district: { select: { name: true } },
  assignedAgent: { select: { id: true, fullName: true } },
  intakeAgent: { select: { id: true, fullName: true } },
} satisfies Prisma.PropertyInclude;

export type PropertyRefRecord = Prisma.PropertyGetPayload<{
  include: typeof PROPERTY_REF_INCLUDE;
  omit: { embedding: true; embeddingV2: true };
}>;

export type PropertyRefKind = "id" | "shortId" | "instagram" | "text" | "somon" | "empty" | "seller" | "clientCode";

export interface PropertyRefResult {
  kind: PropertyRefKind;
  properties: PropertyRefRecord[];
  /** Назвали номер клиента (ПК/ПО) или продавца (ПР), а не объекта: что сказать человеку. */
  note?: string;
  /** Голый номер без такого объекта, но виден продавец с этим номером: объекты продавца как подсказка (не выбор). */
  hintCandidates?: PropertyRefRecord[];
}

/** Кто ищет: по номеру продавца (ПР) объекты отдаются, только если ему виден сам продавец. */
export interface PropertyRefViewer {
  id: string;
  canViewAllClients: boolean;
}

const SOMON_RE = /somon\.tj/i;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
/** Ссылка из ответа поиска («/properties/130») — тот же номер, что code «ОБ-000130». */
const PROPERTY_HREF_RE = /\/properties\/(\d+)\/?$/;

/**
 * НОМЕР В НАЧАЛЕ ССЫЛКИ (ревью 22.12.2026): «259-а», «264-ро», «ОБ-000259.», «ОБ-000259 Зарафшон», «объект 259». После
 * необязательного «ОБ/объект/объекти» число — номер, а не слова адреса. Без приставки только число с хвостом-частицей
 * (до двух букв после дефиса: «-а», «-ро») или знаком конца: «2-комнатная» и «Айни 259» номером не считаются.
 * «Объект 2-комнатный», «объект 3 этаж», «объект 12/3» — описание или адрес, ищутся словами.
 */
const LOOSE_NUMBER_RE = new RegExp(`^(?:(?:${PROPERTY_OBJECT_STEM}[иы]?|об|ob)\\s*[-–—№#.:]*\\s*(\\d{1,9})(?![\\d\\p{L}/]|\\s*[-–—]\\s*(?:\\d|\\p{L}{3})|\\s*(?:-\\s*)?(?:комн|хона|этаж|ош[её]на|мкр|микрор|квартал|кв|м2|м²|сот|подъезд|дом))|(\\d{1,9})(?:-\\p{L}{1,2}|[.,;:!?])?\\s*$)`, "iu");
export function looseObjectNumber(text: string): number | null {
  const m = LOOSE_NUMBER_RE.exec(text.trim());
  const n = Number(m?.[1] ?? m?.[2]);
  return m && Number.isSafeInteger(n) && n > 0 ? n : null;
}

/** Номер объекта из ссылки: строгий разбор, затем свободный. */
function objectNumberOf(text: string): number | null {
  return parsePropertyShortCode(text) ?? looseObjectNumber(text);
}

/**
 * ТОЧНАЯ ССЫЛКА НА ОДИН ОБЪЕКТ: id, номер («ОБ-000130», «130») или href карточки. Адрес и слова —
 * не точная ссылка (null). Один разбор на Корзину: восстановление (restore_property) и ответ
 * «в Корзине» вместо «не найден» (findTrashedPropertyByRef).
 */
export function parseExactPropertyRef(ref: string): { id: string } | { shortId: number } | null {
  const raw = ref.trim();
  const href = raw.match(PROPERTY_HREF_RE);
  const text = href ? href[1] : raw;
  if (UUID_RE.test(text)) return { id: text.toLowerCase() };
  const shortId = objectNumberOf(text);
  return shortId === null ? null : { shortId };
}

/** Продавец с этим номером, если он виден спрашивающему (свой принятый или право видеть всех клиентов). */
async function visibleSeller(shortId: number, viewer: PropertyRefViewer | undefined): Promise<{ id: string } | null> {
  if (!viewer) return null;
  const seller = await prisma.client.findFirst({
    where: { shortId, deletedAt: null },
    select: { id: true, assignedAgentId: true, acceptedAt: true },
  });
  return seller && (viewer.canViewAllClients || (seller.assignedAgentId === viewer.id && seller.acceptedAt !== null)) ? { id: seller.id } : null;
}

/**
 * НОМЕР КЛИЕНТА ИЛИ ПРОДАВЦА ВМЕСТО НОМЕРА ОБЪЕКТА (охота 22.12.2026). У клиентов и объектов свои
 * номера: «ПР-000123» — продавец №123, а не объект №123. ПК/ПО — не объект вовсе; ПР — объекты этого
 * продавца, если человеку виден сам продавец (свой принятый или право видеть всех): права на чужого
 * клиента поиск объекта не расширяет. null — это номер объекта или не номер вовсе.
 */
async function clientCodeRef(
  text: string,
  viewer: PropertyRefViewer | undefined,
  load: (where: Prisma.PropertyWhereInput) => Promise<PropertyRefRecord[]>,
): Promise<PropertyRefResult | null> {
  const code = classifyShortCode(text);
  if (!code || code.kind === "property") return null;
  const label = formatClientCode(code.shortId, code.kind === "seller" ? "SELLER" : "BUYER");
  if (code.kind === "seller" && viewer) {
    const seller = await visibleSeller(code.shortId, viewer);
    if (seller) {
      const properties = await load({ sellerClientId: seller.id });
      return properties.length
        ? { kind: "seller", properties, note: `${label} — номер продавца; это его объекты.` }
        : { kind: "seller", properties, note: `У продавца ${label} нет объектов в CRM. Назовите номер ОБ-.` };
    }
  }
  return {
    kind: "clientCode",
    properties: [],
    note: code.kind === "seller"
      ? `${label} — номер продавца, а не объекта. Назовите номер объекта ОБ-.`
      : `${label} — номер клиента, а не объекта. Назовите номер объекта ОБ-.`,
  };
}


/**
 * ОБЪЕКТЫ ПО ССЫЛКЕ НА ПОСТ INSTAGRAM — ОДНА ДВЕРЬ (07.11.2026, журнал прода 05–07.11: find_property
 * по ссылке на reel вернул 0, а быстрый путь тот же объект нашёл — у них были два разных разбора).
 * Зовут: find_property (findPropertiesByRef) и быстрый путь помощницы (ai/assistantFastPath.ts).
 * Код сравнивается ТОЧНО (ролик /ABC не находит /ABCD), ищется в ролике карточки
 * (Property.instagramUrl) и в фото-постах (PropertyPhotoPost.permalink). Корзина не находится.
 */
export async function propertyIdsByInstagramLink(text: string, take = 20): Promise<string[]> {
  const codes = instagramLinkCodes(text);
  if (codes.length === 0) return [];
  const exact = (url: string | null) => instagramLinkCodes(url ?? "").some((c) => codes.includes(c));
  const [cards, photoPosts] = await Promise.all([
    prisma.property.findMany({
      where: { deletedAt: null, OR: codes.map((c) => ({ instagramUrl: { contains: c } })) },
      select: { id: true, instagramUrl: true },
      orderBy: [{ createdAt: "desc" }, { id: "desc" }],
      take: take * 4,
    }),
    prisma.propertyPhotoPost.findMany({
      where: { channel: "INSTAGRAM", OR: codes.map((c) => ({ permalink: { contains: c } })) },
      select: { propertyId: true, permalink: true },
      take: take * 4,
    }),
  ]);
  const ids = [
    ...cards.filter((p) => exact(p.instagramUrl)).map((p) => p.id),
    ...photoPosts.filter((p) => exact(p.permalink)).map((p) => p.propertyId),
  ];
  return [...new Set(ids)].slice(0, take);
}

/** Удалённый объект для справки «в Корзине»: без продавца, контакта собственника и описания. */
export const TRASHED_PROPERTY_SELECT = {
  id: true,
  shortId: true,
  title: true,
  deletedAt: true,
  assignedAgentId: true,
  intakeAgentId: true,
  deletedBy: { select: { fullName: true } },
  assignedAgent: { select: { fullName: true } },
  intakeAgent: { select: { fullName: true } },
} satisfies Prisma.PropertySelect;

export type TrashedPropertyRecord = Prisma.PropertyGetPayload<{ select: typeof TRASHED_PROPERTY_SELECT }>;

/**
 * ОБЪЕКТ В КОРЗИНЕ ПО ТОЧНОЙ ССЫЛКЕ (пачка 2, 07.11.2026). Помощница раньше отвечала «не найден»
 * на номер удалённого объекта; теперь — «в Корзине, удалён тогда-то, кем». Кому это можно,
 * решает вызывающий по общему правилу Корзины (lib/trashAccess.ts::canSeeTrashedProperties).
 * Живой объект (deletedAt = null) сюда не попадает: для него обычный findPropertiesByRef.
 */
export async function findTrashedPropertyByRef(ref: string): Promise<TrashedPropertyRecord | null> {
  const exact = parseExactPropertyRef(ref);
  if (!exact) return null;
  return prisma.property.findFirst({
    where: { ...exact, deletedAt: { not: null } },
    select: TRASHED_PROPERTY_SELECT,
  });
}

/**
 * @param ref  что сказал человек
 * @param scope.hideOwnPendingDeleteFor  id автора, чьи объекты с висящей заявкой на
 *   удаление прячем (REST: тому, у кого нет `properties.delete`, — routes/properties/list.ts)
 */
export async function findPropertiesByRef(
  ref: string,
  scope: { hideOwnPendingDeleteFor?: string; limit?: number; viewer?: PropertyRefViewer } = {}
): Promise<PropertyRefResult> {
  const text = ref.trim();
  const limit = Math.min(Math.max(scope.limit ?? 5, 1), 20);
  if (!text) return { kind: "empty", properties: [] };
  if (SOMON_RE.test(text)) return { kind: "somon", properties: [] };

  const base: Prisma.PropertyWhereInput = {
    deletedAt: null,
    ...(scope.hideOwnPendingDeleteFor
      ? { deleteRequests: { none: { status: "PENDING", requestedById: scope.hideOwnPendingDeleteFor } } }
      : {}),
  };
  const load = (where: Prisma.PropertyWhereInput, take = limit) =>
    prisma.property.findMany({
      where: { ...base, ...where },
      include: PROPERTY_REF_INCLUDE,
      omit: { embedding: true, embeddingV2: true },
      orderBy: [{ createdAt: "desc" }, { id: "desc" }],
      take,
    });

  // 0. Внутренний id (из прежнего ответа find_property).
  if (UUID_RE.test(text)) return { kind: "id", properties: await load({ id: text.toLowerCase() }, 1) };

  // 1. Ссылка Instagram: код поста в карточке (ролик) или в фото-посте (карусель) — одна дверь
  // с быстрым путём (propertyIdsByInstagramLink ниже).
  if (instagramLinkCodes(text).length > 0) {
    const ids = await propertyIdsByInstagramLink(text);
    const found = ids.length ? await load({ id: { in: ids } }) : [];
    return { kind: "instagram", properties: found };
  }

  // 2. Номер карточки. «ОБ-000088» с префиксом — только номер; голое «88» — сперва
  // карточка №88, затем объекты со словом «88» в названии/адресу. ПК/ПО/ПР — номер клиента, не объекта.
  const clientCode = await clientCodeRef(text, scope.viewer, (where) => load(where));
  if (clientCode) return clientCode;
  const shortId = objectNumberOf(text);
  const hasPrefix = shortId !== null && !/^\d+$/.test(text.trim());
  const exact = shortId !== null ? await load({ shortId }, 1) : [];
  if (hasPrefix) return { kind: "shortId", properties: exact };

  // 3. Слова — название и адрес (описание не трогаем: адрес, а не «евроремонт»).
  const tokens = toSearchTokens(text);
  const byText =
    tokens.length > 0
      ? await load({
          ...(exact[0] ? { id: { not: exact[0].id } } : {}),
          AND: tokens.map((token) => ({
            OR: toTokenVariants(token).flatMap((variant) => [
              { title: { contains: variant, mode: "insensitive" as const } },
              { address: { contains: variant, mode: "insensitive" as const } },
            ]),
          })),
        })
      : [];
  const properties = [...exact, ...byText].slice(0, limit);
  // Модель срезает «ПР-001299» до «1299» (6 раз из 6): объекта с таким номером нет, но виден продавец с этим номером —
  // не «не найден», а подсказка с его объектами. Выбора и действия нет: решает человек. Чужого продавца не раскрываем.
  if (properties.length === 0 && shortId !== null && /^\d+$/.test(text) && scope.viewer) {
    const seller = await visibleSeller(shortId, scope.viewer);
    const owned = seller ? await load({ sellerClientId: seller.id }) : [];
    if (owned.length) {
      const codes = owned.map((p) => formatPropertyCode(p.shortId)).join(", ");
      return {
        kind: "text",
        properties,
        hintCandidates: owned,
        note: `Объекта ${formatPropertyCode(shortId)} нет. У продавца ${formatClientCode(shortId, "SELLER")} есть ${codes}. Это он?`,
      };
    }
  }
  return { kind: exact.length > 0 ? "shortId" : "text", properties };
}

/**
 * РОВНО ОДИН ОБЪЕКТ — для ЗАПИСЫВАЮЩИХ инструментов помощника (группа «prop»).
 * Тот же разбор, что `findPropertiesByRef` (одна реализация на оба случая, сведено
 * при сборке П3), но для записи строже: неоднозначность и «не найден» — понятный
 * отказ со списком кандидатов, выбирать за человека нельзя (изменится не тот объект).
 *  - номер («ОБ-000088» или голое «88») — только карточка с этим номером; нет её —
 *    «не найден», а не объект со словом «88» в адресе;
 *  - слова короче трёх букв — «не найден» (слишком широко для записи);
 *  - Somon — «в карточке не хранится».
 * Корзина не находится; проданный/снятый — находится, инструмент сам скажет, что с ним можно.
 */
export interface PropertyRefCandidate {
  id: string;
  shortId: number;
  title: string;
  address: string | null;
}

export type PropertyRefResolution =
  | { ok: true; id: string; shortId: number }
  | { ok: false; reason: "NOT_FOUND" | "AMBIGUOUS" | "EMPTY"; message: string; candidates: PropertyRefCandidate[] };

/**
 * КАНДИДАТЫ ДЛЯ ОТВЕТА ЧЕЛОВЕКУ — ОДНО МЕСТО, где название и адрес объекта выходят из двери (ревью 22.12.2026:
 * два одинаковых списка — для слов и для продавца — давали два вывода мимо сторожа). Текст объекта здесь СЫРОЙ:
 * номер собственника в нём встречается, поэтому маска стоит у единственного читателя списка —
 * `resolveRefOrThrow` (ai/assistant/tools/propertyToolSupport.ts) пропускает title и address через
 * `previewPropertyField` (номер закрыт целиком, как в группе, для любого зрителя). Новый читатель `candidates`
 * обязан делать то же. Продавец (ПР) и слова — один и тот же путь.
 */
function candidatesOf(rows: PropertyRefRecord[]): PropertyRefCandidate[] {
  return rows.map((p) => ({ id: p.id, shortId: p.shortId, title: p.title, address: p.address }));
}

/** Предел кандидатов в ответе человеку. */
const CANDIDATES_LIMIT = 5;
const NOT_FOUND_MESSAGE = "Такой объект не найден. Укажите номер ОБ- из карточки.";

export async function resolvePropertyRef(rawRef: string, viewer?: PropertyRefViewer): Promise<PropertyRefResolution> {
  const ref = rawRef.trim();
  if (!ref) return { ok: false, reason: "EMPTY", message: "Укажите номер объекта (например, ОБ-000088).", candidates: [] };
  const notFound = (message = NOT_FOUND_MESSAGE): PropertyRefResolution => ({
    ok: false,
    reason: "NOT_FOUND",
    message,
    candidates: [],
  });

  const found = await findPropertiesByRef(ref, { limit: CANDIDATES_LIMIT, viewer });
  // Номер клиента вместо объекта — не угадываем объект с тем же числом (охота 22.12.2026).
  if (found.kind === "clientCode") return notFound(found.note);
  if (found.kind === "seller") {
    const rows = found.properties;
    if (rows.length === 1) return { ok: true, id: rows[0].id, shortId: rows[0].shortId };
    if (rows.length === 0) return notFound(found.note);
    return {
      ok: false,
      reason: "AMBIGUOUS",
      message: "У этого продавца несколько объектов — уточните номер ОБ-.",
      candidates: candidatesOf(rows),
    };
  }
  if (found.kind === "somon") return notFound("Ссылки Somon в карточке объекта не хранятся — укажите номер ОБ-.");
  // Номер удалённого объекта: «в Корзине», а не «не найден» (пачка 2) — менять его нельзя,
  // пока не восстановят. Справка о Корзине открыта всем сотрудникам (lib/trashAccess.ts).
  const notFoundOrTrashed = async (): Promise<PropertyRefResolution> => {
    const trashed = await findTrashedPropertyByRef(ref);
    if (!trashed && found.hintCandidates?.length) {
      // Подсказка, а не выбор: объект не назначается, человек подтверждает номер сам.
      return { ok: false, reason: "NOT_FOUND", message: found.note ?? NOT_FOUND_MESSAGE, candidates: candidatesOf(found.hintCandidates) };
    }
    if (!trashed) return notFound();
    return notFound(
      `Объект ${formatPropertyCode(trashed.shortId)} в Корзине — менять его нельзя, пока его не восстановят ` +
        "(восстановить может директор, администратор или агент этого объекта).",
    );
  };
  if (found.kind === "id" || found.kind === "shortId") {
    const exact = found.properties[0];
    return exact ? { ok: true, id: exact.id, shortId: exact.shortId } : notFoundOrTrashed();
  }
  // Номер без такой карточки и слишком короткие слова — не угадываем по адресу.
  if (objectNumberOf(ref) !== null) return notFoundOrTrashed();
  if (found.kind === "text" && ref.length < 3) return notFound();

  const rows = found.properties;
  if (rows.length === 1) return { ok: true, id: rows[0].id, shortId: rows[0].shortId };
  if (rows.length > 1) {
    return {
      ok: false,
      reason: "AMBIGUOUS",
      message: "Подходит несколько объектов — уточните номер ОБ-.",
      candidates: candidatesOf(rows),
    };
  }
  return notFound(found.kind === "instagram" ? "По этой ссылке на Instagram объект в CRM не найден." : NOT_FOUND_MESSAGE);
}
