import { PROPERTY_PIPELINE_STATUSES, formatPropertyCode, type PropertyStatus } from "@royal-home/shared";
import { z } from "zod";
import { prisma } from "../../../db.js";
import { Prisma } from "../../../generated/prisma/client.js";
import { dushanbeDateTimeString } from "../../../lib/dushanbeTime.js";
import { PROPERTY_STATUS_LABEL_RU } from "../../../lib/propertyAutoStatus.js";
import { saleBlockerAdvice, type SaleBlockerAdvice } from "../../../lib/propertyCompleteEditing.js";
import { propertyOwnerWhere } from "../../../lib/propertyOwner.js";
import { findPropertiesByRef } from "../../../lib/propertyRefLookup.js";
import { VIDEO_HANDOFF_PUBLISH_JOB_TYPE } from "../../../lib/videoHandoff.js";
import { latestJobsBySubject } from "../../../jobs/jobHistory.js";
import { propertyHref } from "./propertyPresenter.js";
import type { AssistantActor } from "../actor.js";
import type { AssistantReadToolPlugin } from "./types.js";
import { propertyField } from "./propertyText.js";

const argsSchema = z.object({
  ref: z.string().trim().min(1).max(300).optional(),
  scope: z.enum(["mine", "queue"]).optional(),
}).refine(({ ref, scope }) => Boolean(ref) !== Boolean(scope));

// Same visibility as GET /marketing/editor-queue. Other employees can list their own objects.
const queueRoles = new Set(["EDITOR"]);
const listLimit = 8;
const select = {
  id: true,
  shortId: true,
  title: true,
  status: true,
  stageEnteredAt: true,
  videoHandoffStatus: true,
  videoHandoffSentAt: true,
  videoHandoffDeliveredAt: true,
  videoHandoffReceivedAt: true,
  videoHandoffFinalPath: true,
  videoHandoffDispatchStartedAt: true,
  videoHandoffDispatchAttempts: true,
  videoHandoffManualSince: true,
  videoHandoffHeldAt: true,
  videoHandoffRemakeReason: true,
  scheduledPublishAt: true,
  clipReviewStatus: true,
  clipReviewRequestedAt: true,
  clipReviewDecidedAt: true,
  autoMontageStatus: true,
  autoMontageUpdatedAt: true,
} satisfies Prisma.PropertySelect;

type WorkRow = Prisma.PropertyGetPayload<{ select: typeof select }>;
type PublishJobStatus = "PENDING" | "RUNNING" | "GIVEN_UP" | "SKIPPED";

function since(at: Date | null, now: Date) {
  if (!at || at > now) return null;
  const hours = Math.floor((now.getTime() - at.getTime()) / 3_600_000);
  return { sinceDushanbe: dushanbeDateTimeString(at), elapsedDays: Math.floor(hours / 24), elapsedHours: hours };
}

