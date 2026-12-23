import { Prisma } from "../../generated/prisma/client.js";
import { prisma } from "../../db.js";
import { sendAnimationByUrl, sendHtmlMessage, sendPhotoBuffer, sendStickerById } from "../../telegram/api.js";
import { sendAssistantVoiceReply } from "../../telegram/assistantVoice.js";
import { describeError } from "../describeError.js";
import { logSystemError } from "../systemError.js";
import { sendStaffNotice } from "../../telegram/staffNotice.js";
import { doorTextBlock } from "../shabnamLife/publishGuards.js";
import { reactPaced, runPacedSeries, type PacingConfig, type SeriesKind, type SeriesStep } from "../shabnamPacing.js";
import { textHasPhone } from "../phoneTextMask.js";
import { fixShabnamWords } from "../shabnamWords.js";
import { dushanbeWallClock } from "../dushanbeTime.js";

/**
 * СООБЩЕНИЕ ШАБНАМ В ГРУППУ КОМАНДЫ ПО ЕЁ ПОЧИНУ — ОДНА ДВЕРЬ (28.11.2026). Поздравления и карточки, которые
 * Шабнам пишет в группу сама, а не в ответ: журнал ShabnamGroupPost (один повод = одно сообщение по dedupKey,
 * последние тексты — чтобы не повторяться), уважение «Шабнам, помолчи» (proactiveMutedUntil), телефонов в тексте
 * нет никогда (проверка ниже — последняя линия, а не основная).
 */


/**
 * Группа команды — ТОЛЬКО из Настроек (ревью 28.11.2026): угадывать «самую раннюю подключённую» нельзя, там может
 * оказаться не та группа. Задаёт директор или администратор словами в нужной группе («Шабнам, это группа команды»,
 * инструмент set_team_group) или полем в Настройках. Не задана — в группу ничего не шлём.
 */
export async function resolveTeamGroupChatId(): Promise<string | null> {
  const settings = await prisma.settings.findUnique({ where: { id: "singleton" }, select: { shabnamTeamGroupChatId: true } });
  return settings?.shabnamTeamGroupChatId || null;
}

/** Группа не задана — один раз напомнить директорам, как её задать (ключ повода без даты: одно напоминание). */
export async function remindTeamGroupMissing(): Promise<number> {
  const directors = await prisma.agent.findMany({ where: { role: "DIRECTOR", isActive: true, telegramChatId: { not: null } }, select: { id: true }, take: 10 });
  let sent = 0;
  for (const d of directors) {
    const status = await sendStaffNotice({
      agentId: d.id,
      kind: "celebration",
      html: "Хочу поздравлять команду в группе, но не знаю, какая группа ваша. Напишите в нужной группе: «Шабнам, это группа команды», и я запомню.",
      dedupKey: `shabnam-team-group-missing:${d.id}`,
      subject: "Группа команды",
    });
    if (status === "sent") sent++;
  }
  return sent;
}

/** Последние тексты вида — чтобы новый не повторял их. */
export async function recentGroupTexts(kind: string, take = 30): Promise<string[]> {
  const rows = await prisma.shabnamGroupPost.findMany({ where: { kind }, orderBy: { createdAt: "desc" }, take, select: { text: true } });
  return rows.map((r) => r.text);
}

export interface GroupPostInput {
  kind: string;
  dedupKey: string;
  html: string;
  image?: Buffer | null;
  stickerFileId?: string | null;
  /** Короткая реплика голосом Шабнам (до VOICE_MAX_CHARS, числа словами делает озвучка). */
  voiceText?: string | null;
  /** Гифка по ссылке (GIPHY, «жизнь Шабнам»); html — подпись к ней (может быть пустой). */
  animationUrl?: string | null;
  /** Дополнительные сообщения серии после основного (текст, стикер, гифка, голос) в порядке, который решила она. */
  followups?: GroupFollowup[];
  /** Человеческий темп: по умолчанию из настроек; тесты передают явно (нулевой сон). */
  pacing?: PacingConfig;
  pacingRand?: () => number;
  pacingSleep?: (ms: number) => Promise<void>;
  /** Ушло: номер записи журнала и сообщения (журнал порывов «жизни Шабнам» связывает их). */
  onSent?: (groupPostId: string, messageId: number | null) => void;
}

