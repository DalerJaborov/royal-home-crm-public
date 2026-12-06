/**
 * РОЛИК ОТ СОТРУДНИКА В TELEGRAM (12.11.2026, решение владельца). Ролик снял не агент, а
 * СММщик или другой сотрудник: он присылает видео Шабнам, и ролик сам находит свой объект —
 * номер в подписи («№123», «123»), ссылка на объект из CRM или с сайта, иначе Шабнам
 * спрашивает кнопками (последние объекты) или словами (номер или адрес). Дальше две кнопки:
 *  - «Готов к выпуску» — тот же приём готового ролика, что у карточки CRM
 *    (lib/finalVideoIntake.ts → receiveEditedVideoFromFile: проверка ролика, модерация,
 *    слот публикации во всех сетях). У объекта уже есть вышедший ролик — «Заменить вышедший»:
 *    старые посты снимет публикация нового (VideoRemakeRequest replaceOldPostsOnPublish);
 *  - «Нужен монтаж» — файл ложится исходником объекта и уходит монтажёру существующей
 *    очередью (с озвучкой, как всегда: lib/narrationDelivery.ts).
 * «Сначала ролик от агента» не нужен. Права: сотрудник привязан к Telegram, учётка активна,
 * не «только чтение», не монтажёр (у него свой приём) и может вести этот объект
 * (canManagePropertyAs — то же правило, что у карточки). Агенту объекта — уведомление
 * «ролик добавил такой-то». Тот же файл второй раз (file_unique_id) не принимается.
 * «Не тот объект» — в течение часа после решения: откатывает ровно сделанное и спрашивает снова.
 * Состояние — строка StaffClipIntake (не TelegramDialogState: та одна на чат и занята мастером).
 */
import { isShortAnimation } from "./assistantPrivateHuman.js";
import fs from "node:fs";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { pipeline } from "node:stream/promises";
import { formatPropertyCode, isReadOnlyRole, type PermissionId } from "@royal-home/shared";
import { prisma } from "../db.js";
import type { Prisma } from "../generated/prisma/client.js";
import { loadAgentAccess } from "../auth/middleware.js";
import { canManagePropertyAs, publishedActionDeniedReasonAs } from "../lib/propertyAccess.js";
import { acceptFinalVideoFromStaff, selfApprovedClipOptsFor } from "../lib/finalVideoIntake.js";
import {
  cancelVideoHandoffQueueEntry, discardReceivedFinalVideo, EDITOR_HOLDER_WHERE, queueVideoHandoff, receiveEditedVideoFromFile, resendSourceVideos,
  withPropertyLock,
} from "../lib/videoHandoff.js";
import { sendPropertyBackToMontajerAs } from "../lib/propertySendBack.js";
import { localVideoDelete, localVideoFilePath } from "../lib/localVideoStorage.js";
import { createNotification } from "../lib/notifications.js";
import { logAgentAudit } from "../lib/audit.js";
import { logSystemError } from "../lib/systemError.js";
import { describeError } from "../lib/describeError.js";
import { isInsideTelegramFilesDir } from "../messengers/attachments.js";
import { videoHandoffDir } from "../upload.js";
import { isVideoDocument } from "../lib/videoFileExtension.js";
import { albumCaption } from "./videoBatch.js";
import { fileObjectNumber, textObjectNumbers, recognizeClipProperty, describeCandidate, type ClipRecognition } from "../lib/clipPropertyRecognition.js";
import { transcribeClipSpeech } from "./staffClipSpeech.js";
import { runInline, socialPublishGate, startVideoPostFromClip, wantsNoProperty, type DeferWork } from "./staffSocialPost.js";
import type { ClipWorkMarker } from "../lib/staffSocialPostSweep.js";
import { handoffReceiptText } from "./montajerReceive.js";
import { clipCountsAsPublished } from "../lib/publishedClip.js";
import { cancelPreviousClipRetries, openReplacement, undoReplacement } from "../lib/remakeRequests.js";
import { hidePhonesCompletely } from "../lib/phoneTextMask.js";
import {
  answerCallbackQuery, resolveTelegramFileMaterialization, sendChatAction, sendMessage, sendMessageWithButtons, TELEGRAM_BOT_DOWNLOAD_LIMIT_BYTES,
  type TelegramCallbackQuery, type TelegramIncomingMessage, type TelegramInlineButton,
} from "./api.js";

/** Сколько живёт вопрос «к какому объекту» и решение до кнопки. */
export const STAFF_CLIP_DECISION_TTL_MS = 24 * 3_600_000;
/** Окно кнопки «Не тот объект» после решения. */
export const STAFF_CLIP_UNDO_WINDOW_MS = 60 * 60_000;
/** Ответ словами на «к какому объекту» ждём столько. */
const ASK_TEXT_WINDOW_MS = 30 * 60_000;
const CLOSED = ["SOLD", "WITHDRAWN"];
const UUID = "[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}";

type Actor = { id: string; fullName: string; role: string; can: (p: PermissionId) => boolean };
type PropertyRef = { id: string; shortId: number; address: string | null; assignedAgentId: string | null; intakeAgentId: string | null; createdById: string | null; deletedAt: Date | null; status: string };
const PROPERTY_REF = { id: true, shortId: true, address: true, assignedAgentId: true, intakeAgentId: true, createdById: true, deletedAt: true, status: true } as const;

