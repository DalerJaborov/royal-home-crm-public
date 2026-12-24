import { z } from "zod";
import type { CustomerAgentAttachmentInput } from "../ai/customerAgentAttachmentInput.js";
import { customerDmAttachmentInput } from "./customerDmAttachmentInput.js";
import { customerForeignShareCandidate } from "./customerSharedPublication.js";
import type { CustomerNormalizedIngressInput } from "./customerIngressPayload.js";
import { resolveCustomerPropertyTurnContext, type CustomerPropertyTurnContext } from "./customerPropertyTurnContext.js";
import { prisma } from "../db.js";
import { inspectAuthenticatedCustomerInput, recoverCustomerPendingEnvelope,
  inspectRecoveredCustomerPendingEnvelope } from "./customerIngressAuthority.js";
import { recoverAndFinalizeCustomerInboxInput } from "./customerIngressRecovery.js";
import { recordScopedCustomerInput } from "./customerQualifierLedger.js";
import { loadCustomerDmCoreQualifierLane, refreshCustomerQualifierProjection, type ScopedCustomerQualifierLane } from "./customerQualifierContext.js";
import { loadCustomerTransportForConversation } from "./customerConversationScope.js";
import { noteRealInbound } from "./outboundShield.js";
import { scheduleCorePeerName } from "./chatPeerName.js";
import { returnTrashedClientBeforeTurn, scheduleTrashReturnCheck, type TrashReturnOutcome } from "./trashReturn.js";
import { scheduleConversationDossier } from "./conversationDossier.js";

export type PreparedCustomerDmCoreContext =
  | { status: "prepared"; lane: ScopedCustomerQualifierLane; focus: CustomerPropertyTurnContext | null;
      attachmentInput?: CustomerAgentAttachmentInput; attachmentPropertyReference: boolean;
      /** Captions Meta sent with the shared posts of this input ("" for media without one). */
      captions: readonly string[];
      /** Necessary condition for "somebody else's publication"; the lookup outcome decides the rest (see customerDmAgentTurn). */
      foreignShareCandidate: boolean;
      media: CustomerNormalizedIngressInput["media"] }
  | { status: "already_planned" }
  | { status: "ignored"; reason: string }
  /** `detail` — какая именно проверка не прошла (только диагностика, Б4 28.11.2026): билет `heldDetail`. */
  | { status: "held"; reason: string; detail?: string };

/** Join live and recovered intake through the SAME genuine durable FINAL.
 * No synthetic request, authority from JSON, second sequence or paid/model I/O.
 * Compatibility routing belongs before this adapter; a managed HOLD never
 * falls back to the old full turn. Context preparation is not a lease/plan. */
