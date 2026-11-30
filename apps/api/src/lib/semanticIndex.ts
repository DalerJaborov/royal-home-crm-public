import path from "node:path";
import { promises as fs } from "node:fs";
import sharp from "sharp";
import { Prisma } from "../generated/prisma/client.js";
import { prisma } from "../db.js";
import {
  EMBEDDING_MODEL_V2,
  cosineSimilarity,
  embedImagesBatch,
  embedText,
  embedTextsBatch,
  stripPhones,
  type EmbeddingRequestOptions,
} from "../ai/embeddings.js";
import { TYPE_RU, formatPrice } from "../ai/seoGenerator.js";
import { uploadsDir } from "../upload.js";
import { automationSwitchOn } from "./automationSwitches.js";
import { EmbeddingBudgetExhausted, embeddingBackgroundAllowed, embeddingTextHash, type EmbeddingLedgerKind } from "./embeddingReindex.js";
import { clearEmbeddingFailures, embedResilient, recordEmbeddingFailures, type ResilientEmbedResult } from "./embeddingFailures.js";
import { logSystemError } from "./systemError.js";
import { describeError } from "./describeError.js";

/**
 * ПОИСК ПО СМЫСЛУ ВНЕ КАРТОЧКИ ОБЪЕКТА (29.11.2026, журнал 2026-11-29-embeddings-stage2). Один механизм на четыре
 * вида записей в одной таблице SemanticEmbedding, одна модель (gemini-embedding-2), один фон, один дневной предел
 * денег (lib/embeddingReindex.ts::embeddingBackgroundAllowed):
 *
 *  - client_profile — пожелания клиента (тип, комнаты, район, бюджет, заметки «что ищет»): похожие клиенты и дубли,
 *    «кому из покупателей предложить объект» (сравнивается с Property.embeddingV2 — то же пространство);
 *  - conversation   — что писал клиент в переписке (только его реплики, последние ~6000 символов);
 *  - call           — расшифровка звонка;
 *  - property_photo — первые фото объекта: дубли и похожие по фото, первый фильтр «наш объект на Somon/Paydo».
 *
 * Номера телефонов вырезаются до отправки в Google (stripPhones). Права — на чтении: агент видит только своих
 * принятых клиентов (тот же предел, что карточка «full», lib/clientCardAccess.ts), руководство — всех.
 *
 * Скорость: косинус в Node (pgvector не вводим, замер 10 000 × 768 — доли секунды, tests/embeddings-v2.test.ts);
 * проход ограничен SEMANTIC_SCAN_PER_KIND самых свежих записей КАЖДОГО вида.
 */
export type SemanticKind = "client_profile" | "conversation" | "call" | "property_photo";
export const SEMANTIC_MODEL = EMBEDDING_MODEL_V2;
/**
 * Записей ВИДА на один проход поиска (самые свежие). Лимит у каждого вида свой (30.11.2026, ревью): раньше был один на
 * все виды, и у директора, которому видны все клиенты, поток переписок вытеснял профили и звонки. Больше — сначала
 * сужать правами/фильтром. Память: ~6 КБ на вектор в Node, максимум по всем видам — порядка 100 МБ на один проход.
 */
export const SEMANTIC_SCAN_PER_KIND: Record<SemanticKind, number> = {
  client_profile: 4000,
  conversation: 4000,
  call: 4000,
  property_photo: 8000,
};
/** Сумма лимитов трёх видов клиентского поиска (для обратной совместимости имени). */
export const SEMANTIC_SCAN_MAX = SEMANTIC_SCAN_PER_KIND.client_profile + SEMANTIC_SCAN_PER_KIND.conversation + SEMANTIC_SCAN_PER_KIND.call;
/** Через сколько дней снова пробуем фото, которого не нашли на диске (файл мог вернуться из бэкапа). */
export const PHOTO_RETRY_SKIPPED_DAYS = 7;
/** Сколько записей фон берёт на вид за минуту. */
export const SEMANTIC_TICK_TEXTS = 20;
export const SEMANTIC_TICK_PHOTOS = 12;
/** Переписка индексируется, когда клиент замолчал хотя бы на столько: не пересчитывать на каждое сообщение. */
export const CONVERSATION_SETTLE_MS = 10 * 60_000;
/** Сколько первых фото объекта индексируем (обычно они и есть «лицо» объекта). */
export const PHOTOS_PER_PROPERTY = 6;
/** Порог «похожие пожелания» / «похожие фото» / «вероятно, то же фото» (ОЦЕНКА: уточнить по живым данным). */
export const SIMILAR_CLIENT_MIN = 0.8;
export const SIMILAR_PHOTO_MIN = 0.85;
export const DUPLICATE_PHOTO_MIN = 0.97;
const PHOTO_MAX_BYTES = 15 * 1024 * 1024;