async function actorFor(agentId: string, fullName: string): Promise<Actor | null> {
  const access = await loadAgentAccess(agentId);
  if (!access?.isActive || isReadOnlyRole(access.role) || access.role === "EDITOR") return null;
  return { id: agentId, fullName, role: access.role, can: (p) => access.permissions.has(p) };
}
const canManage = (actor: Actor, p: PropertyRef) => !p.deletedAt && canManagePropertyAs({ agentId: actor.id, can: actor.can }, p);

export function incomingClip(msg: TelegramIncomingMessage): { fileId: string; fileUniqueId: string | null; filename: string; size: number | null } | null {
  if (isShortAnimation(msg)) return null; // короткая гифка — не ролик; длинная animation — ролик без звука (29.11.2026)
  const doc = isVideoDocument(msg.document) ? msg.document : undefined;
  if (doc) return { fileId: doc.file_id, fileUniqueId: doc.file_unique_id ?? null, filename: doc.file_name ?? "video.mp4", size: doc.file_size ?? null };
  const video = msg.video as (typeof msg.video & { file_unique_id?: string; file_name?: string }) | undefined;
  if (video) return { fileId: video.file_id, fileUniqueId: video.file_unique_id ?? null, filename: video.file_name ?? `video-${msg.message_id}.mp4`, size: video.file_size ?? null };
  return null;
}

/** Объект из подписи: номер в начале или «№123» где угодно, ссылка CRM (/properties/<id>) или сайта. */
export async function propertyFromCaption(filename: string | null, caption: string | null): Promise<PropertyRef | null> {
  const text = caption ?? "";
  const crm = new RegExp(`/(?:properties|listing/by-crm)/(${UUID})`, "iu").exec(text);
  if (crm) return prisma.property.findUnique({ where: { id: crm[1].toLowerCase() }, select: PROPERTY_REF });
  const site = /royalhome\.tj\/(?:(?:tg|en)\/)?(?:khona|listing)\/(\d{1,9})(?!\d)/iu.exec(text);
  if (site) return prisma.property.findFirst({ where: { siteListingId: Number(site[1]), deletedAt: null }, select: PROPERTY_REF });
  // Номер — только явный («№123», «ОБ-123», «объект 123», голое «123» в начале подписи) или из имени файла
  // («123.mp4», «obj-123»). «3 комнаты», «5 этаж», «550 000» номером не считаются (21.11.2026: раньше
  // подпись «3 комнаты Сино» предлагала объект №3).
  const number = textObjectNumbers(text, { leadingBare: true })[0] ?? fileObjectNumber(filename);
  if (number) return prisma.property.findFirst({ where: { shortId: number, deletedAt: null }, select: PROPERTY_REF });
  return null;
}

/** Последние объекты, которые этот сотрудник может вести: сначала стоящие в монтаже. */
async function recentCandidates(actor: Actor, excluded: string[]): Promise<PropertyRef[]> {
  const mine = actor.can("properties.editForeign") ? {} : { OR: [{ assignedAgentId: actor.id }, { intakeAgentId: actor.id }, { createdById: actor.id }] };
  const rows = await prisma.property.findMany({
    where: { deletedAt: null, status: { notIn: CLOSED as never }, id: { notIn: excluded }, ...mine },
    orderBy: [{ updatedAt: "desc" }], take: 5, select: PROPERTY_REF,
  });
  return rows;
}

function shortLabel(p: PropertyRef): string {
  // Подпись кнопки и строка про объект: номер в адресе закрыт целиком (ревью 30.11.2026, п. 6) — зритель здесь не известен.
  const address = hidePhonesCompletely(p.address?.trim() ?? "");
  return address ? `${formatPropertyCode(p.shortId)} · ${address.slice(0, 40)}` : formatPropertyCode(p.shortId);
}
const jsonList = (v: Prisma.JsonValue | null | undefined): string[] => (Array.isArray(v) ? v.filter((x): x is string => typeof x === "string") : []);

async function ask(chatId: string, intakeId: string, actor: Actor, excluded: string[], intro: string, freePost = false): Promise<void> {
  const candidates = await recentCandidates(actor, excluded);
  await prisma.staffClipIntake.update({ where: { id: intakeId }, data: { status: "ASKING", propertyId: null, candidates: candidates.map((c) => c.id) } });
  const buttons: TelegramInlineButton[][] = candidates.map((c) => [{ text: shortLabel(c), callback_data: `clip:p:${intakeId}:${c.shortId}` }]);
  if (freePost) buttons.push([{ text: FREE_POST_BUTTON, callback_data: `clip:f:${intakeId}` }]);
  buttons.push([{ text: "Отмена", callback_data: `clip:x:${intakeId}` }]);
  await sendMessageWithButtons(chatId, `${intro}\nВыберите объект кнопкой или пришлите его номер или ссылку.${freePost ? "\nРолик не про объект — «Опубликовать без объекта»." : ""}`, buttons);
}

const FREE_POST_BUTTON = "📣 Опубликовать без объекта";
/** Кандидат «уверенный»: номер или несколько совпадений — звук ролика тогда не расшифровываем (это платно). */
const CONFIDENT_SCORE = 60;

/**
 * Распознанные кандидаты (lib/clipPropertyRecognition.ts) — кнопками «Да, это ОБ-…» с причиной.
 * Никогда не прикрепляем сами: даже один уверенный кандидат — кнопка, решает сотрудник.
 */