export type GroupFollowup =
  | { kind: "text"; html: string }
  | { kind: "sticker"; stickerFileId: string }
  | { kind: "gif"; animationUrl: string; html?: string }
  | { kind: "voice"; voiceText: string };

/** Самостоятельный пост: перед первым сообщением «печатает…» 2–4 секунды (человеческий темп, 30.11.2026). */
const FIRST_POST_DELAY_MS = [2_000, 4_000] as const;

function followupStep(chatId: string, extra: GroupFollowup, swallow: <T>(send: () => Promise<T>) => () => Promise<unknown>): SeriesStep<unknown> {
  switch (extra.kind) {
    case "sticker": return { kind: "sticker", send: swallow(() => sendStickerById(chatId, extra.stickerFileId)) };
    case "gif": return { kind: "gif", chars: extra.html?.length ?? 0, send: swallow(() => sendAnimationByUrl(chatId, extra.animationUrl, extra.html?.trim() || undefined)) };
    case "voice": return { kind: "voice", chars: extra.voiceText.length, send: swallow(() => sendAssistantVoiceReply(chatId, extra.voiceText)) };
    default: return { kind: "text", chars: extra.html.length, send: swallow(() => sendHtmlMessage(chatId, extra.html)) };
  }
}

/** Голосом в группу — только короткое: месячный лимит знаков ElevenLabs общий. */
export const VOICE_MAX_CHARS = 200;

export type GroupPostStatus = "sent" | "duplicate" | "no-group" | "muted" | "blocked" | "failed" | "quiet-hours";

/**
 * ТИХИЕ ЧАСЫ ГРУППЫ (охота за ошибками 22.12.2026): сама, без вопроса, Шабнам пишет в рабочую группу
 * только с 08:00 до 21:30 по Душанбе, как и все её напоминания. Поздравление со сделкой в полночь
 * будило всю команду. Повод не теряется: журнал поста не заводится, и утренний тик (поздравления
 * смотрят сделки за сутки) отправит его. Ответы на вопросы в группе идут не через эту дверь.
 */
export const TEAM_GROUP_POST_HOURS = { fromMinutes: 8 * 60, toMinutes: 21 * 60 + 30 } as const;

export function teamGroupQuietNow(now: Date): boolean {
  const wall = dushanbeWallClock(now);
  const minutes = wall.getUTCHours() * 60 + wall.getUTCMinutes();
  return minutes < TEAM_GROUP_POST_HOURS.fromMinutes || minutes >= TEAM_GROUP_POST_HOURS.toMinutes;
}

/** Тексты серии — через поправки написания (lib/shabnamWords.ts), до проверок и журнала. Голос правит сама озвучка. */
async function withFixedWords(input: GroupPostInput): Promise<GroupPostInput> {
  const followups = input.followups && await Promise.all(input.followups.map(async (f): Promise<GroupFollowup> =>
    (f.kind === "text" || f.kind === "gif") && f.html ? { ...f, html: await fixShabnamWords(f.html) } : f));
  return { ...input, html: await fixShabnamWords(input.html), followups };
}