// ─────────────────────────────── тексты записей ───────────────────────────────

export interface ClientProfileFacts {
  desiredType: string | null;
  desiredRooms: number | null;
  desiredAreaMin: number | null;
  budgetMin: unknown;
  budgetMax: unknown;
  desiredDistrict: { name: string } | null;
  requirementsNotesPlain: string | null;
}

/** Пожелания клиента словами — в том же порядке, что текст объекта (ai/embeddings.ts::propertyEmbeddingText). */
export function clientProfileText(c: ClientProfileFacts): string {
  const budget = c.budgetMax != null ? `до ${formatPrice(Number(c.budgetMax), "TJS")}` : c.budgetMin != null ? `от ${formatPrice(Number(c.budgetMin), "TJS")}` : "";
  const parts = [
    c.desiredType ? TYPE_RU[c.desiredType] ?? c.desiredType : "",
    c.desiredRooms != null ? `${c.desiredRooms}-комнатная` : "",
    c.desiredAreaMin != null ? `от ${c.desiredAreaMin} м²` : "",
    budget,
    c.desiredDistrict?.name ?? "",
    c.requirementsNotesPlain ? stripPhones(c.requirementsNotesPlain) : "",
  ];
  return parts.filter((p) => p.trim().length > 0).join(". ");
}

/** Реплики клиента из BotConversation.messages (role user), последние ~6000 символов, без номеров. */
export function conversationClientText(messages: unknown): string {
  if (!Array.isArray(messages)) return "";
  const lines = messages
    .filter((m): m is { role: string; content: unknown } => !!m && typeof m === "object" && (m as { role?: unknown }).role === "user")
    .map((m) => (typeof m.content === "string" ? m.content.trim() : ""))
    .filter(Boolean);
  return stripPhones(lines.join("\n")).slice(-6000);
}

// ─────────────────────────────── запись ───────────────────────────────

// Время пишется параметром (new Date() — UTC), а не now(): колонки без часового пояса, now() положил бы местное время сервера.
async function saveRow(kind: SemanticKind, refId: string, owner: { clientId?: string | null; propertyId?: string | null }, hash: string, vector: number[]) {
  const now = new Date();
  await prisma.$executeRaw(Prisma.sql`
    INSERT INTO "SemanticEmbedding" ("id", "kind", "refId", "clientId", "propertyId", "model", "textHash", "embedding", "createdAt", "updatedAt")
    VALUES (gen_random_uuid()::text, ${kind}, ${refId}, ${owner.clientId ?? null}, ${owner.propertyId ?? null}, ${SEMANTIC_MODEL}, ${hash},
      ${vector}::double precision[], ${now}, ${now})
    ON CONFLICT ("kind", "refId", "model") DO UPDATE SET "textHash" = EXCLUDED."textHash", "embedding" = EXCLUDED."embedding",
      "clientId" = EXCLUDED."clientId", "propertyId" = EXCLUDED."propertyId", "updatedAt" = ${now}
  `);
}

/**
 * Итог пачки одного вида: недоступность Google — одна строка в журнал и ничего не портим; отвергнутые записи — отсрочка
 * (EmbeddingFailure) и строка в журнал; полученные — записать и забыть прошлые отказы. Возвращает число записанных.
 */
async function settleBatch(
  kind: SemanticKind,
  label: string,
  refIds: readonly string[],
  embedded: ResilientEmbedResult,
  save: (index: number, vector: number[]) => Promise<void>
): Promise<number> {
  if (embedded.transient) {
    void logSystemError("ai", `Поиск по смыслу (${label}): Google недоступен, повтор через минуту — ${embedded.error ?? "причина не названа"}`, { dedupKey: `embeddings-transient:${kind}` });
    return 0;
  }
  if (embedded.rejected.length > 0) {
    const ids = embedded.rejected.map((i) => refIds[i]);
    await recordEmbeddingFailures(kind, SEMANTIC_MODEL, ids, embedded.error ?? "Google отверг запись");
    void logSystemError("ai", `Поиск по смыслу (${label}): Google отверг ${ids.length} запис(ь/ей), отложено на час и дольше: ${ids.slice(0, 5).join(", ")} — ${embedded.error ?? ""}`, { dedupKey: `embeddings-rejected:${kind}` });
  }
  const savedIds: string[] = [];
  for (const [i, vector] of embedded.vectors.entries()) {
    if (!vector) continue;
    await save(i, vector);
    savedIds.push(refIds[i]);
  }
  await clearEmbeddingFailures(kind, SEMANTIC_MODEL, savedIds);
  return savedIds.length;
}