async function askRecognized(chatId: string, intakeId: string, actor: Actor, recognition: ClipRecognition, freePost: boolean): Promise<void> {
  if (!recognition.candidates.length) {
    const intro = recognition.ambiguousCount
      ? `🎬 Получила ролик. Похожих объектов много (${recognition.ambiguousCount}), не угадываю.`
      : "🎬 Получила ролик. По имени файла, подписи и озвучке объект не узнала.";
    await ask(chatId, intakeId, actor, [], intro, freePost);
    return;
  }
  const rows = await prisma.property.findMany({ where: { id: { in: recognition.candidates.map((c) => c.propertyId) } }, select: PROPERTY_REF });
  const byId = new Map(rows.map((r) => [r.id, r]));
  const lines = recognition.candidates.map((c, i) => {
    const p = byId.get(c.propertyId);
    const where = p?.address?.trim() ? ` (${hidePhonesCompletely(p.address.trim()).slice(0, 40)})` : "";
    return `${i + 1}. ${describeCandidate(c)}${where}`;
  });
  await prisma.staffClipIntake.update({ where: { id: intakeId }, data: { status: "ASKING", propertyId: null, candidates: recognition.candidates.map((c) => c.propertyId) } });
  const buttons: TelegramInlineButton[][] = recognition.candidates.map((c) => [{ text: `✅ Да, это ${formatPropertyCode(c.shortId)}`, callback_data: `clip:p:${intakeId}:${c.shortId}` }]);
  if (freePost) buttons.push([{ text: FREE_POST_BUTTON, callback_data: `clip:f:${intakeId}` }]);
  buttons.push([{ text: "Отмена", callback_data: `clip:x:${intakeId}` }]);
  const head = recognition.candidates.length === 1 ? "🎬 Получила ролик. Похоже, это:" : "🎬 Получила ролик. Похоже на один из этих объектов:";
  const tail = "Нажмите «Да, это …» или пришлите номер другого объекта." + (freePost ? " Ролик не про объект — «Опубликовать без объекта»." : "");
  await sendMessageWithButtons(chatId, [head, ...lines, "", tail].join("\n"), buttons);
}

/** Имя файла и подпись → кандидаты; не уверены — звук ролика (платно, со своим потолком) и ещё раз. */
async function recognizeIntake(intake: { id: string; fileId: string; filename: string; caption: string | null }, actor: Actor, chatId: string): Promise<ClipRecognition> {
  const canUse = (p: PropertyRef) => canManage(actor, p);
  const texts = { filename: intake.filename, caption: intake.caption };
  let recognition = await recognizeClipProperty(texts, (p) => canUse({ ...p, deletedAt: null }));
  if (recognition.candidates.some((c) => c.score >= CONFIDENT_SCORE)) return recognition;
  void sendChatAction(chatId).catch(() => {});
  const speech = await transcribeClipSpeech(intake.fileId, actor.id);
  if (!("transcript" in speech)) return recognition;
  await prisma.staffClipIntake.update({ where: { id: intake.id }, data: { transcript: speech.transcript } });
  recognition = await recognizeClipProperty({ ...texts, transcript: speech.transcript }, (p) => canUse({ ...p, deletedAt: null }));
  return recognition;
}

/** «Опубликовать без объекта» — пост в соцсети через Шабнам (telegram/staffSocialPost.ts). null — ушло туда. */
async function startFreePost(intakeId: string, chatId: string, actor: Actor): Promise<string | null> {
  const intake = await prisma.staffClipIntake.findUnique({ where: { id: intakeId } });
  if (!intake) return "Ролик не найден, пришлите его ещё раз.";
  return startVideoPostFromClip({ intakeId, chatId, actor: { id: actor.id, fullName: actor.fullName }, fileId: intake.fileId, filename: intake.filename, caption: intake.caption, transcript: intake.transcript });
}

async function offer(chatId: string, intakeId: string, p: PropertyRef): Promise<void> {
  const full = await prisma.property.findUnique({ where: { id: p.id }, select: { publishedChannels: true, instagramUrl: true } });
  const published = !!full && await clipCountsAsPublished(p.id, full);
  await prisma.staffClipIntake.update({ where: { id: intakeId }, data: { status: "CHOSEN", propertyId: p.id } });
  const buttons: TelegramInlineButton[][] = [
    [{ text: published ? "✅ Заменить вышедший ролик" : "✅ Готов к выпуску", callback_data: `clip:r:${intakeId}` }],
    [{ text: "✂️ Нужен монтаж", callback_data: `clip:m:${intakeId}` }],
    [{ text: "↩️ Не тот объект", callback_data: `clip:u:${intakeId}` }, { text: "Отмена", callback_data: `clip:x:${intakeId}` }],
  ];
  const tail = published ? "\nУ объекта уже есть вышедший ролик: «Заменить» снимет старые посты, когда выйдет новый." : "";
  await sendMessageWithButtons(chatId, `🎬 Ролик для ${shortLabel(p)}. Что с ним сделать?${tail}`, buttons);
}