export function summarizePropertyWork(row: WorkRow, now: Date, publishJobStatus?: PublishJobStatus) {
  const manual = row.videoHandoffStatus;
  if (manual === "QUEUED") {
    return {
      phase: row.videoHandoffHeldAt ? "EDITOR_QUEUE_ON_HOLD" : "WAITING_FOR_EDITOR",
      elapsed: since(row.videoHandoffSentAt, now),
      remake: Boolean(row.videoHandoffRemakeReason),
    };
  }
  if (manual === "SENT_TO_EDITOR") {
    if (row.videoHandoffManualSince) return { phase: "WAITING_FOR_MANUAL_UPLOAD", elapsed: since(row.videoHandoffManualSince, now) };
    if (!row.videoHandoffDeliveredAt) {
      const startedAt = row.videoHandoffDispatchStartedAt;
      const sending = startedAt && now.getTime() - startedAt.getTime() < 15 * 60_000;
      return {
        phase: sending ? "SENDING_TO_EDITOR" : "EDITOR_DELIVERY_UNCONFIRMED",
        elapsed: since(row.videoHandoffSentAt, now),
        earlierDeliveryAttempts: row.videoHandoffDispatchAttempts,
      };
    }
    return { phase: "WITH_EDITOR", elapsed: since(row.videoHandoffDeliveredAt, now), remake: Boolean(row.videoHandoffRemakeReason) };
  }
  if (row.status !== "EDITING") return { phase: row.status, elapsed: since(row.stageEnteredAt, now) };
  // Принятый ролик на проверке (17.11.2026, волна 2): раньше ветка RECEIVED ниже стояла первой и
  // называла такой ролик «принят, публикация не завершена», а «ждёт решения» не достигалось никогда —
  // при включённой проверке задания публикации нет, пока ролик не одобрят (lib/clipReview.ts).
  if (row.clipReviewStatus === "PENDING" && manual === "RECEIVED") {
    return { phase: "FINAL_VIDEO_UNDER_REVIEW", elapsed: since(row.clipReviewRequestedAt ?? row.videoHandoffReceivedAt, now) };
  }
  if (manual === "RECEIVED" && row.videoHandoffReceivedAt && row.videoHandoffFinalPath) {
    const phases = {
      PENDING: "PUBLICATION_PENDING",
      RUNNING: "PUBLISHING",
      GIVEN_UP: "PUBLICATION_FAILED",
      SKIPPED: "PUBLICATION_SKIPPED",
    } as const;
    return {
      phase: publishJobStatus ? phases[publishJobStatus] : "FINAL_VIDEO_RECEIVED",
      elapsed: since(row.videoHandoffReceivedAt, now),
      scheduledAtDushanbe: row.scheduledPublishAt ? dushanbeDateTimeString(row.scheduledPublishAt) : null,
    };
  }
  if (row.clipReviewStatus === "REJECTED") return { phase: "FINAL_VIDEO_REJECTED", elapsed: since(row.clipReviewDecidedAt, now) };
  if (row.clipReviewStatus === "PENDING") return { phase: "FINAL_VIDEO_UNDER_REVIEW", elapsed: since(row.clipReviewRequestedAt, now) };
  if (row.autoMontageStatus !== "NONE") {
    // These fields retain earlier cycles. An old render cannot explain a newly entered stage.
    const at = row.autoMontageUpdatedAt;
    if (at && (!row.stageEnteredAt || at >= row.stageEnteredAt)) {
      return { phase: `AUTO_MONTAGE_${row.autoMontageStatus}`, elapsed: since(at, now) };
    }
  }
  return { phase: "EDITING_PATH_UNCONFIRMED", elapsed: since(row.stageEnteredAt, now) };
}

/** Готовый ролик словами, с давностью: «принят 11 дн. назад», а не код фазы. */
function clipSentence(phase: string, elapsedDays: number | null): string {
  const ago = elapsedDays === null ? "" : elapsedDays === 0 ? " (сегодня)" : ` (${elapsedDays} дн. назад)`;
  switch (phase) {
    case "WAITING_FOR_EDITOR": return `исходники ждут очереди у монтажёра${ago}`;
    case "EDITOR_QUEUE_ON_HOLD": return "очередь монтажёра на паузе";
    case "SENDING_TO_EDITOR": return "исходники сейчас отправляются монтажёру";
    case "EDITOR_DELIVERY_UNCONFIRMED": return `исходники отправлены, но доставка монтажёру не подтверждена${ago}`;
    case "WITH_EDITOR": return `ролик сейчас у монтажёра${ago}`;
    case "WAITING_FOR_MANUAL_UPLOAD": return `ждём, когда монтажёр загрузит готовый ролик вручную${ago}`;
    case "FINAL_VIDEO_UNDER_REVIEW": return "готовый ролик ждёт решения агента: принять или вернуть на правку";
    case "FINAL_VIDEO_REJECTED": return "готовый ролик отклонён — нужен новый";
    case "FINAL_VIDEO_RECEIVED":
    case "PUBLICATION_PENDING":
    case "PUBLISHING": return `готовый ролик принят${ago}, публикация в Instagram ещё не завершена`;
    case "PUBLICATION_FAILED": return `готовый ролик принят${ago}, но публикация в Instagram не удалась`;
    case "PUBLICATION_SKIPPED": return `готовый ролик принят${ago}, автопубликация в соцсети пропущена`;
    default: return phase.startsWith("AUTO_MONTAGE_") ? "идёт автомонтаж ролика" : "готового ролика пока нет";
  }
}

export interface SaleReadiness {
  inSale: false;
  stage: string;
  /** На монтаже и всё для продажи есть: объект можно выводить кнопкой «Готово» (complete_property_editing). */
  readyForSale: boolean;
  blockers: SaleBlockerAdvice[];
  video: string;
  nextStep: string;
}

