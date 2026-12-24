/**
 * НОМЕР КЛИЕНТА ПОД ПОДОЗРЕНИЕМ (24.12.2026, класс «+992 и восемь цифр»).
 *
 * Живой случай: клиент Instagram ошибся на одну цифру, карточка завелась с номером, по которому нельзя
 * позвонить. Агенты пять раз за одиннадцать дней получили «сеть не пропустила вызов», а система называла
 * номер «не таджикским». Никто не понял, что номер просто записан с ошибкой, и клиента не спросили.
 *
 * Два признака, оба без списка кодов операторов (коды меняются, владелец 03.09.2026 и 24.12.2026):
 *  1. длина: у таджикского номера не девять цифр после 992 (общее правило phoneDigitProblem);
 *  2. сеть дважды не пропустила звонок на таджикский номер (сам номер может быть «правильной длины», но с
 *     опечаткой в цифре — тогда оператор отвечает отказом, а не гудками).
 * Порог — два отказа сети: один бывает и у живого номера (сбой оператора), два подряд — уже повод уточнить.
 *
 * Здесь только чтение: что показать у кнопки «Позвонить» (routes/mustReach.ts) и что написать в задачу
 * «Дозвониться» (lib/mustReach.ts). Клиенту никто ничего сам не пишет (решение владельца 24.12.2026).
 */

import { isForeignPhone, phoneDigitProblem, phoneDigitProblemText } from "@royal-home/shared";
import { prisma } from "../db.js";
import { clientPhoneHash } from "./clientPhoneOrigins.js";

/** Начало заметки звонка, который сеть не пропустила (lib/telephony/callTracker.ts, describeNoAnswerReason). */
export const NETWORK_REFUSED_NOTE = "сеть не пропустила вызов";
/** Сколько отказов сети на таджикский номер — уже повод уточнить номер. */
export const NETWORK_REFUSALS_SUSPECT = 2;
/** За какой срок считаем отказы: старые, до исправления номера, не в счёт (см. countNetworkRefusals). */
const LOOKBACK_MS = 30 * 24 * 60 * 60 * 1000;

export const NETWORK_REFUSED_HINT = "Сеть дважды не пропустила звонок: возможно, в номере ошибка. Уточните номер у клиента в переписке";

/**
 * Сколько звонков на ТЕКУЩИЙ номер сеть не пропустила. Отсчёт — с последнего состоявшегося разговора и с
 * того, как текущий номер появился в карточке (ClientPhoneOrigin, если запись есть): исправленный номер
 * начинает с чистого листа. Отдельной отметки «когда сменили основной номер» в базе нет — ОЦЕНКА: у
 * старых карточек без записи происхождения окно — 30 дней. Иностранный номер не в счёт — у него свой
 * текст («международный номер»), и станция его не набирает вовсе.
 */
export async function countNetworkRefusals(clientId: string, now: Date = new Date()): Promise<number> {
  const client = await prisma.client.findUnique({ where: { id: clientId }, select: { phone: true } }).catch(() => null);
  if (!client || isForeignPhone(client.phone)) return 0;
  const [origin, talked] = await Promise.all([
    prisma.clientPhoneOrigin.findFirst({ where: { clientId, phoneHash: clientPhoneHash(client.phone) }, select: { addedAt: true } }),
    prisma.interaction.findFirst({ where: { clientId, type: "CALL", archiveReview: false, callAttempt: "TALKED" }, orderBy: { createdAt: "desc" }, select: { createdAt: true } }),
  ]);
  const since = new Date(Math.max(now.getTime() - LOOKBACK_MS, origin?.addedAt.getTime() ?? 0, talked?.createdAt.getTime() ?? 0));
  return prisma.interaction.count({
    where: {
      clientId,
      type: "CALL",
      // Звонки разбора удалённого (РОП клиенту из Корзины, lib/archiveReviewCall.ts) — не работа агента
      // по карточке: подсказка и задача «уточните номер» считаются только по обычным звонкам.
      archiveReview: false,
      outcome: "NO_ANSWER",
      createdAt: { gte: since, lte: now },
      notes: { contains: NETWORK_REFUSED_NOTE },
      NOT: { notes: { contains: "международный" } },
    },
  });
}

/** Номер, скорее всего, записан с ошибкой: не та длина или сеть уже хотя бы раз отказала (с текущим — два). */
export async function phoneLooksWrong(clientId: string, now: Date = new Date()): Promise<boolean> {
  const client = await prisma.client.findUnique({ where: { id: clientId }, select: { phone: true } }).catch(() => null);
  if (!client) return false;
  if (phoneDigitProblem(client.phone)?.tajik) return true;
  return (await countNetworkRefusals(clientId, now)) >= NETWORK_REFUSALS_SUSPECT - 1;
}

/**
 * Строка у кнопки «Позвонить» (components/MustReachLine.tsx): что не так с номером, бытовыми словами.
 * null — с номером всё в порядке. Видна и тем, кому номер скрыт маской: цифр она не раскрывает.
 */
export async function clientPhoneHint(client: { id: string; phone: string | null }, now: Date = new Date()): Promise<string | null> {
  const digits = phoneDigitProblemText(client.phone);
  if (digits) return digits;
  return (await countNetworkRefusals(client.id, now)) >= NETWORK_REFUSALS_SUSPECT ? NETWORK_REFUSED_HINT : null;
}