export async function postToTeamGroup(rawInput: GroupPostInput, now = new Date()): Promise<GroupPostStatus> {
  const input = await withFixedWords(rawInput);
  const plain = input.html.replace(/<[^>]+>/g, "");
  // Все тексты серии (основной, голос, дополнительные) проходят одни и те же проверки.
  const extraTexts = (input.followups ?? []).flatMap((f) => (f.kind === "text" ? [f.html] : f.kind === "gif" ? [f.html ?? ""] : f.kind === "voice" ? [f.voiceText] : []))
    .map((t) => t.replace(/<[^>]+>/g, ""));
  // Последняя линия: номер в любой записи — пост не уходит. Голос проверяется тоже: озвучка читает номер вслух
  // так же, как текст его показывает.
  if (textHasPhone(plain) || [input.voiceText ?? "", ...extraTexts].some((t) => textHasPhone(t))) return "blocked";
  // Последняя линия (баг 30.11.2026): самостоятельное сообщение «жизни» не утверждает выполненное действие, служебный
  // текст («Почему:», метки порыва) не публикуется ни от кого. Голос и подпись гифки проверяются тем же текстом.
  if (doorTextBlock(input.kind, [plain, input.voiceText ?? "", ...extraTexts].join("\n"))) return "blocked";
  if (teamGroupQuietNow(now)) return "quiet-hours";
  const chatId = await resolveTeamGroupChatId();
  if (!chatId) return "no-group";
  const group = await prisma.assistantTelegramGroup.findUnique({ where: { chatId }, select: { proactiveMutedUntil: true } });
  if (group?.proactiveMutedUntil && group.proactiveMutedUntil > now) return "muted";
  let rowId: string;
  try {
    rowId = (await prisma.shabnamGroupPost.create({ data: { chatId, kind: input.kind, dedupKey: input.dedupKey, text: input.html } })).id;
  } catch (err) {
    if (err instanceof Prisma.PrismaClientKnownRequestError && err.code === "P2002") return "duplicate";
    throw err;
  }
  // «Жизнь Шабнам» (29.11.2026): её сообщение может быть одним стикером, без текста.
  const stickerOnly = !input.html.trim() && !input.image && !input.animationUrl && Boolean(input.stickerFileId);
  const primaryKind: SeriesKind = input.animationUrl ? "gif" : stickerOnly ? "sticker" : input.image ? "photo" : "text";
  let sent: { message_id?: number } | null = null;
  const steps: Array<SeriesStep<unknown>> = [{
    kind: primaryKind,
    chars: plain.length,
    send: async () => {
      sent = (input.animationUrl
        ? await sendAnimationByUrl(chatId, input.animationUrl, input.html.trim() || undefined)
        : stickerOnly
        ? await sendStickerById(chatId, input.stickerFileId!)
        : input.image
        ? await sendPhotoBuffer(chatId, input.image, input.html, undefined, { parseMode: "HTML" })
        : await sendHtmlMessage(chatId, input.html)) as { message_id?: number } | null;
      // Ушло: журнал остаётся при любых сбоях ниже, иначе следующий тик пошлёт поздравление второй раз. Номер сообщения
      // записываем СРАЗУ, до голоса и стикера (ревью 29.11.2026): иначе «Молодец, Фаридун!» на поздравление сочтут похвалой ей.
      await prisma.shabnamGroupPost.update({ where: { id: rowId }, data: { messageId: sent?.message_id ?? null } }).catch(() => undefined);
      return sent;
    },
  }];
  // Дальше — всё вперемешку в порядке, который решила она: голос, стикер, затем дополнительные сообщения. Сбой любого
  // из них ничего не отменяет: основное уже ушло.
  const swallow = <T,>(send: () => Promise<T>) => async (): Promise<unknown> => { try { return await send(); } catch { return null; } };
  if (input.voiceText && input.voiceText.length <= VOICE_MAX_CHARS) {
    const voiceText = input.voiceText;
    steps.push({ kind: "voice", chars: voiceText.length, send: swallow(() => sendAssistantVoiceReply(chatId, voiceText)) });
  }
  if (input.stickerFileId && !stickerOnly) steps.push({ kind: "sticker", send: swallow(() => sendStickerById(chatId, input.stickerFileId!)) });
  for (const extra of input.followups ?? []) steps.push(followupStep(chatId, extra, swallow));
  try {
    await runPacedSeries(steps, { chatId, cfg: input.pacing, rand: input.pacingRand, sleep: input.pacingSleep, firstDelayMs: FIRST_POST_DELAY_MS });
  } catch (err) {
    // Основное не ушло — повод отдаём обратно, следующий тик попробует снова (сбой следующих шагов сюда не доходит).
    if (!sent) {
      await prisma.shabnamGroupPost.delete({ where: { id: rowId } }).catch(() => undefined);
      void logSystemError("telegram", `Шабнам не написала в группу (${input.kind}): ${describeError(err)}`, { dedupKey: `shabnam-group-post:${input.kind}` });
      return "failed";
    }
  }
  input.onSent?.(rowId, (sent as { message_id?: number } | null)?.message_id ?? null);
  return "sent";
}