/** Тексты одного вида: неизменённые — только отметка, пустые — пустой вектор, остальные — одной пачкой. */
async function indexTexts(kind: Exclude<SemanticKind, "property_photo">, rows: { refId: string; clientId: string | null; text: string; storedHash: string | null }[]) {
  const toEmbed: typeof rows = [];
  for (const row of rows) {
    const hash = row.text ? embeddingTextHash(row.text) : "";
    if (row.storedHash === hash || !row.text) {
      // Пусто или не изменилось — отметить «проверено» без вызова Google (пустой вектор поиск пропускает).
      if (row.storedHash === hash) {
        await prisma.$executeRaw(Prisma.sql`UPDATE "SemanticEmbedding" SET "updatedAt" = ${new Date()} WHERE "kind" = ${kind} AND "refId" = ${row.refId} AND "model" = ${SEMANTIC_MODEL}`);
      } else {
        await saveRow(kind, row.refId, { clientId: row.clientId }, "", []);
      }
      continue;
    }
    toEmbed.push(row);
  }
  if (toEmbed.length === 0) return 0;
  const embedded = await embedResilient(toEmbed.length, (indices, report) =>
    embedTextsBatch(indices.map((i) => toEmbed[i].text), "RETRIEVAL_DOCUMENT", { model: SEMANTIC_MODEL, ledger: kind, report, quiet: true })
  );
  return settleBatch(kind, kind, toEmbed.map((r) => r.refId), embedded, (i, vector) =>
    saveRow(kind, toEmbed[i].refId, { clientId: toEmbed[i].clientId }, embeddingTextHash(toEmbed[i].text), vector)
  );
}

async function indexClientProfiles(): Promise<number> {
  const now = new Date();
  // Отвергнутые Google клиенты ждут отсрочки (retryAfter) или правки карточки (lib/embeddingFailures.ts) — не стоят первыми вечно.
  const due = await prisma.$queryRaw<{ id: string; textHash: string | null }[]>(Prisma.sql`
    SELECT c."id", e."textHash" FROM "Client" c
    LEFT JOIN "SemanticEmbedding" e ON e."kind" = 'client_profile' AND e."refId" = c."id" AND e."model" = ${SEMANTIC_MODEL}
    LEFT JOIN "EmbeddingFailure" f ON f."kind" = 'client_profile' AND f."refId" = c."id" AND f."model" = ${SEMANTIC_MODEL}
    WHERE c."deletedAt" IS NULL AND (e."id" IS NULL OR e."updatedAt" < c."updatedAt")
      AND (f."refId" IS NULL OR f."retryAfter" <= ${now} OR f."updatedAt" < c."updatedAt")
    ORDER BY (e."id" IS NULL) DESC, c."updatedAt" DESC, c."id" ASC LIMIT ${SEMANTIC_TICK_TEXTS}
  `);
  if (due.length === 0) return 0;
  const clients = await prisma.client.findMany({
    where: { id: { in: due.map((d) => d.id) } },
    select: { id: true, desiredType: true, desiredRooms: true, desiredAreaMin: true, budgetMin: true, budgetMax: true,
      requirementsNotesPlain: true, desiredDistrict: { select: { name: true } } },
  });
  const stored = new Map(due.map((d) => [d.id, d.textHash]));
  return indexTexts("client_profile", clients.map((c) => ({ refId: c.id, clientId: c.id, text: clientProfileText(c), storedHash: stored.get(c.id) ?? null })));
}

