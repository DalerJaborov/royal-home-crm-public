/**
 * КЛИЕНТ ПОСЛЕ ЗАЯВКИ НАЗВАЛ ДРУГОЙ ОБЪЕКТ — ЗАЯВКА ХОЗЯИНУ ЭТОГО ОБЪЕКТА (05.12.2026, рубильник botLeadOwnerCorrectionEnabled).
 *
 * ФАКТ (прод 03.12.2026): заявку завели на объект старой рекламы и отдали его хозяину как «клиенту по своему объекту»;
 * через полминуты клиент написал номер своего объекта (другого агента). Узнавание объекта на следующих ходах только
 * будило хозяина нового объекта, а перекинуть заявку не было пути вовсе: напоминание, эскалация, и никто не переназначил.
 *
 * Правило: объект узнан ЯВНЫМ признаком клиента (ссылка, номер, пост — не реклама), заявка покупателя ушла хозяину
 * ДРУГОГО объекта по причине «свой объект» (own_property_* / пост), и этот прежний объект взят НЕ из слов клиента, а из
 * рекламы разговора (или из памяти о ней); заявка назначена не раньше CORRECTION_WINDOW_MS назад и ещё ни разу так не
 * поправлялась (без «пинг-понга» между агентами); оба рубильника ВКЛ (`chatObjectToOwnerEnabled` и свой); хозяин нового
 * объекта может принять заявку (те же ступени, что у раздачи: services/leads/assignment.ts::explicitPropertyOwnerAssignment) —
 *  • заявка ещё не принята или принята меньше CORRECTION_FRESH_ACCEPT_MS назад, и рубильник ВКЛ: передать хозяину через
 *    единственную дверь смены агента (changeClientAgent: закон П-3 там же — принят и был контакт, значит не передаём, а
 *    эскалируем руководителю), с записью в истории карточки и пушем новому агенту;
 *  • иначе (рубильник ВЫКЛ, заявка давно принята или уже поправлялась, вышло окно, хозяин недоступен) — одно уведомление
 *    руководителю, решает человек; заявка по объекту, который клиент назвал сам, — только запись в истории карточки.
 * Никогда не бросает: ответ клиенту уже ушёл, это след для людей и раздачи.
 */
import { prisma } from "../db.js";
import { automationSwitchOn } from "./automationSwitches.js";
import { conversationAdOriginPropertyId, focusHasExplicitSign } from "./conversationProperty.js";
import { describeError } from "./describeError.js";
import { notifyFeedOnly } from "./notifications.js";
import { OWN_PROPERTY_ASSIGN_REASONS } from "./propertyOwner.js";
import { findAgentsWithPermission } from "./recipients.js";
import { logSystemError } from "./systemError.js";
import { logTimeline } from "./timeline.js";

/** «Только что принята»: агент успел нажать «Принять», но ещё не говорил с клиентом. */
export const CORRECTION_FRESH_ACCEPT_MS = 2 * 60 * 60 * 1000;
export const LEAD_PROPERTY_CORRECTION_SOURCE = "bot.property_correction";
/** Поправка — о только что заведённой заявке: дальше клиент просто спрашивает о втором объекте. */
export const CORRECTION_WINDOW_MS = 24 * 60 * 60 * 1000;

export type LeadPropertyCorrectionResult =
  | { status: "moved"; toAgentId: string }
  | { status: "notified"; reason: "switch_off" | "accepted" | "owner_unavailable" | "policy" | "race" | "already_corrected" | "window" }
  | { status: "noted"; reason: "named_by_client" }
  | { status: "skipped"; reason: string };