export async function prepareCustomerDmInboxCoreContext(eventKey: unknown): Promise<PreparedCustomerDmCoreContext> {
  const parsed = z.string().regex(/^[a-f0-9]{64}$/).safeParse(eventKey);
  if (!parsed.success) return { status: "held", reason: "invalid_event_key" };
  try {
    const stored = await prisma.customerPropertyIngressTicket.findUnique({ where: { eventKey: parsed.data },
      select: { tombstonedAt: true, processingState: true } });
    if (!stored) return { status: "held", reason: "ticket_missing" };
    if (stored.tombstonedAt) return { status: "held", reason: "ticket_tombstoned" };
    if (stored.processingState === "PLANNED") return { status: "already_planned" };
    // Чат карточки из Корзины (поток P2, 24.12.2026): ход при такой карточке удерживается всегда, а вернуть её после
    // приёма сообщения — значит «состарить» его ревизию навсегда. Поэтому решение — до приёма, но после отсева эха, нашего
    // аккаунта и сотрудника (ревью 24.12: их сообщение карточку не возвращает) — lib/trashReturn.ts.
    const trash: { outcome: TrashReturnOutcome | null } = { outcome: null };
    const recovered = await recoverAndFinalizeCustomerInboxInput(parsed.data, {
      beforeAccept: async () => { trash.outcome = await returnTrashedClientBeforeTurn(parsed.data); } });
    const trashReturn = trash.outcome;
    if (recovered.status !== "finalized") return recovered;
    const { input, ticket } = recovered;
    const evidence = inspectAuthenticatedCustomerInput(input);
    if (!evidence || !["INSTAGRAM", "FACEBOOK", "WHATSAPP", "WEBSITE"].includes(evidence.channel)) {
      return { status: "held", reason: "unsupported_channel" };
    }
    const pending = await recoverCustomerPendingEnvelope(parsed.data);
    const payload = pending.status === "pending" ? inspectRecoveredCustomerPendingEnvelope(pending.envelope) : null;
    if (!payload || payload.eventKey !== ticket.eventKey || payload.order !== ticket.order ||
        payload.payload.channel !== evidence.channel || payload.payload.peer !== evidence.peer ||
        payload.payload.eventId !== evidence.eventId || payload.payload.inputText !== evidence.inputText ||
        payload.verification.accountId !== ticket.accountId || payload.verification.endpointScopeId !== ticket.endpointScopeId ||
        payload.verification.issuedAt !== evidence.issuedAt) return { status: "held", reason: "payload_binding_unavailable" };
    // Имя собеседника — теперь, когда строка чата точно есть (ревью 24.12.2026). В отрыве: ход не ждёт сети,
    // ошибка не доходит; пишется только пустое `BotConversation.name` (lib/chatPeerName.ts). Имя WhatsApp берём из
    // сохранённого конверта: вебхук принимает api, а ход ведёт отдельный процесс worker, память у них разная.
    if (evidence.channel !== "WEBSITE") {
      scheduleCorePeerName({ conversationId: ticket.conversationId, channel: evidence.channel,
        subscriberId: evidence.peer, accountId: ticket.accountId ?? null,
        webhookName: payload.payload.displayName ?? null });
    }
    const canonicalTicket = { ...ticket, evidence: payload.payload.propertyEvidence };
    if (!await recordScopedCustomerInput({ channel: evidence.channel, subscriberId: evidence.peer,
      skipSaveIncoming: false, replyToMessageId: payload.payload.replyToMessageId }, input, canonicalTicket,
      { ...(payload.payload.accountExternalId ? { accountExternalId: payload.payload.accountExternalId } : {}),
        media: payload.payload.media, kinds: payload.payload.observations.classifier?.mediaKinds })) {
      return { status: "held", reason: "input_record_unavailable" };
    }
    // Запасной путь: в начале хода решить не удалось (сбой) — задание после хода (lib/trashReturn.ts). Привязку посреди
    // хода не трогаем (ревизии обращения).
    if (!trashReturn || trashReturn.status === "busy") await scheduleTrashReturnCheck(ticket.conversationId);
    // Досье собеседника (lib/conversationDossier.ts): привязка старого чата и то, что бот узнал, — ПОСЛЕ хода (задание ждёт
    // конца хода и отправки). Посреди хода привязку не трогаем: ответ клиенту удержался бы.
    await scheduleConversationDossier(ticket.conversationId);
    // CORE bypasses the legacy webhook loop's noteRealInbound. Without this
    // genuine FINAL observation, its replies were classified as initiatives
    // and could be silenced by the global initiative pulse. Never renew age or
    // clear a native/HUMAN pause after the original controller was captured
    // (the shield pause itself is lifted earlier, in the acceptance transaction
    // of customerIngressRecovery, before the fence is captured). Every signed
    // Meta input counts, public_envelope included: its age used to stay unset.
    if (evidence.provenance === "meta_signature") {
      const transport = await loadCustomerTransportForConversation(ticket.conversationId);
      if (!transport || !evidence.acceptedFence || transport.endpointScopeId !== ticket.endpointScopeId || transport.channel !== evidence.channel ||
          transport.accountId !== ticket.accountId || transport.scopeRevision !== evidence.acceptedFence.scopeRevision) {
        return { status: "held", reason: "original_context_changed", detail: "context.transport_changed" };
      }
      await noteRealInbound({ channel: evidence.channel, subscriberId: evidence.peer, transport,
        providerId: evidence.eventId, now: new Date(evidence.issuedAt), preserveNativeOwner: true });
    }
    // Complete this original IN public focus before minting a point-in-time
    // principal: real P03 updates advance canonical semantic stateRevision.
    // The following genuine lane checks still reject newer IN/controller changes.
    const focus = await resolveCustomerPropertyTurnContext({ status: "admitted", ticket: canonicalTicket }, [canonicalTicket]);
    if (focus?.superseded) return { status: "held", reason: "original_context_changed", detail: "context.focus_superseded" };
    const lane = await loadCustomerDmCoreQualifierLane({ authenticatedInput: input, ticket: canonicalTicket });
    if (lane.mode === "legacy") return { status: "held", reason: "core_policy_not_active" };
    // Код для потребителей прежний (original_context_changed), а что именно не прошло — в detail: пауза, слияние профиля,
    // смена версии бота и т. п. до 28.11 были неразличимы (Б4).
    if (lane.mode !== "scoped") return { status: "held", reason: "original_context_changed", detail: `lane.${lane.detail ?? lane.reason}` };
    const current = await refreshCustomerQualifierProjection(lane);
    if (current.status !== "current") return { status: "held", reason: "original_context_changed", detail: `refresh.${current.detail ?? current.reason}` };
    const attachmentInput = customerDmAttachmentInput(payload.payload);
    return { status: "prepared", lane: { ...lane, context: current.context }, focus,
      attachmentInput, media: structuredClone(payload.payload.media),
      foreignShareCandidate: customerForeignShareCandidate({ kinds: attachmentInput?.kinds, propertyEvidence: payload.payload.propertyEvidence }),
      captions: payload.payload.observations.classifier?.mediaCaptions ?? [],
      attachmentPropertyReference: payload.payload.propertyEvidence.some(item =>
        ["media", "url", "ad", "public_selector", "reply"].includes(item.kind)) };
  } catch {
    return { status: "held", reason: "storage_unavailable" };
  }
}