async function indexConversations(now: Date): Promise<number> {
  const settledBefore = new Date(now.getTime() - CONVERSATION_SETTLE_MS);
  const due = await prisma.$queryRaw<{ id: string; textHash: string | null }[]>(Prisma.sql`
    SELECT b."id", e."textHash" FROM "BotConversation" b
    LEFT JOIN "SemanticEmbedding" e ON e."kind" = 'conversation' AND e."refId" = b."id" AND e."model" = ${SEMANTIC_MODEL}
    LEFT JOIN "EmbeddingFailure" f ON f."kind" = 'conversation' AND f."refId" = b."id" AND f."model" = ${SEMANTIC_MODEL}
    WHERE b."clientId" IS NOT NULL AND b."updatedAt" < ${settledBefore} AND (e."id" IS NULL OR e."updatedAt" < b."updatedAt")
      AND (f."refId" IS NULL OR f."retryAfter" <= ${now} OR f."updatedAt" < b."updatedAt")
    ORDER BY (e."id" IS NULL) DESC, b."updatedAt" DESC, b."id" ASC LIMIT ${SEMANTIC_TICK_TEXTS}
  `);
  if (due.length === 0) return 0;
  const rows = await prisma.botConversation.findMany({ where: { id: { in: due.map((d) => d.id) } }, select: { id: true, clientId: true, messages: true } });
  const stored = new Map(due.map((d) => [d.id, d.textHash]));
  return indexTexts("conversation", rows.map((r) => ({ refId: r.id, clientId: r.clientId, text: conversationClientText(r.messages), storedHash: stored.get(r.id) ?? null })));
}

async function indexCalls(): Promise<number> {
  // Расшифровка звонка после записи не меняется — берём только ещё не проиндексированные.
  const due = await prisma.$queryRaw<{ id: string }[]>(Prisma.sql`
    SELECT i."id" FROM "Interaction" i
    LEFT JOIN "SemanticEmbedding" e ON e."kind" = 'call' AND e."refId" = i."id" AND e."model" = ${SEMANTIC_MODEL}
    LEFT JOIN "EmbeddingFailure" f ON f."kind" = 'call' AND f."refId" = i."id" AND f."model" = ${SEMANTIC_MODEL}
    WHERE i."type" = 'CALL' AND (i."transcriptRu" IS NOT NULL OR i."transcript" IS NOT NULL) AND e."id" IS NULL
      AND (f."refId" IS NULL OR f."retryAfter" <= ${new Date()})
    ORDER BY i."createdAt" DESC, i."id" ASC LIMIT ${SEMANTIC_TICK_TEXTS}
  `);
  if (due.length === 0) return 0;
  const rows = await prisma.interaction.findMany({ where: { id: { in: due.map((d) => d.id) } }, select: { id: true, clientId: true, transcript: true, transcriptRu: true } });
  return indexTexts("call", rows.map((r) => ({ refId: r.id, clientId: r.clientId, text: stripPhones((r.transcriptRu ?? r.transcript ?? "").trim()).slice(0, 6000), storedHash: null })));
}

/**
 * Путь файла на диске по адресу из базы (30.11.2026, ревью): `/uploads/<имя>` и `/uploads/thumbs/<имя>` — подпапка
 * сохраняется (раньше бралось только имя файла, и миниатюра из thumbs/ не находилась никогда). Выход за uploadsDir
 * (../) — отказ.
 */
export function photoDiskPath(url: string): string | null {
  let clean = url.split("?")[0].split("#")[0];
  try { clean = decodeURIComponent(clean); } catch { /* оставляем как есть */ }
  const marker = "/uploads/";
  const at = clean.lastIndexOf(marker);
  const relative = at >= 0 ? clean.slice(at + marker.length) : path.basename(clean);
  if (!relative || relative.endsWith("/")) return null;
  const full = path.resolve(uploadsDir, relative);
  return full.startsWith(uploadsDir + path.sep) ? full : null;
}

type PhotoLoad = { status: "ok"; data: Buffer } | { status: "missing" | "too-large" | "unreadable" };

/** Фото с диска, приведённое к JPEG 512 px: дёшево по сети, принимается моделью. */
async function photoJpeg(url: string): Promise<PhotoLoad> {
  const file = photoDiskPath(url);
  if (!file) return { status: "missing" };
  let size: number;
  try {
    const stat = await fs.stat(file);
    if (!stat.isFile()) return { status: "missing" };
    size = stat.size;
  } catch {
    return { status: "missing" };
  }
  if (size > PHOTO_MAX_BYTES) return { status: "too-large" };
  try {
    return { status: "ok", data: await sharp(file).rotate().resize(512, 512, { fit: "inside", withoutEnlargement: true }).jpeg({ quality: 80 }).toBuffer() };
  } catch {
    return { status: "unreadable" };
  }
}