const PIPELINE: readonly string[] = PROPERTY_PIPELINE_STATUSES;

/**
 * ПОЧЕМУ ОБЪЕКТ ЕЩЁ НЕ В ПРОДАЖЕ (17.11.2026, живой случай ОБ-000193: помощница не знала причины и
 * предлагала заявку «сменить статус»). Только для объекта в конвейере: причины — те же условия,
 * что у кнопки «Готово» (`blockersForSale` через `saleBlockerAdvice`), состояние ролика словами и
 * следующий шаг. Вне конвейера — null.
 */
export function describeSaleReadiness(
  row: { status: string; instagramUrl: string | null },
  photoCount: number,
  work: { phase: string; elapsed?: { elapsedDays: number } | null },
): SaleReadiness | null {
  if (!PIPELINE.includes(row.status)) return null;
  const stage = PROPERTY_STATUS_LABEL_RU[row.status as PropertyStatus];
  const blockers = saleBlockerAdvice({ instagramUrl: row.instagramUrl, photoCount });
  const video = clipSentence(work.phase, work.elapsed?.elapsedDays ?? null);
  const base = { inSale: false as const, stage, blockers, video };
  if (row.status !== "EDITING") {
    return {
      ...base,
      readyForSale: false,
      nextStep: `Объект ещё готовится, этап «${stage}»: в продажу он выйдет после монтажа. Этапы подготовки двигает маркетинг, заявку на смену статуса не подавай.`,
    };
  }
  if (blockers.length === 0) {
    return {
      ...base,
      readyForSale: true,
      nextStep:
        "Для продажи всё есть, объект просто не нажали «Готово». Предложи вывести его в продажу инструментом complete_property_editing " +
        "(«Монтаж готов»); заявку «Другое» не подавай.",
    };
  }
  return {
    ...base,
    readyForSale: false,
    nextStep:
      `В продажу не выходит из-за: ${blockers.map((b) => b.problem).join("; ")}. Назови сотруднику эту причину и что сделать (поле blockers), ` +
      "заявку на смену статуса не предлагай. Когда исправят — вывести в продажу можно инструментом complete_property_editing.",
  };
}

function identity(row: Pick<WorkRow, "shortId" | "title">, actor: AssistantActor) {
  return { code: formatPropertyCode(row.shortId), href: propertyHref(row.shortId), title: propertyField(actor, row.title, 100) };
}

export async function getPropertyWorkList(actor: AssistantActor, scope: "mine" | "queue", now = new Date()) {
  const hideOwnPendingDeleteFor = actor.permissions?.has("properties.delete") ? undefined : actor.id;
  const isQueue = scope === "queue";
  const companyQueue = isQueue && (queueRoles.has(actor.role) || !!actor.permissions?.has("marketing.access"));
  const where: Prisma.PropertyWhereInput = {
    deletedAt: null,
    AND: [{
      OR: [
        isQueue ? { status: "EDITING" } : { status: { in: ["PENDING_REVIEW", "AWAITING_PHOTOS", "AWAITING_VIDEO", "EDITING"] } },
        // Published listings can stay AVAILABLE while a remake is queued or with the editor.
        { videoHandoffStatus: { in: ["QUEUED", "SENT_TO_EDITOR"] } },
      ],
    }],
    ...(companyQueue ? {} : propertyOwnerWhere(actor.id)),
    ...(hideOwnPendingDeleteFor ? { deleteRequests: { none: { status: "PENDING", requestedById: hideOwnPendingDeleteFor } } } : {}),
  };
  const baseQueries = [
    prisma.property.count({ where }),
    prisma.property.findMany({
      where,
      select,
      orderBy: isQueue ? [{ stageEnteredAt: "asc" }, { id: "asc" }] : [{ stageEnteredAt: "desc" }, { id: "desc" }],
      take: listLimit,
    }),
  ] as const;
  const snapshot = { isolationLevel: Prisma.TransactionIsolationLevel.RepeatableRead };
  const [total, rows, withEditor, waitingForEditor] = isQueue ? await prisma.$transaction([
    ...baseQueries,
    prisma.property.count({
      where: {
        ...where,
        videoHandoffStatus: "SENT_TO_EDITOR",
        videoHandoffDeliveredAt: { not: null },
        videoHandoffManualSince: null,
      },
    }),
    prisma.property.count({ where: { ...where, videoHandoffStatus: "QUEUED" } }),
  ], snapshot) : await prisma.$transaction([...baseQueries], snapshot);
  return {
    scope: companyQueue ? "COMPANY_QUEUE" : isQueue ? "MY_QUEUE" : "MY_PREPARATION",
    total,
    shown: rows.length,
    ...(isQueue ? { withEditor, waitingForEditor } : {}),
    items: rows.map(row => ({ ...identity(row, actor), ...summarizePropertyWork(row, now) })),
  };
}

