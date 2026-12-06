import { customerPropertyFocusSchema, type CustomerPropertyEvidence } from "@royal-home/shared";
import type { ConversationPropertySource } from "../generated/prisma/client.js";
import { prisma } from "../db.js";
import { automationSwitchOn } from "./automationSwitches.js";
import { describeError } from "./describeError.js";
import { correctLeadOwnerForFocus } from "./leadPropertyCorrection.js";
import { focusAdOnlyStale } from "./conversationProperty.js";
import { linkConversationProperty } from "./propertyVoice/linkConversation.js";
import { logSystemError } from "./systemError.js";

/**
 * ОБЪЕКТ, УЗНАННЫЙ НОВЫМ БОТОМ, — ХОЗЯИНУ ОБЪЕКТА (27.11.2026, владелец: «бот должен узнать объект и по рекламе,
 * и по переписке, и по скриншотам… чтобы агенты не теряли своих клиентов»).
 *
 * Новый бот (CORE, WhatsApp/Instagram/Facebook) узнаёт объект разговора — номер, ссылку, пересланный пост или ролик,
 * скриншот, рекламу — и складывает его в одно место: `BotConversation.customerPropertyFocus`. До этой правки фокус
 * кормил только ответ клиенту: заявка из переписки шла без объекта (кроме рекламы), а связь «диалог ↔ объект»
 * (lib/propertyVoice/linkConversation.ts), которая будит хозяина объекта, новым ботом не писалась вовсе.
 *
 * Здесь две точки, обе за рубильником `chatObjectToOwnerEnabled` (ВЫКЛ — поведение до 27.11):
 *  • `linkResolvedCustomerFocus` — после записи узнанного фокуса: связь «диалог ↔ объект» и уведомление хозяину; там же
 *    (свой рубильник, 05.12.2026) поправка заявки, если клиент после неё назвал объект другого агента
 *    (lib/leadPropertyCorrection.ts);
 *  • `customerFocusPropertyForLead` — при оформлении заявки покупателя: объект фокуса идёт в заявку как «назван явно»
 *    (services/leads/assignment.ts::pickByExplicitProperty — там же проверка «продан/снят» и «хозяин отключён»).
 *
 * Продавцу объект фокуса заявку не направляет: он описывает СВОЁ жильё, и похожий наш объект — чужой агент
 * (то же правило, что у рекламы, lib/conversationProperty.ts, и у звонка).
 */

/** Сколько дней объект, узнанный в переписке, ещё направляет заявку покупателя. */
export const FOCUS_FRESH_DAYS = 14;

/** Чем клиент указал на объект — источник связи «диалог ↔ объект» (первое узнавание не перезаписывается). */
export function focusInterestSource(evidence: readonly Pick<CustomerPropertyEvidence, "kind">[]): ConversationPropertySource {
  const kinds = new Set(evidence.map(item => item.kind));
  if (kinds.has("ad")) return "AD_REFERRAL";
  if (kinds.has("url")) return "LISTING_LINK";
  if (kinds.has("media") || kinds.has("reply")) return "SHARED_MEDIA";
  return "NUMBER_IN_TEXT";
}

/** Никогда не бросает: ответ клиенту уже ушёл, связь — след для хозяина и раздачи. */
export async function linkResolvedCustomerFocus(conversationId: string,
  focus: { status: string; propertyId: string | null; evidence: readonly Pick<CustomerPropertyEvidence, "kind" | "origin">[] }): Promise<void> {
  if (focus.status !== "resolved" || !focus.propertyId) return;
  try {
    if (await automationSwitchOn("chatObjectToOwnerEnabled")) {
      await linkConversationProperty({ conversationId, propertyId: focus.propertyId, source: focusInterestSource(focus.evidence) });
    }
  } catch (err) {
    void logSystemError("api", `Объект, узнанный ботом, не связан с перепиской: ${describeError(err)}`, { dedupKey: "customer-focus-owner-link" });
  }
  // Заявка уже ушла хозяину другого объекта, а клиент назвал этот: поправка (сама не бросает, свой рубильник внутри).
  await correctLeadOwnerForFocus(conversationId, focus);
}

/**
 * ГОНКА ПОПРАВКИ С ЗАВЕДЕНИЕМ ЗАЯВКИ (06.12.2026, отложено из ревью #580). Заявка заводится фоном ПОСЛЕ хода (задание
 * приёма «только заявки», приём ядра и его раздача), а объект, который клиент назвал следующим сообщением, узнаётся в
 * своём ходе. Если узнавание успело раньше, чем у заявки появились карточка и агент, поправка видела «карточки нет» и
 * молча пропускалась, а заявка потом уходила хозяину прежнего объекта (взятого в момент первого хода). Поэтому тот,
 * кто заявку завёл и раздал, сверяет её с ТЕКУЩИМ фокусом переписки сам: кто из двух закончил последним, тот и поправит.
 * Все проверки (рубильники, «одна поправка на заявку», окно, закон П-3) — внутри correctLeadOwnerForFocus. Не бросает.
 */
export async function reconcileLeadOwnerWithFocus(conversationId: string | null | undefined): Promise<void> {
  if (!conversationId) return;
  try {
    const row = await prisma.botConversation.findUnique({ where: { id: conversationId }, select: { customerPropertyFocus: true } });
    const parsed = customerPropertyFocusSchema.safeParse(row?.customerPropertyFocus);
    if (!parsed.success || parsed.data.status !== "resolved" || !parsed.data.propertyId) return;
    await correctLeadOwnerForFocus(conversationId, parsed.data);
  } catch (err) {
    void logSystemError("api", `Сверка заявки с объектом переписки не выполнена: ${describeError(err)}`, { dedupKey: "customer-focus-owner-reconcile" });
  }
}

/**
 * Объект текущего фокуса переписки для заявки ПОКУПАТЕЛЯ, или null. Фокус берётся той же переписки и той же области
 * (scopeKey), что и заявка; только «узнан» (resolved) — «похожих несколько» и «не найден» заявку не направляют.
 */
export async function customerFocusPropertyForLead(nativeId: string | null | undefined, scopeKey: string): Promise<string | null> {
  if (!nativeId) return null;
  try {
    if (!await automationSwitchOn("chatObjectToOwnerEnabled")) return null;
    const row = await prisma.botConversation.findUnique({ where: { id: nativeId }, select: { customerPropertyFocus: true } });
    const parsed = customerPropertyFocusSchema.safeParse(row?.customerPropertyFocus);
    if (!parsed.success || parsed.data.scopeKey !== scopeKey || parsed.data.status !== "resolved") return null;
    // Старый фокус не решает за свежий разговор (ревью 27.11): объект, названный больше FOCUS_FRESH_DAYS назад,
    // заявку не направляет — человек мог давно искать другое.
    const owner = await prisma.customerPropertyIngressTicket.findUnique({ where: { eventKey: parsed.data.eventKey }, select: { receivedAt: true } });
    if (!owner || owner.receivedAt.getTime() < Date.now() - FOCUS_FRESH_DAYS * 24 * 60 * 60 * 1000) return null;
    // Фокус держится только на рекламе, а она уже просрочена (одна дверь срока рекламы, lib/conversationProperty.ts).
    if (await focusAdOnlyStale(parsed.data)) return null;
    return parsed.data.propertyId;
  } catch (err) {
    // Не прочитали фокус — заявка всё равно создаётся (обычной раздачей), но молча терять нельзя.
    void logSystemError("api", `Объект переписки для заявки не прочитан, заявка уйдёт обычной раздачей: ${describeError(err)}`,
      { dedupKey: "customer-focus-owner-lead" });
    return null;
  }
}