async function indexPhotos(): Promise<number> {
  const now = new Date();
  const retrySkippedBefore = new Date(now.getTime() - PHOTO_RETRY_SKIPPED_DAYS * 86_400_000);
  const due = await prisma.$queryRaw<{ id: string; propertyId: string; url: string; thumbUrl: string }[]>(Prisma.sql`
    SELECT p."id", p."propertyId", p."url", p."thumbUrl" FROM (
      SELECT ph.*, row_number() OVER (PARTITION BY ph."propertyId" ORDER BY ph."order" ASC, ph."id" ASC) AS rn
      FROM "PropertyPhoto" ph JOIN "Property" pr ON pr."id" = ph."propertyId" AND pr."deletedAt" IS NULL
    ) p
    LEFT JOIN "SemanticEmbedding" e ON e."kind" = 'property_photo' AND e."refId" = p."id" AND e."model" = ${SEMANTIC_MODEL}
    LEFT JOIN "EmbeddingFailure" f ON f."kind" = 'property_photo' AND f."refId" = p."id" AND f."model" = ${SEMANTIC_MODEL}
    WHERE p.rn <= ${PHOTOS_PER_PROPERTY}
      AND (e."id" IS NULL OR (e."textHash" LIKE 'skip:%' AND e."updatedAt" < ${retrySkippedBefore}))
      AND (f."refId" IS NULL OR f."retryAfter" <= ${now})
    ORDER BY p."propertyId" ASC, p.rn ASC LIMIT ${SEMANTIC_TICK_PHOTOS}
  `);
  if (due.length === 0) return 0;
  const images: { row: (typeof due)[number]; data: Buffer }[] = [];
  for (const row of due) {
    // Миниатюра легче и для смысла её хватает; нет файла — оригинал. Не вышло ни там, ни там — запись с ПОМЕТКОЙ причины
    // («skip:…», вектор пустой, поиск её пропускает) и новая попытка через неделю, а не вечное «проверено».
    const thumb = await photoJpeg(row.thumbUrl);
    const loaded = thumb.status === "ok" ? thumb : await photoJpeg(row.url);
    if (loaded.status === "ok") images.push({ row, data: loaded.data });
    else await saveRow("property_photo", row.id, { propertyId: row.propertyId }, `skip:${loaded.status === "missing" && thumb.status === "too-large" ? "too-large" : loaded.status}`, []);
  }
  if (images.length === 0) return 0;
  const embedded = await embedResilient(images.length, (indices, report) =>
    embedImagesBatch(indices.map((i) => ({ data: images[i].data, mimeType: "image/jpeg" as const })), { ledger: "property_photo", report, quiet: true })
  );
  return settleBatch("property_photo", "фото объектов", images.map((i) => i.row.id), embedded, (i, vector) =>
    saveRow("property_photo", images[i].row.id, { propertyId: images[i].row.propertyId }, embeddingTextHash(images[i].row.url), vector)
  );
}

export interface SemanticTickResult {
  profiles: number;
  conversations: number;
  calls: number;
  photos: number;
  knowledge: number;
}

/**
 * База знаний Шабнам: одобренные правила компании — в индекс сами (раньше только по просьбе оператора). Тот же
 * строгий путь ai/assistant/knowledgeSemantic.ts (сверка ревизии и текста до и после платного вызова), модель —
 * прежняя (индекс знаний живёт на gemini-embedding-001). Перед каждым вызовом — дневной предел фона.
 */
async function indexKnowledge(): Promise<number> {
  const { knowledgeSemanticIndexEnabled, pendingKnowledgeIndex, indexCompanyKnowledge } = await import("../ai/assistant/knowledgeSemantic.js");
  if (!knowledgeSemanticIndexEnabled()) return 0;
  const rows = await pendingKnowledgeIndex();
  if (rows.length === 0) return 0;
  const result = await indexCompanyKnowledge(rows.map((r) => ({ id: r.id, revision: r.revision })), {
    // Расходы базы знаний идут в дневной предел отдельной статьёй `embeddings-batch:knowledge` (раньше — `embeddings:…`, мимо предела).
    ledger: "knowledge",
    beforeAttempt: async () => {
      if (!(await embeddingBackgroundAllowed("knowledge"))) throw new EmbeddingBudgetExhausted("Дневной предел фоновых векторов выбран");
    },
  });
  return result.indexed;
}

/**
 * Один шаг фона на все виды (крон embedding-reindex, после объектов). Каждый вид — за своим рубильником и со своей долей
 * дневного предела (embeddingReindex.ts::EMBEDDING_KIND_SHARE): порядок — база знаний (мала, но нужна Шабнам), пожелания,
 * переписка, звонки, фото; вид, выбравший свою долю, не мешает остальным.
 */