/**
 * Стикер, гифка или мем ПО ПРОСЬБЕ человека (инструмент send_fun_media, 30.11.2026) — та же одна дверь отправки, что и у
 * «жизни»: прямых отправок в Telegram вне этого файла нет (tests/shabnam-life-one-door, shabnam-sticker-pick). Журнала
 * ShabnamGroupPost нет: это ответ на просьбу, а не повод. Уходит через модуль человеческого темпа.
 */
export type FunDelivery = { kind: "sticker"; fileId: string } | { kind: "gif"; url: string } | { kind: "photo"; image: Buffer };
export async function deliverFunMedia(chatId: string, item: FunDelivery, opts: {
  pacing?: PacingConfig; sleep?: (ms: number) => Promise<void>; rand?: () => number;
  /** Тема группы с темами: туда же, где попросили (ревью 30.11.2026: уходило в «Общее»). */
  messageThreadId?: number;
} = {}): Promise<void> {
  const thread = opts.messageThreadId;
  const send = (): Promise<unknown> => item.kind === "sticker" ? sendStickerById(chatId, item.fileId, thread)
    : item.kind === "gif" ? sendAnimationByUrl(chatId, item.url, undefined, thread)
    : sendPhotoBuffer(chatId, item.image, "", undefined, thread ? { messageThreadId: thread } : undefined);
  await runPacedSeries([{ kind: item.kind, send }], { chatId, cfg: opts.pacing, sleep: opts.sleep, rand: opts.rand, messageThreadId: thread });
}

/** Повод уже отправлен (или занят параллельным тиком): рисовать картинку и слать незачем. */
export async function groupPostExists(dedupKey: string): Promise<boolean> {
  return (await prisma.shabnamGroupPost.count({ where: { dedupKey } })) > 0;
}

/**
 * Реакция-эмодзи Шабнам на сообщение в группе команды («жизнь Шабнам», 29.11.2026) — та же дверь: только группа
 * команды, «помолчи» уважается. Журнал — ShabnamImpulse у вызывающего.
 */
export async function reactInTeamGroup(
  messageId: number, emoji: string, now = new Date(),
  /** Итог, когда реакция ушла (через 2–10 с): «failed» и «muted» — журнал «жизни» исправляет запись (ревью 30.11.2026). */
  onSettled?: (result: "sent" | "muted" | "failed") => unknown,
): Promise<"sent" | "no-group" | "muted" | "failed"> {
  const chatId = await resolveTeamGroupChatId();
  if (!chatId) return "no-group";
  const group = await prisma.assistantTelegramGroup.findUnique({ where: { chatId }, select: { proactiveMutedUntil: true } });
  if (group?.proactiveMutedUntil && group.proactiveMutedUntil > now) return "muted";
  // Человеческий темп: реакция уходит через 2–10 с таймером, а не мгновенно (владелец 30.11.2026). Пока ждёт, группа
  // могла попросить тишины — перед отправкой проверяем заново.
  const stillOpen = async (): Promise<boolean> => {
    const fresh = await prisma.assistantTelegramGroup.findUnique({ where: { chatId }, select: { proactiveMutedUntil: true } }).catch(() => null);
    return !(fresh?.proactiveMutedUntil && fresh.proactiveMutedUntil.getTime() > Date.now());
  };
  await reactPaced(chatId, messageId, emoji, {
    beforeSend: stillOpen,
    onDelivered: (delivery) => onSettled?.(delivery === "skipped" ? "muted" : delivery === "sent" ? "sent" : "failed"),
  });
  return "sent";
}