export const getPropertyWorkStatusTool: AssistantReadToolPlugin = {
  name: "get_property_work_status",
  level: "A",
  description:
    "Текущий этап объекта и срок в нём: очередь, реально у монтажёра, исходники не доставлены, ручная загрузка, автомонтаж, готовый ролик, публикация. " +
    "Для конкретного объекта передай ref; для «где мой объект/мои объекты» — scope=mine; для «что/сколько на монтаже» — scope=queue. " +
    "Если пользователь не назвал объект, уточни по списку; не выбирай из нескольких совпадений. " +
    "Если объект ещё в подготовке, в ответе есть saleReadiness: ПОЧЕМУ он не в продаже (blockers: что не так и что сделать), " +
    "состояние ролика (video) и следующий шаг (nextStep). Звать на «почему ОБ-193 не в продаже», «почему объект не вышел в продажу», " +
    "«объект завис на монтаже», «когда выйдет в продажу»; по-таджикски «чаро ба фурӯш набаромад», «чаро ОБ-193 дар монтаж истодааст». " +
    "Отвечай причиной из saleReadiness и шагом из nextStep; заявку на смену статуса не предлагай.",
  parameters: {
    type: "object",
    properties: {
      ref: { type: "string", description: "Номер, id, адрес или название известного объекта" },
      scope: { type: "string", enum: ["mine", "queue"], description: "Мои объекты или очередь монтажа" },
    },
  },
  statusPhrase: "Проверяю, на каком этапе объект…",
  async run(rawArgs, { actor }) {
    const parsed = argsSchema.safeParse(rawArgs);
    if (!parsed.success) return { error: "Укажите объект либо выберите мои объекты или очередь монтажа" };
    const { ref, scope } = parsed.data;
    const hideOwnPendingDeleteFor = actor.permissions?.has("properties.delete") ? undefined : actor.id;
    const now = new Date();
    if (ref) {
      const found = await findPropertiesByRef(ref, { hideOwnPendingDeleteFor, limit: 5, viewer: { id: actor.id, canViewAllClients: actor.canViewAllClients } });
      const [row] = found.properties;
      if (!row) return { total: 0, items: [], ...(found.note ? { note: found.note } : {}) };
      if (found.properties.length > 1 && found.kind !== "id" && found.kind !== "shortId") {
        return { needsClarification: true, items: found.properties.map((row) => identity(row, actor)) };
      }
      const receivedAt = row.status === "EDITING" && row.videoHandoffStatus === "RECEIVED" && row.videoHandoffFinalPath
        ? row.videoHandoffReceivedAt
        : null;
      // По предмету, а не по ключу: у сдавшегося и пропущенного задания ключ уже снят (jobs/jobHistory.ts).
      const last = receivedAt ? (await latestJobsBySubject(VIDEO_HANDOFF_PUBLISH_JOB_TYPE, "propertyId", [row.id])).get(row.id) : undefined;
      const job = receivedAt && last && last.updatedAt >= receivedAt ? last : null;
      const work = summarizePropertyWork(row, now, job?.status === "DONE" ? undefined : job?.status);
      // Объект ещё в конвейере — отвечаем причиной, почему он не в продаже, а не одним этапом.
      const photoCount = (PIPELINE as readonly string[]).includes(row.status)
        ? await prisma.propertyPhoto.count({ where: { propertyId: row.id } })
        : 0;
      const saleReadiness = describeSaleReadiness(row, photoCount, work);
      return { ...identity(row, actor), ...work, ...(saleReadiness ? { saleReadiness } : {}) };
    }
    return getPropertyWorkList(actor, scope ?? "mine", now);
  },
};