export async function reindexSemanticTick(now: Date = new Date()): Promise<SemanticTickResult> {
  const result: SemanticTickResult = { profiles: 0, conversations: 0, calls: 0, photos: 0, knowledge: 0 };
  const step = async (label: string, ledger: EmbeddingLedgerKind, run: () => Promise<number>, key: keyof SemanticTickResult) => {
    // Предел денег проверяется перед каждым видом: упёрлись посреди шага — остальные ждут завтра (или своей доли).
    if (!(await embeddingBackgroundAllowed(ledger))) return;
    try {
      result[key] = await run();
    } catch (err) {
      if (err instanceof EmbeddingBudgetExhausted) return;
      void logSystemError("ai", `Поиск по смыслу: индексация «${label}» не прошла: ${describeError(err)}`);
    }
  };
  const [profilesOn, buyerOn, conversationsOn, photosOn, knowledgeOn] = await Promise.all([
    automationSwitchOn("similarClientsHintEnabled"),
    automationSwitchOn("propertyBuyerMatchHintEnabled"),
    automationSwitchOn("semanticConversationSearchEnabled"),
    automationSwitchOn("propertyPhotoEmbeddingsEnabled"),
    automationSwitchOn("shabnamSemanticKnowledgeEnabled"),
  ]);
  if (knowledgeOn) await step("база знаний Шабнам", "knowledge", indexKnowledge, "knowledge");
  // Пожелания нужны и поиску по переписке (ищем «по клиенту» целиком), и подсказкам.
  if (profilesOn || buyerOn || conversationsOn) await step("пожелания клиентов", "client_profile", indexClientProfiles, "profiles");
  if (conversationsOn) {
    await step("переписка", "conversation", () => indexConversations(now), "conversations");
    await step("звонки", "call", indexCalls, "calls");
  }
  if (photosOn) await step("фото объектов", "property_photo", indexPhotos, "photos");
  return result;
}

// ─────────────────────────────── чтение ───────────────────────────────

interface StoredRow {
  refId: string;
  clientId: string | null;
  propertyId: string | null;
  embedding: number[];
}

/** Самые свежие записи каждого вида — со своим лимитом на вид (SEMANTIC_SCAN_PER_KIND): один вид не вытесняет другой. */
async function loadRows(kinds: SemanticKind[], where: Prisma.Sql = Prisma.empty): Promise<(StoredRow & { kind: SemanticKind })[]> {
  const perKind = await Promise.all(
    kinds.map((kind) =>
      prisma.$queryRaw<(StoredRow & { kind: SemanticKind })[]>(Prisma.sql`
        SELECT "kind", "refId", "clientId", "propertyId", "embedding" FROM "SemanticEmbedding"
        WHERE "kind" = ${kind} AND "model" = ${SEMANTIC_MODEL} AND cardinality("embedding") > 0 ${where}
        ORDER BY "updatedAt" DESC LIMIT ${SEMANTIC_SCAN_PER_KIND[kind]}
      `)
    )
  );
  return perKind.flat();
}

/** Чьих клиентов можно показывать: undefined — всех (руководство); id агента — только его принятых. */
export type ClientScope = string | undefined;

async function visibleClientIds(ids: string[], scope: ClientScope, extra: Prisma.ClientWhereInput = {}): Promise<Set<string>> {
  if (ids.length === 0) return new Set();
  const rows = await prisma.client.findMany({
    where: { id: { in: ids }, deletedAt: null, ...extra, ...(scope ? { assignedAgentId: scope, acceptedAt: { not: null } } : {}) },
    select: { id: true },
  });
  return new Set(rows.map((r) => r.id));
}

export interface ClientMeaningMatch {
  clientId: string;
  score: number;
  /** Где нашлось лучше всего: в переписке, в звонке или в пожеланиях. */
  matchedIn: "conversation" | "call" | "client_profile";
}

/**
 * «Кто из клиентов спрашивал про ипотеку», «звонок, где жаловались на шум». Один вектор запроса, лучший балл на
 * клиента по всем его записям. Права — до ответа: чужие клиенты агента не попадают даже в счёт.
 */
