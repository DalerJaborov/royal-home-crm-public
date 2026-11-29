import { createHmac, timingSafeEqual } from "node:crypto";

/**
 * ПОДПИСАННЫЕ ССЫЛКИ НА ВИДЕО И ОБЛОЖКИ УРОКОВ (28.11.2026) — та же схема, что у вложений переписки
 * (lib/chatAttachmentLinks.ts): `<video src>` не шлёт Authorization, поэтому сервер при выдаче списка уроков
 * вошедшему сотруднику кладёт в адрес короткоживущую подпись. Подпись привязана к (вид, номер, язык, сотрудник, срок)
 * и ничего не открывает сверх одного файла урока. Срок «окнами» — адрес стабилен 2 часа, действует 2–4 часа.
 */
const WINDOW_SEC = 2 * 60 * 60;
const SIG_CHARS = 22;
const DOMAIN = "lesson-media-link-v1";

export const LESSON_MEDIA_PREFIX = "/api/v1/lessons/media/";
export type LessonMediaKind = "video" | "cover";

function secret(): string | null {
  const s = process.env.JWT_ACCESS_SECRET;
  return s && s.length >= 16 ? s : null;
}

function signature(kind: string, number: number, lang: string, agentId: string, exp: number, key: string): string {
  return createHmac("sha256", key).update(JSON.stringify([DOMAIN, kind, number, lang, agentId, exp])).digest("base64url").slice(0, SIG_CHARS);
}

export function lessonLinkExpiry(nowMs: number = Date.now()): number {
  return (Math.floor(nowMs / 1000 / WINDOW_SEC) + 2) * WINDOW_SEC;
}

/** Адрес файла урока с подписью; null — секрет не настроен. */
export function lessonMediaUrl(kind: LessonMediaKind, number: number, lang: string, agentId: string, nowMs: number = Date.now()): string | null {
  const key = secret();
  if (!key || !agentId) return null;
  const exp = lessonLinkExpiry(nowMs);
  return `${LESSON_MEDIA_PREFIX}${kind}/${number}/${lang}?a=${encodeURIComponent(agentId)}&e=${exp}&k=${signature(kind, number, lang, agentId, exp, key)}`;
}

export function verifyLessonMediaLink(kind: string, number: number, lang: string, agentId: string, exp: number, sig: string, nowMs: number = Date.now()): boolean {
  const key = secret();
  if (!key || !agentId) return false;
  if (!Number.isInteger(exp) || exp * 1000 <= nowMs || exp > lessonLinkExpiry(nowMs)) return false;
  const expected = Buffer.from(signature(kind, number, lang, agentId, exp, key));
  const given = Buffer.from(sig);
  return expected.length === given.length && timingSafeEqual(expected, given);
}