/** Видео от сотрудника (не монтажёра) в личке Шабнам. true — сообщение разобрано здесь. */
export async function handleStaffClipMessage(msg: TelegramIncomingMessage, agent: { id: string; fullName: string }): Promise<boolean> {
  if (msg.chat.type !== "private") return false;
  // Пересланное видео — чужое, его могли прислать просто показать (ревью 12.11.2026).
  if (msg.forward_origin || msg.forward_from_message_id) return false;
  const clip = incomingClip(msg);
  if (!clip) return false;
  // Рубильник в Настройках → Каналы (по умолчанию включён, решение владельца 12.11.2026).
  const settings = await prisma.settings.findUnique({ where: { id: "singleton" }, select: { staffClipIntakeEnabled: true } });
  if (settings && settings.staffClipIntakeEnabled === false) return false;
  const actor = await actorFor(agent.id, agent.fullName);
  if (!actor) return false;
  const chatId = String(msg.chat.id);
  if (clip.fileUniqueId) {
    const dup = await prisma.staffClipIntake.findFirst({ where: { fileUniqueId: clip.fileUniqueId, status: { in: ["READY", "MONTAGE"] } }, orderBy: { createdAt: "desc" } });
    const dupProperty = dup?.propertyId ? await prisma.property.findUnique({ where: { id: dup.propertyId }, select: { shortId: true } }) : null;
    if (dup && dupProperty) {
      await sendMessage(chatId, `Этот ролик уже добавлен к ${formatPropertyCode(dupProperty.shortId)}. Второй раз не добавляю.`);
      return true;
    }
  }
  const caption = albumCaption(chatId, msg.media_group_id, msg.caption);
  const intake = await prisma.staffClipIntake.create({ data: {
    chatId, agentId: agent.id, fileId: clip.fileId, fileUniqueId: clip.fileUniqueId, filename: clip.filename, caption, sizeBytes: clip.size,
    expiresAt: new Date(Date.now() + STAFF_CLIP_DECISION_TTL_MS),
  } });
  const social = await socialPublishGate(agent.id);
  // «Опубликуй без объекта» в подписи — сразу пост в соцсети (решение 21.11.2026), объект не ищем.
  if (wantsNoProperty(caption) && social.ok) {
    const refusal = await startFreePost(intake.id, chatId, actor);
    if (refusal) await sendMessage(chatId, refusal);
    return true;
  }
  // Явный номер или ссылка в ПОДПИСИ — сотрудник назвал объект сам: сразу «Готов / Монтаж».
  const found = await propertyFromCaption(null, caption);
  if (found && canManage(actor, found)) { await offer(chatId, intake.id, found); return true; }
  if (found) { await ask(chatId, intake.id, actor, [], `${formatPropertyCode(found.shortId)} вам недоступен.`, social.ok); return true; }
  // Номер из ИМЕНИ файла — только догадка (ревью 21.11.2026: «2026.mp4», чужой ролик со старым именем).
  // Сразу «Готов / Монтаж» — лишь когда его подтверждает ещё признак из подписи (район, цена, комнаты…)
  // и объект ведёт сам сотрудник; иначе это кандидат с кнопкой «Да, это …».
  const recognition = await recognizeIntake(intake, actor, chatId);
  const sure = await confirmedFileNumber(recognition, actor);
  if (sure) await offer(chatId, intake.id, sure);
  else await askRecognized(chatId, intake.id, actor, recognition, social.ok);
  return true;
}

/** Лучший кандидат — номер из имени файла, подтверждённый ещё одним признаком, у объекта самого сотрудника. */
async function confirmedFileNumber(recognition: ClipRecognition, actor: Actor): Promise<PropertyRef | null> {
  const top = recognition.candidates[0];
  if (!top || recognition.candidates.length > 1) return null;
  const byNumber = top.reasons.includes(`номер ${top.shortId}`);
  const corroborated = top.reasons.some((r) => r !== `номер ${top.shortId}`);
  if (!byNumber || !corroborated) return null;
  const p = await prisma.property.findUnique({ where: { id: top.propertyId }, select: PROPERTY_REF });
  if (!p || (p.assignedAgentId !== actor.id && p.intakeAgentId !== actor.id)) return null;
  return p;
}

/** Ответ словами на «к какому объекту» (30 минут): номер или часть адреса. true — наш ответ. */
export async function handleStaffClipText(msg: TelegramIncomingMessage, agent: { id: string; fullName: string }): Promise<boolean> {
  const text = (msg.text ?? "").trim();
  if (msg.chat.type !== "private" || !text || text.startsWith("/")) return false;
  const chatId = String(msg.chat.id);
  const pending = await prisma.staffClipIntake.findFirst({ where: { chatId, agentId: agent.id, status: "ASKING", updatedAt: { gte: new Date(Date.now() - ASK_TEXT_WINDOW_MS) } }, orderBy: { updatedAt: "desc" } });
  if (!pending) return false;
  const actor = await actorFor(agent.id, agent.fullName);
  if (!actor) return false;
  const excluded = jsonList(pending.excluded);
  // Ловим ТОЛЬКО номер или ссылку на объект (ревью 12.11.2026). Любой другой текст — обычный
  // вопрос Шабнам: он идёт своим путём, а ожидание «к какому объекту» закрывается.
  // «Без объекта» словами — то же, что кнопка «Опубликовать без объекта» (если можно публиковать).
  if (wantsNoProperty(text) && text.length <= 40) {
    const gate = await socialPublishGate(agent.id);
    if (gate.ok) {
      const claimed = await prisma.staffClipIntake.updateMany({ where: { id: pending.id, status: "ASKING" }, data: { status: "WORKING" } });
      if (!claimed.count) return true;
      const refusal = await startFreePost(pending.id, chatId, actor);
      if (refusal) {
        await prisma.staffClipIntake.updateMany({ where: { id: pending.id, status: "WORKING" }, data: { status: "ASKING" } });
        await sendMessage(chatId, refusal);
      }
      return true;
    }
  }
  // «213», «№213», «нет, это №213», «это объект 213».
  const spoken = /^(?:нет[,.!\s]*)?(?:это\s+)?(?:объект\s*|об[.-]?\s*)?(?:№\s*)?(\d{1,6})[.!]?$/iu.exec(text);
  const isNumber = !!spoken;
  const isLink = new RegExp(`/(?:properties|listing/by-crm)/${UUID}|royalhome\\.tj/(?:(?:tg|en)/)?(?:khona|listing)/\\d`, "iu").test(text);
  if (!isNumber && !isLink) {
    await prisma.staffClipIntake.updateMany({ where: { id: pending.id, status: "ASKING" }, data: { status: "CANCELLED" } });
    return false;
  }
  const found = await propertyFromCaption(null, spoken ? `№${spoken[1]}` : text);
  if (!found || !canManage(actor, found) || excluded.includes(found.id)) {
    await sendMessageWithButtons(chatId, "Не нашла такой объект у вас. Пришлите номер (например 123) или ссылку на объект.", [[{ text: "Отмена", callback_data: `clip:x:${pending.id}` }]]);
    return true;
  }
  await offer(chatId, pending.id, found);
  return true;
}