async function notifyManagersOnce(input: { clientId: string; clientShortId: number; newShortId: number | null; oldShortId: number | null }): Promise<void> {
  const supervisors = await findAgentsWithPermission("clients.assign");
  await notifyFeedOnly(supervisors, {
    kind: "lead",
    title: "Клиент назвал другой объект",
    body: `Клиент №${input.clientShortId} в переписке назвал объект${input.newShortId ? ` №${input.newShortId}` : ""}, а заявка ведётся по объекту${
      input.oldShortId ? ` №${input.oldShortId}` : ""}. Проверьте, кому её вести.`,
    url: `/clients/${input.clientShortId}`,
    // Тот же клиент и тот же объект — одно уведомление (повтор складывается в счётчик), а не по одному на сообщение.
    tag: `lead-property-correction-${input.clientId}-${input.newShortId ?? "x"}`,
  });
}

export async function correctLeadOwnerForFocus(conversationId: string,
  focus: { status: string; propertyId: string | null; evidence: readonly { kind: string; origin?: string }[] }, now: Date = new Date()): Promise<LeadPropertyCorrectionResult> {
  try {
    if (focus.status !== "resolved" || !focus.propertyId) return { status: "skipped", reason: "not_resolved" };
    // Реклама — не слова клиента: первое касание не «поправляет» заявку, заведённую по нему же.
    if (!focusHasExplicitSign(focus.evidence)) return { status: "skipped", reason: "no_explicit_sign" };
    // «Переписка по объекту: заявка хозяину» выключена — объект из переписки заявку не направляет вовсе (как до 27.11).
    if (!await automationSwitchOn("chatObjectToOwnerEnabled")) return { status: "skipped", reason: "chat_switch_off" };
    const conversation = await prisma.botConversation.findUnique({ where: { id: conversationId }, select: { clientId: true } });
    if (!conversation?.clientId) return { status: "skipped", reason: "no_card" };
    const client = await prisma.client.findUnique({ where: { id: conversation.clientId }, select: {
      id: true, shortId: true, kind: true, deletedAt: true, assignedAgentId: true, acceptedAt: true, assignReason: true, assignedAt: true,
      matchedPropertyId: true, assignmentRefusedAt: true, assignmentCompletedAt: true,
      matchedProperty: { select: { shortId: true } } } });
    if (!client || client.deletedAt || client.kind !== "BUYER" || !client.assignedAgentId) return { status: "skipped", reason: "not_buyer_lead" };
    // Только заявка «по объекту»: заявку, отданную очередью или по просьбе клиента, объект переписки не перекидывает.
    if (!client.assignReason || !OWN_PROPERTY_ASSIGN_REASONS.includes(client.assignReason)) return { status: "skipped", reason: "not_own_property" };
    if (client.matchedPropertyId === focus.propertyId) return { status: "skipped", reason: "same_property" };
    const target = await prisma.property.findUnique({ where: { id: focus.propertyId }, select: { shortId: true } });
    const ids = { clientId: client.id, clientShortId: client.shortId, newShortId: target?.shortId ?? null, oldShortId: client.matchedProperty?.shortId ?? null };
    // Прежний объект клиент назвал сам (не реклама разговора): второй объект — это интерес, а не поправка. Заявку не
    // двигаем и руководителя не зовём, агенту — строка в истории карточки.
    const adOrigin = await conversationAdOriginPropertyId(conversationId);
    if (!adOrigin || adOrigin !== client.matchedPropertyId) {
      await logTimeline({ clientId: client.id, actor: { kind: "system", source: LEAD_PROPERTY_CORRECTION_SOURCE, subjectAgentId: client.assignedAgentId },
        type: "SYSTEM", notes: `Клиент в переписке назвал ещё объект${ids.newShortId ? ` №${ids.newShortId}` : ""}` });
      return { status: "noted", reason: "named_by_client" };
    }
    // Одна поправка на заявку: «#B», потом «#C», потом снова «#B» не гоняют клиента между агентами.
    const corrected = await prisma.auditLog.findFirst({ where: { entityType: "Client", entityId: client.id, action: "CLIENT_AGENT_CHANGE",
      meta: { path: ["source"], equals: LEAD_PROPERTY_CORRECTION_SOURCE } }, select: { id: true } });
    if (corrected) {
      await notifyManagersOnce(ids);
      return { status: "notified", reason: "already_corrected" };
    }
    if (now.getTime() - client.assignedAt.getTime() > CORRECTION_WINDOW_MS) {
      await notifyManagersOnce(ids);
      return { status: "notified", reason: "window" };
    }
    // services/leads → lib → services: цикл импортов, поэтому раздачу и дверь смены агента берём динамически.
    const { explicitPropertyOwnerAssignment, recordAssignReasonTx } = await import("../services/leads/assignment.js");
    const assignment = await explicitPropertyOwnerAssignment(focus.propertyId);
    if (!assignment?.agentId) {
      await notifyManagersOnce(ids);
      return { status: "notified", reason: "owner_unavailable" };
    }
    // Тот же агент (его второй объект): владелец верный, менять нечего.
    if (assignment.agentId === client.assignedAgentId) return { status: "skipped", reason: "same_owner" };
    if (!await automationSwitchOn("botLeadOwnerCorrectionEnabled")) {
      await notifyManagersOnce(ids);
      return { status: "notified", reason: "switch_off" };
    }
    const fresh = !client.acceptedAt || now.getTime() - client.acceptedAt.getTime() < CORRECTION_FRESH_ACCEPT_MS;
    if (!fresh || client.assignmentRefusedAt || client.assignmentCompletedAt) {
      await notifyManagersOnce(ids);
      return { status: "notified", reason: "accepted" };
    }
    const { changeClientAgent } = await import("./changeClientAgent.js");
    const toAgentId = assignment.agentId;
    const outcome = await prisma.$transaction(async tx => {
      const changed = await changeClientAgent({ clientId: client.id, toAgentId, actorId: null, source: LEAD_PROPERTY_CORRECTION_SOURCE,
        reason: `Клиент в переписке назвал объект${ids.newShortId ? ` №${ids.newShortId}` : ""} вместо${ids.oldShortId ? ` №${ids.oldShortId}` : " прежнего"}: заявка передана хозяину объекта`,
        // Арбитр гонок: заявку за это время передали руками, приняли или сменили объект — не трогаем.
        guardWhere: { assignedAgentId: client.assignedAgentId, acceptedAt: client.acceptedAt, matchedPropertyId: client.matchedPropertyId,
          assignmentRefusedAt: null, assignmentCompletedAt: null },
        // Новый хозяин принимает заявку сам: прежнее «Принять» было о другом объекте.
        data: { assignedAt: now, acceptedAt: null, escalatedAt: null },
        auditMeta: { fromPropertyShortId: ids.oldShortId, toPropertyShortId: ids.newShortId },
        tx });
      if (!changed.ok) return changed.reason ?? "race";
      await recordAssignReasonTx(tx, client.id, toAgentId, assignment);
      return "moved" as const;
    });
    if (outcome !== "moved") {
      // Закон П-3 (принят и был контакт): дверь уже эскалировала руководителю сама — второе уведомление не нужно.
      if (outcome !== "policy") await notifyManagersOnce(ids);
      return { status: "notified", reason: outcome === "policy" ? "policy" : "race" };
    }
    const { sendLeadPush } = await import("./pushLeadActions.js");
    void sendLeadPush(toAgentId, client.id, {
      title: "🔔 Новая заявка",
      body: `Клиент назвал ваш объект${ids.newShortId ? ` №${ids.newShortId}` : ""}, заявка передана вам`,
      url: `/clients/${client.shortId}`,
      tag: `lead-${client.id}`,
    }).catch(err => console.error("[push] поправка объекта после заявки:", err instanceof Error ? err.message : err));
    return { status: "moved", toAgentId };
  } catch (err) {
    void logSystemError("api", `Поправка объекта после заявки не выполнена (диалог ${conversationId}): ${describeError(err)}`,
      { dedupKey: "lead-property-correction" });
    return { status: "skipped", reason: "error" };
  }
}
