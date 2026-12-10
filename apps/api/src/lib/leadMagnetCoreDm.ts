// ВОРОНКА «ЧЕК-ЛИСТ» В ЛИЧКЕ, КОТОРУЮ ВЕДЁТ НОВОЕ ЯДРО (10.12.2026).
//
// Приглашение воронки уходит ответом на комментарий (lib/leadMagnet.ts,
// tryLeadMagnetComment), а следующий шаг — нажатие «Хочу чек-лист» / «Я
// подписался» — приходит человеку в Direct. Старый обработчик лички
// (routes/webhooks.ts) звал tryLeadMagnetMessage, но для аккаунта, который
// переведён на ядро, вебхук выходит раньше («dm_lane_core»), а ядро про
// кампании воронки не знает: человек нажимал кнопку и получал обычный ответ
// бота вместо файла. Проверка прода 10.12: с перевода основного аккаунта на
// ядро (15.10) ни одной выдачи по новым комментариям.
//
// Здесь — одна дверь перед ходом ядра: если ЭТО сообщение — шаг воронки,
// ход забирает воронка (проверка подписки, файл, догоняющее сообщение — всё в
// lib/leadMagnet.ts), а ядро на него не отвечает. Узко, чтобы не перехватить
// обычный вопрос: только нажатая кнопка воронки или человек, которого воронка
// пригласила/обслужила за последние две недели.
import { prisma } from "../db.js";
import { logSystemError } from "./systemError.js";
import { decryptCustomerIngressPayload } from "./customerIngressPayload.js";
import { isDmFunnelKeyword, tryLeadMagnetMessage, leadMagnetPayloadCampaignId } from "./leadMagnet.js";

/** Код билета ядра, когда ход забрала воронка: намеренная тишина ядра (customerIntendedSilence.ts). */
export const LEAD_MAGNET_HANDLED = "lead_magnet_handled";

/** Сколько после приглашения человек считается «в воронке» для лички ядра. */
export const LEAD_MAGNET_CORE_WINDOW_MS = 14 * 24 * 60 * 60 * 1000;

type Ticket = {
  order: bigint; scopeKey: string; endpointScopeId: string | null; payloadVersion: number | null;
  payloadCiphertext: string | null; payloadHash: string | null;
};

/** true — сообщение обработала воронка, ход ядра не нужен. Любой сбой — false: ядро ответит как обычно. */
export async function leadMagnetTookCoreTicket(eventKey: string): Promise<boolean> {
  try {
    const [row] = await prisma.$queryRaw<Ticket[]>`SELECT "order","scopeKey","endpointScopeId","payloadVersion",
      "payloadCiphertext","payloadHash" FROM "CustomerPropertyIngressTicket" WHERE "eventKey"=${eventKey}`;
    if (!row || row.payloadVersion !== 1 || !row.payloadCiphertext || !row.payloadHash || !row.endpointScopeId) return false;
    const payload = decryptCustomerIngressPayload({ version: 1, eventKey, order: row.order.toString(), scopeKey: row.scopeKey,
      endpointScopeId: row.endpointScopeId, payloadHash: row.payloadHash }, row.payloadCiphertext);
    if (payload.channel !== "INSTAGRAM" || payload.eventKind === "website_message") return false;
    if (payload.observations.providerEcho || payload.observations.referralOnly) return false;
    if (!(await leadMagnetOwnsCoreMessage(payload.peer, payload.postbackPayload, new Date(), payload.inputText))) return false;
    return await tryLeadMagnetMessage({ channel: "INSTAGRAM", senderId: payload.peer, accountExternalId: payload.accountExternalId,
      text: payload.inputText, payload: payload.postbackPayload });
  } catch (err) {
    void logSystemError("meta", `Воронка в личке ядра: шаг не обработан, ответит обычный бот (${err instanceof Error ? err.message : String(err)})`,
      { dedupKey: "lead-magnet-core-dm" });
    return false;
  }
}

/** Узкий вопрос «это шаг воронки?»: кнопка воронки, свежая выдача этому человеку или
 *  кодовое слово кампании, написанное в личку без комментария (владелец 10.12.2026). */
export async function leadMagnetOwnsCoreMessage(
  peer: string, postbackPayload?: string, now: Date = new Date(), text?: string,
): Promise<boolean> {
  if (leadMagnetPayloadCampaignId(postbackPayload)) return true;
  if (await isDmFunnelKeyword(text)) return true;
  const fresh = await prisma.leadMagnetDelivery.findFirst({
    where: { igUserId: peer, invitedAt: { gte: new Date(now.getTime() - LEAD_MAGNET_CORE_WINDOW_MS) } },
    select: { id: true },
  });
  return Boolean(fresh);
}