async function fileToTemp(fileId: string): Promise<string | null> {
  const material = await resolveTelegramFileMaterialization(fileId, TELEGRAM_BOT_DOWNLOAD_LIMIT_BYTES);
  if (!material) return null;
  const ext = material.kind === "path" ? path.extname(material.path) || ".mp4" : ".mp4";
  const tmpPath = path.join(videoHandoffDir, `staff-clip-${randomUUID()}${ext}`);
  try {
    if (material.kind === "path") await pipeline(fs.createReadStream(material.path), fs.createWriteStream(tmpPath));
    else await fs.promises.writeFile(tmpPath, material.buffer);
  } catch {
    await fs.promises.rm(tmpPath, { force: true }).catch(() => {});
    return null;
  }
  if (material.kind === "path" && isInsideTelegramFilesDir(material.path)) await fs.promises.rm(material.path, { force: true }).catch(() => {});
  return tmpPath;
}

async function tellPropertyAgent(p: PropertyRef, actor: Actor, what: string): Promise<void> {
  const agentId = p.assignedAgentId ?? p.intakeAgentId ?? p.createdById;
  if (!agentId || agentId === actor.id) return;
  await createNotification({ agentId, kind: "task", title: "Ролик добавлен", body: `${formatPropertyCode(p.shortId)}: ролик добавил(а) ${actor.fullName}. ${what}`, url: `/properties/${p.id}`, tag: `staff-clip:${p.id}` });
}

type ReadyResult = { kind: "READY"; hadFinal: boolean; remakeRequestId: string | null };
type MontageResult = { kind: "MONTAGE"; videoId: string; storageKey: string; queued: boolean; sentBack: boolean };

async function doReady(intakeId: string, p: PropertyRef, actor: Actor, tmpPath: string, filename: string): Promise<string> {
  const before = await prisma.property.findUnique({ where: { id: p.id }, select: { shortId: true, status: true, offSite: true, videoHandoffStatus: true, videoHandoffManualSince: true, videoHandoffFinalPath: true, publishedChannels: true, instagramUrl: true } });
  if (!before) return "Объект не найден.";
  // То же правило, что у загрузки готового ролика в карточке CRM (повторное ревью): после публикации
  // готовый ролик загружает руководство или монтажёр, а не агент-владелец.
  const denied = publishedActionDeniedReasonAs({ agentId: actor.id, can: actor.can }, before);
  if (denied) {
    await prisma.staffClipIntake.update({ where: { id: intakeId }, data: { status: "CHOSEN" } });
    return `${formatPropertyCode(before.shortId)}: ${denied}`;
  }
  const published = await clipCountsAsPublished(p.id, before);
  // Замена вышедшего: старые посты снимет публикация нового (тот же механизм, что у перемонтажа).
  // Одна дверь замены (lib/remakeRequests.ts, третье ревью 18.11): идущая замена со снимком закрывается, её нерешённые
  // старые посты переходят в новую — новый ролик выходит во все сети, где стоит прошлый.
  // Открывается ДО приёма файла (иначе приём счёл бы объект «вышел во всех сетях» и не поставил публикацию), под замком
  // объекта, как требует дверь; повторы прошлого ролика гасятся только после приёма — откат при отказе полный (ревью 18.11).
  const opened = published ? await withPropertyLock(p.id, (tx) => openReplacement(tx, { propertyId: p.id, reason: "NEW_FOOTAGE", requestedById: actor.id,
    comment: `Готовый ролик от ${actor.fullName} в Telegram заменяет вышедший.`, cancelRetries: false })) : null;
  const remakeRequestId = opened && !opened.reused ? opened.id : null;
  const clipOpts = await selfApprovedClipOptsFor({ id: actor.id, role: actor.role, canModerate: actor.can("properties.moderate") });
  const outcome = await acceptFinalVideoFromStaff({
    property: { id: p.id, shortId: before.shortId, videoHandoffStatus: before.videoHandoffStatus, videoHandoffManualSince: before.videoHandoffManualSince },
    actorIsEditor: false, reopenDenied: null,
    receive: () => receiveEditedVideoFromFile(p.id, tmpPath, filename, clipOpts),
    onOpened: () => logAgentAudit(actor.id, "PROPERTY_FINAL_VIDEO_MANUAL", "Property", p.id, { shortId: before.shortId, source: "telegram-staff-clip" }),
  });
  if (!outcome.ok) {
    if (opened) await withPropertyLock(p.id, (tx) => undoReplacement(tx, opened));
    await prisma.staffClipIntake.update({ where: { id: intakeId }, data: { status: "CHOSEN" } });
    return `${formatPropertyCode(before.shortId)}: ролик не принят. ${outcome.error}`;
  }
  if (opened && !opened.reused) await withPropertyLock(p.id, (tx) => cancelPreviousClipRetries(tx, p.id));
  const result: ReadyResult = { kind: "READY", hadFinal: !!before.videoHandoffFinalPath, remakeRequestId };
  await prisma.staffClipIntake.update({ where: { id: intakeId }, data: { status: "READY", decidedAt: new Date(), result } });
  void tellPropertyAgent(p, actor, "Готов к выпуску.").catch(() => {});
  return handoffReceiptText(outcome.result, before.shortId);
}