export async function semanticClientSearch(
  query: string,
  options: { scope: ClientScope; limit?: number; embedding?: EmbeddingRequestOptions }
): Promise<ClientMeaningMatch[]> {
  const trimmed = stripPhones(query.trim());
  if (!trimmed || !(await automationSwitchOn("semanticConversationSearchEnabled"))) return [];
  const vector = await embedText(trimmed, "RETRIEVAL_QUERY", { ...options.embedding, model: SEMANTIC_MODEL });
  if (!vector) return [];
  // Агенту сужаем проход сразу по его клиентам — и быстрее, и чужие векторы не читаются вовсе.
  const scopeSql = options.scope
    ? Prisma.sql`AND "clientId" IN (SELECT "id" FROM "Client" WHERE "assignedAgentId" = ${options.scope} AND "acceptedAt" IS NOT NULL AND "deletedAt" IS NULL)`
    : Prisma.sql`AND "clientId" IS NOT NULL`;
  const rows = await loadRows(["conversation", "call", "client_profile"], scopeSql);
  const best = new Map<string, ClientMeaningMatch>();
  for (const row of rows) {
    if (!row.clientId) continue;
    const score = cosineSimilarity(vector, row.embedding);
    const prev = best.get(row.clientId);
    if (!prev || score > prev.score) best.set(row.clientId, { clientId: row.clientId, score, matchedIn: row.kind as ClientMeaningMatch["matchedIn"] });
  }
  const ranked = [...best.values()].sort((a, b) => b.score - a.score).slice(0, Math.max((options.limit ?? 8) * 3, 24));
  const allowed = await visibleClientIds(ranked.map((r) => r.clientId), options.scope);
  return ranked.filter((r) => allowed.has(r.clientId)).slice(0, options.limit ?? 8);
}

export interface SimilarClientHint {
  clientId: string;
  score: number;
  /** Одно имя и другой канал — «возможно, тот же человек». Только подсказка: не сливаем. */
  possibleDuplicate: boolean;
}

function firstNameKey(name: string | null | undefined): string {
  return (name ?? "").trim().toLowerCase().replace(/ё/g, "е").split(/\s+/)[0] ?? "";
}

/** Похожие по пожеланиям клиенты (подсказка агенту) и вероятные дубли из другого канала. */
export async function similarClients(clientId: string, scope: ClientScope, limit = 5): Promise<SimilarClientHint[]> {
  if (!(await automationSwitchOn("similarClientsHintEnabled"))) return [];
  const own = await prisma.$queryRaw<{ embedding: number[] }[]>(Prisma.sql`
    SELECT "embedding" FROM "SemanticEmbedding" WHERE "kind" = 'client_profile' AND "refId" = ${clientId} AND "model" = ${SEMANTIC_MODEL}
      AND cardinality("embedding") > 0 LIMIT 1
  `);
  if (!own[0]) return [];
  const rows = await loadRows(["client_profile"], Prisma.sql`AND "refId" <> ${clientId}`);
  const ranked = rows
    .map((r) => ({ clientId: r.refId, score: cosineSimilarity(own[0].embedding, r.embedding) }))
    .filter((r) => r.score >= SIMILAR_CLIENT_MIN)
    .sort((a, b) => b.score - a.score)
    .slice(0, limit * 4);
  const allowed = await visibleClientIds(ranked.map((r) => r.clientId), scope);
  const visible = ranked.filter((r) => allowed.has(r.clientId)).slice(0, limit);
  if (visible.length === 0) return [];
  const people = await prisma.client.findMany({ where: { id: { in: [clientId, ...visible.map((v) => v.clientId)] } }, select: { id: true, fullName: true, source: true } });
  const byId = new Map(people.map((p) => [p.id, p]));
  const me = byId.get(clientId);
  return visible.map((v) => {
    const other = byId.get(v.clientId);
    const sameName = !!me && !!other && firstNameKey(me.fullName).length > 1 && firstNameKey(me.fullName) === firstNameKey(other.fullName);
    return { ...v, possibleDuplicate: sameName && me?.source !== other?.source };
  });
}

export interface BuyerMatchHint {
  clientId: string;
  score: number;
}