async function doMontage(intakeId: string, p: PropertyRef, actor: Actor, tmpPath: string, filename: string): Promise<string> {
  const storageKey = `${p.id}/${randomUUID()}${path.extname(filename) || ".mp4"}`;
  const dest = localVideoFilePath(storageKey);
  if (!dest) return "Не получилось сохранить файл.";
  await fs.promises.mkdir(path.dirname(dest), { recursive: true });
  await fs.promises.copyFile(tmpPath, dest);
  const size = (await fs.promises.stat(dest)).size;
  // uploadKey — повтор той же кнопки не заведёт второй исходник.
  const video = await prisma.propertyVideo.upsert({ where: { uploadKey: `tg-staff-clip:${intakeId}` }, update: {},
    create: { propertyId: p.id, storageKey, filename, sizeBytes: Math.min(size, 2_147_483_647), uploadedById: actor.id, uploadKey: `tg-staff-clip:${intakeId}` } });
  if (video.storageKey !== storageKey) await localVideoDelete(storageKey).catch(() => false);
  const state = await prisma.property.findUnique({ where: { id: p.id }, select: { shortId: true, videoHandoffStatus: true, videoHandoffManualSince: true, videoHandoffFinalPath: true, publishedChannels: true, instagramUrl: true } });
  if (!state) return "Объект не найден.";
  const code = formatPropertyCode(state.shortId);
  let queued = false, sentBack = false, text: string;
  const hasHistory = !!state.videoHandoffFinalPath || await clipCountsAsPublished(p.id, state);
  if (state.videoHandoffStatus === "QUEUED") {
    text = `${code} уже в очереди монтажа — новый исходник уйдёт монтажёру вместе с ним.`;
  } else if (state.videoHandoffStatus === "SENT_TO_EDITOR" && !state.videoHandoffManualSince) {
    const holder = await prisma.property.findFirst({ where: EDITOR_HOLDER_WHERE, orderBy: { videoHandoffSentAt: "asc" }, select: { id: true } });
    if (holder?.id === p.id) await resendSourceVideos().catch(() => null);
    text = `${code} сейчас у монтажёра — досылаю ему новый исходник.`;
  } else if (hasHistory) {
    const published = await clipCountsAsPublished(p.id, state);
    // Через ту же дверь, что кнопка «Вернуть монтажёру» (права editForeign и снятия постов, ревью 12.11.2026).
    const sent = await sendPropertyBackToMontajerAs({
      propertyId: p.id, actor: { agentId: actor.id, role: actor.role, can: actor.can },
      body: { reason: "NEW_FOOTAGE", comment: `Новые кадры от ${actor.fullName} (Telegram): смонтируйте заново.` },
      source: "telegram", replaceOnNewVideo: published, auditSource: { source: "telegram-staff-clip" },
    });
    sentBack = sent.ok;
    text = sent.ok ? `${code} ушёл монтажёру на новый монтаж с этим исходником.${published ? " Старые посты снимутся, когда выйдет новый ролик." : ""}` : `${code}: исходник сохранён, но монтажёру не ушёл: ${sent.error}`;
  } else {
    await queueVideoHandoff(p.id);
    const after = await prisma.property.findUnique({ where: { id: p.id }, select: { videoHandoffStatus: true } });
    queued = after?.videoHandoffStatus === "QUEUED" || after?.videoHandoffStatus === "SENT_TO_EDITOR";
    text = queued ? `${code} поставлен в очередь монтажа, монтажёр получит этот исходник (и озвучку, когда её одобрят).` : `${code}: исходник сохранён, но очередь монтажа сейчас не принимает (выключена или монтажёр не назначен).`;
  }
  const result: MontageResult = { kind: "MONTAGE", videoId: video.id, storageKey: video.storageKey, queued, sentBack };
  await prisma.staffClipIntake.update({ where: { id: intakeId }, data: { status: "MONTAGE", decidedAt: new Date(), result } });
  logAgentAudit(actor.id, "PROPERTY_VIDEOS_ADDED", "Property", p.id, { shortId: state.shortId, count: 1, source: "telegram-staff-clip" });
  void tellPropertyAgent(p, actor, "Ушёл монтажёру.").catch(() => {});
  return text;
}

/** Откатить «Готов» или «Монтаж» (окно — час). null — откат сделан; иначе — почему нельзя. */
async function undo(intake: { id: string; propertyId: string | null; result: Prisma.JsonValue | null }): Promise<string | null> {
  const result = intake.result as (ReadyResult | MontageResult | null);
  if (!intake.propertyId || !result) return null;
  if (result.kind === "READY") {
    if (result.hadFinal) return "У объекта до этого уже был готовый ролик — отменить замену здесь нельзя. Позовите администратора.";
    const discarded = await discardReceivedFinalVideo(intake.propertyId);
    if (!discarded.ok) return discarded.error;
    if (discarded.publishedChannels.length) return "Ролик уже успел выйти в сети — уберите его кнопкой «Убрать из соцсетей» в карточке.";
    if (result.remakeRequestId) await prisma.videoRemakeRequest.deleteMany({ where: { id: result.remakeRequestId, oldPostsReplacedAt: null } });
    return null;
  }
  if (result.sentBack) return "Объект уже ушёл монтажёру на новый монтаж — напишите монтажёру, отменить здесь нельзя.";
  const video = await prisma.propertyVideo.findUnique({ where: { id: result.videoId }, select: { montajerDeliveredAt: true } });
  if (video?.montajerDeliveredAt) return "Монтажёр уже получил этот файл — напишите ему, отменить здесь нельзя.";
  if (result.queued) {
    const p = await prisma.property.findUnique({ where: { id: intake.propertyId }, select: { videoHandoffStatus: true } });
    if (p?.videoHandoffStatus === "QUEUED") await cancelVideoHandoffQueueEntry(intake.propertyId);
  }
  await prisma.propertyVideo.deleteMany({ where: { id: result.videoId } });
  await localVideoDelete(result.storageKey).catch(() => false);
  return null;
}

/**
 * Захват ролика «в работу» с отметкой, ЧЬЁ это нажатие (21.11.2026, второе ревью #349). Долгая часть идёт в
 * очереди чата в памяти: после перезапуска уборка (lib/staffSocialPostSweep.ts) возвращает ролик к кнопке, и
 * опоздавшая работа из очереди старой отметкой не должна принять ролик второй раз — она сверяет отметку.
 */
async function claimClipWork(intakeId: string, from: string, kind: ClipWorkMarker["kind"]): Promise<ClipWorkMarker | null> {
  const marker: ClipWorkMarker = { kind, token: randomUUID(), startedAt: new Date().toISOString() };
  const claimed = await prisma.staffClipIntake.updateMany({ where: { id: intakeId, status: from }, data: { status: "WORKING", result: { ...marker } } });
  return claimed.count ? marker : null;
}
async function stillMyClipWork(intakeId: string, marker: ClipWorkMarker): Promise<boolean> {
  return (await prisma.staffClipIntake.count({ where: { id: intakeId, status: "WORKING", result: { path: ["token"], equals: marker.token } } })) === 1;
}

const CALLBACK = /^clip:(r|m|u|x|p|f):([\da-f-]{36})(?::(\d{1,7}))?$/u;
/**
 * `clip:r|m|u|x|f:<id>` и выбор объекта `clip:p:<id>:<номер>`. true — наша кнопка.
 * Долгое (скачать ролик, принять, подготовить пост) — через `defer`: бот передаёт очередь этого чата
 * (assistantBot.ts, runInAssistantLane), и нажатие не держит разбор остальных апдейтов. Кнопка получает
 * ответ сразу, до долгой части.
 */