/** Новый объект → покупатели, чьи пожелания ближе всего к его описанию (Property.embeddingV2 ↔ client_profile). */
export async function buyerMatchesForProperty(propertyId: string, scope: ClientScope, limit = 10): Promise<BuyerMatchHint[] | null> {
  if (!(await automationSwitchOn("propertyBuyerMatchHintEnabled"))) return [];
  const property = await prisma.property.findFirst({ where: { id: propertyId, deletedAt: null }, select: { embeddingV2: true, embeddingV2UpdatedAt: true } });
  // null — вектора объекта ещё нет (фон посчитает в течение минуты); [] — посчитан, но подсказывать некого.
  if (!property?.embeddingV2UpdatedAt || property.embeddingV2.length === 0) return null;
  const rows = await loadRows(["client_profile"]);
  const ranked = rows
    .map((r) => ({ clientId: r.refId, score: cosineSimilarity(property.embeddingV2, r.embedding) }))
    .sort((a, b) => b.score - a.score)
    .slice(0, limit * 4);
  // Покупатели: продавцу объект не предлагают (кроме «продаёт и покупает» — dualIntent).
  const allowed = await visibleClientIds(ranked.map((r) => r.clientId), scope, { OR: [{ kind: { not: "SELLER" } }, { dualIntent: true }] });
  return ranked.filter((r) => allowed.has(r.clientId)).slice(0, limit);
}

export interface PhotoLookalike {
  propertyId: string;
  score: number;
  /** Почти то же фото — вероятный дубль объекта (другая карточка того же жилья). */
  probableDuplicate: boolean;
}

/** Лучшее совпадение каждого чужого объекта с данными векторами фото. */
function rankPhotoLookalikes(vectors: number[][], rows: StoredRow[], excludePropertyId?: string, limit = 8): PhotoLookalike[] {
  const best = new Map<string, number>();
  for (const row of rows) {
    if (!row.propertyId || row.propertyId === excludePropertyId) continue;
    let top = best.get(row.propertyId) ?? -1;
    for (const v of vectors) top = Math.max(top, cosineSimilarity(v, row.embedding));
    best.set(row.propertyId, top);
  }
  return [...best.entries()]
    .filter(([, score]) => score >= SIMILAR_PHOTO_MIN)
    .sort((a, b) => b[1] - a[1])
    .slice(0, limit)
    .map(([propertyId, score]) => ({ propertyId, score, probableDuplicate: score >= DUPLICATE_PHOTO_MIN }));
}

async function liveProperties(ids: string[]): Promise<Set<string>> {
  if (ids.length === 0) return new Set();
  const rows = await prisma.property.findMany({ where: { id: { in: ids }, deletedAt: null }, select: { id: true } });
  return new Set(rows.map((r) => r.id));
}

/** Похожие объекты и вероятные дубли по фото. null — у объекта ещё нет векторов фото. */
export async function similarPropertiesByPhoto(propertyId: string, limit = 8): Promise<PhotoLookalike[] | null> {
  if (!(await automationSwitchOn("propertyPhotoEmbeddingsEnabled"))) return [];
  const own = await loadRows(["property_photo"], Prisma.sql`AND "propertyId" = ${propertyId}`);
  if (own.length === 0) return null;
  const others = await loadRows(["property_photo"], Prisma.sql`AND "propertyId" <> ${propertyId}`);
  const ranked = rankPhotoLookalikes(own.map((r) => r.embedding), others, propertyId, limit * 2);
  const live = await liveProperties(ranked.map((r) => r.propertyId));
  return ranked.filter((r) => live.has(r.propertyId)).slice(0, limit);
}

/**
 * ТОЧКА ПОДКЛЮЧЕНИЯ «НАШ ОБЪЕКТ НА SOMON/PAYDO» (не подключена здесь нарочно): первый дешёвый фильтр по фото
 * чужого объявления — наши объекты с похожими фото. Дальше проверку «глазами» Gemini делает ветка
 * feat/shabnam-roles-28-11 (lib/market/*); там же решают, звать ли её. Здесь — только кандидаты.
 */
export async function photoLookalikeCandidates(images: readonly Buffer[], limit = 5): Promise<PhotoLookalike[]> {
  if (images.length === 0 || !(await automationSwitchOn("propertyPhotoEmbeddingsEnabled"))) return [];
  const jpegs = await Promise.all(images.slice(0, 6).map((b) => sharp(b).resize(512, 512, { fit: "inside", withoutEnlargement: true }).jpeg({ quality: 80 }).toBuffer().catch(() => null)));
  const ready = jpegs.filter((b) => b !== null) as Buffer[];
  const vectors = (await embedImagesBatch(ready.map((data) => ({ data, mimeType: "image/jpeg" as const })))).filter((v): v is number[] => v !== null);
  if (vectors.length === 0) return [];
  const rows = await loadRows(["property_photo"]);
  const ranked = rankPhotoLookalikes(vectors, rows, undefined, limit * 2);
  const live = await liveProperties(ranked.map((r) => r.propertyId));
  return ranked.filter((r) => live.has(r.propertyId)).slice(0, limit);
}