export async function handleStaffClipCallback(query: TelegramCallbackQuery, defer: DeferWork = runInline): Promise<boolean> {
  const match = CALLBACK.exec(query.data ?? "");
  if (!match) return false;
  const answer = (text?: string) => answerCallbackQuery(query.id, text).catch(() => {});
  const chat = query.message?.chat;
  if (chat?.type !== "private" || query.from?.id !== chat.id) { await answer(); return true; }
  const chatId = String(chat.id);
  const intake = await prisma.staffClipIntake.findUnique({ where: { id: match[2] } });
  const agent = intake ? await prisma.agent.findUnique({ where: { id: intake.agentId }, select: { id: true, fullName: true, telegramChatId: true } }) : null;
  const actor = agent && agent.telegramChatId === chatId ? await actorFor(agent.id, agent.fullName) : null;
  if (!intake || intake.chatId !== chatId || !actor) { await answer("Кнопка устарела"); return true; }
  const action = match[1];
  try {
    if (action === "x") {
      await prisma.staffClipIntake.updateMany({ where: { id: intake.id, status: { in: ["ASKING", "CHOSEN"] } }, data: { status: "CANCELLED" } });
      await answer("Отменено");
      return true;
    }
    if (action === "u") {
      const decided = intake.status === "READY" || intake.status === "MONTAGE";
      if (decided && (!intake.decidedAt || Date.now() - intake.decidedAt.getTime() > STAFF_CLIP_UNDO_WINDOW_MS)) { await answer("Прошло больше часа"); await sendMessage(chatId, "Прошло больше часа — отменить здесь нельзя. Позовите администратора."); return true; }
      if (!["CHOSEN", "READY", "MONTAGE"].includes(intake.status)) { await answer("Кнопка устарела"); return true; }
      if (decided) {
        // Захват отката: второй тап не откатывает дважды.
        const claimed = await prisma.staffClipIntake.updateMany({ where: { id: intake.id, status: intake.status }, data: { status: "UNDOING" } });
        if (!claimed.count) { await answer(); return true; }
        const refused = await undo(intake);
        if (refused) {
          await prisma.staffClipIntake.update({ where: { id: intake.id }, data: { status: intake.status } });
          await answer(); await sendMessage(chatId, refused); return true;
        }
      }
      const excluded = [...new Set([...jsonList(intake.excluded), ...(intake.propertyId ? [intake.propertyId] : [])])];
      await prisma.staffClipIntake.update({ where: { id: intake.id }, data: { excluded, decidedAt: null } });
      await answer();
      await ask(chatId, intake.id, actor, excluded, decided ? "Отменила. К какому объекту этот ролик?" : "Хорошо. К какому объекту этот ролик?");
      return true;
    }
    if (intake.expiresAt < new Date()) { await answer("Кнопка устарела"); await sendMessage(chatId, "Прошли сутки — пришлите ролик ещё раз."); return true; }
    if (action === "f") {
      // Захват: второй тап не заведёт второй пост (и StaffSocialPost.staffClipIntakeId уникален).
      const from = intake.status;
      if (from !== "ASKING" && from !== "CHOSEN") { await answer("Кнопка устарела"); return true; }
      const marker = await claimClipWork(intake.id, from, "FREE_POST");
      if (!marker) { await answer("Уже выполняется"); return true; }
      await answer("Готовлю пост…");
      await defer(async () => {
        try {
          if (!(await stillMyClipWork(intake.id, marker))) return;
          const refusal = await startFreePost(intake.id, chatId, actor);
          if (refusal) {
            await prisma.staffClipIntake.updateMany({ where: { id: intake.id, status: "WORKING" }, data: { status: from } });
            await sendMessage(chatId, refusal);
          }
        } catch (err) {
          void logSystemError("telegram", `Ролик от сотрудника, пост без объекта: ${describeError(err)}`, { dedupKey: "staff-clip" });
          await prisma.staffClipIntake.updateMany({ where: { id: intake.id, status: "WORKING" }, data: { status: from } }).catch(() => {});
          await sendMessage(chatId, "Не получилось, попробуйте ещё раз.").catch(() => {});
        }
      });
      return true;
    }
    if (action === "p") {
      if (intake.status !== "ASKING") { await answer("Кнопка устарела"); return true; }
      const p = await prisma.property.findFirst({ where: { shortId: Number(match[3]), deletedAt: null }, select: PROPERTY_REF });
      if (!p || !canManage(actor, p) || jsonList(intake.excluded).includes(p.id)) { await answer("Объект недоступен"); return true; }
      await answer();
      await offer(chatId, intake.id, p);
      return true;
    }
    // «Готов» / «Монтаж»: захват строки — двойной тап не примет ролик дважды.
    if (intake.status !== "CHOSEN" || !intake.propertyId) { await answer("Уже выполняется"); return true; }
    const marker = await claimClipWork(intake.id, "CHOSEN", action === "r" ? "RECEIVING" : "MONTAGE_SENDING");
    if (!marker) { await answer("Уже выполняется"); return true; }
    const p = await prisma.property.findUnique({ where: { id: intake.propertyId }, select: PROPERTY_REF });
    if (!p || !canManage(actor, p)) { await prisma.staffClipIntake.update({ where: { id: intake.id }, data: { status: "CHOSEN" } }); await answer("Объект недоступен"); return true; }
    await answer(action === "r" ? "Принимаю ролик" : "Передаю монтажёру");
    await defer(async () => {
      try {
        // Уборка уже вернула ролик к кнопке (перезапуск) или нажали заново — эта работа не наша.
        if (!(await stillMyClipWork(intake.id, marker))) return;
        const tmpPath = await fileToTemp(intake.fileId);
        if (!tmpPath) {
          await prisma.staffClipIntake.update({ where: { id: intake.id }, data: { status: "CHOSEN" } });
          await sendMessage(chatId, "Не получилось скачать ролик из Telegram — пришлите его ещё раз.");
          return;
        }
        try {
          const text = action === "r" ? await doReady(intake.id, p, actor, tmpPath, intake.filename) : await doMontage(intake.id, p, actor, tmpPath, intake.filename);
          const done = await prisma.staffClipIntake.findUnique({ where: { id: intake.id }, select: { status: true } });
          const undoButton = done && (done.status === "READY" || done.status === "MONTAGE") ? [[{ text: "↩️ Не тот объект (в течение часа)", callback_data: `clip:u:${intake.id}` }]] : [];
          if (undoButton.length) await sendMessageWithButtons(chatId, text, undoButton);
          else await sendMessage(chatId, text);
        } finally {
          await fs.promises.rm(tmpPath, { force: true }).catch(() => {});
        }
      } catch (err) {
        void logSystemError("telegram", `Ролик от сотрудника: ${describeError(err)}`, { dedupKey: "staff-clip" });
        await prisma.staffClipIntake.updateMany({ where: { id: intake.id, status: "WORKING" }, data: { status: "CHOSEN" } }).catch(() => {});
        await sendMessage(chatId, "Не получилось, попробуйте ещё раз.").catch(() => {});
      }
    });
  } catch (err) {
    void logSystemError("telegram", `Ролик от сотрудника: ${describeError(err)}`, { dedupKey: "staff-clip" });
    await prisma.staffClipIntake.updateMany({ where: { id: intake.id, status: "WORKING" }, data: { status: "CHOSEN" } }).catch(() => {});
    await answer();
    await sendMessage(chatId, "Не получилось, попробуйте ещё раз.").catch(() => {});
  }
  return true;
}
