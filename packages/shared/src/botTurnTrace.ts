import { z } from "zod";
import { customerAgentDecisionSchema, customerAgentSurfaceSchema, customerAgentSayDropReasonSchema, customerAgentSayStatusSchema, customerAgentAnswerDropReasonSchema } from "./customerAgent.js";
import { customerMutationReceiptSchema } from "./customerMutation.js";

export const BOT_TURN_TRACE_COVERAGE = "meta_website_customer_bot_v1" as const;
export const BOT_CUSTOMER_AGENT_TRACE_COVERAGE = "customer_agent_dm_public_v1" as const;
/** TELEGRAM, TELEGRAM_DIRECT (direct messages of the Telegram channel) and YOUTUBE carry only the one-brain records: shadow
 *  (phase "shadow") and the core channel adapter (phase "channel"). */
export const traceChannelSchema = z.enum(["WHATSAPP", "INSTAGRAM", "FACEBOOK", "WEBSITE", "TELEGRAM", "TELEGRAM_DIRECT", "YOUTUBE"]);
export const traceSourceSchema = z.enum(["webhook", "website", "ai_retry", "manual_retry", "internal", "delivery_status"]);
export const traceOutcomeSchema = z.enum(["incomplete", "completed", "duplicate", "remembered", "echo", "manual", "bot_off", "batched", "no_reply", "failed", "blocked", "partially_sent"]);
/**
 * WHY a turn ended `blocked` or `no_reply` (prod review 24.11.2026: 350 blocked turns had no reason at all, and the stuck-chat
 * retry's `no_reply` loops could not be told apart). A closed list of codes, never text or data; an unknown cause is `other`.
 */
/**
 * WHY the legacy customer turn chose silence (messengers/quietTurn.ts, the one door of `shouldReply: false`; 23.12.2026).
 * `decision` — the bot DECIDED this message gets no text reply (spam, a foreign reel, «ok» after our line, the channel was
 * off…): the message is stamped `quietDecision`, and the 30-minute stuck-chat retry never answers it later.
 * `wait` — the bot could not answer NOW (staff pause, a newer message, the model was down…): the retry may still answer.
 */
export const BOT_QUIET_REASONS = {
  // «Решение» — только по содержанию реплики: повтор её больше не берёт (отметка quietDecision навсегда).
  silent_input: "decision", spam: "decision", repeat_thanks: "decision", ack_only: "decision",
  bare_share_repeat: "decision", off_topic: "decision", operator_silent: "decision", photo_ack_repeat: "decision",
  // «Не пишите мне» повторно или «ок» после нашей фразы «больше не будем писать» (поток O, 24.12.2026).
  opt_out: "decision",
  // «Ожидание» — условие меняется (бот или канал включат, лимит ИИ обновится, окно сотрудника кончится, модель оживёт):
  // повтор ведёт себя как до 23.12 (ревью 23.12, В1).
  bot_off: "wait", channel_off: "wait", ai_budget: "wait",
  operator_yields: "wait", operator_fallback: "wait", operator_content_silence: "wait",
  // Ответ на эту реплику уже уходил в Meta: второй отправки не будет никогда (защита от двойного ответа).
  reply_attempted: "decision",
  paused: "wait", staff_took_over: "wait", superseded: "wait", merged_into_other_turn: "wait", property_managed: "wait",
  lane_core: "wait", lane_held: "wait", scope_denied: "wait", lead_silent: "wait", accept_failed: "wait",
  no_outgoing: "wait", ai_unavailable: "wait",
} as const satisfies Record<string, "decision" | "wait">;
export type BotQuietReason = keyof typeof BOT_QUIET_REASONS;
const BOT_QUIET_REASON_CODES = Object.keys(BOT_QUIET_REASONS) as [BotQuietReason, ...BotQuietReason[]];
export const botQuietReasonSchema = z.enum(BOT_QUIET_REASON_CODES);
export const traceOutcomeReasonSchema = z.enum([
  ...BOT_QUIET_REASON_CODES,
  // the stuck-chat retry met a message the bot had already decided to leave unanswered (quietDecision)
  "quiet_decision",
  // the customer DM belongs to the core / a held lane, not to this (legacy) path
  "dm_lane_held", "dm_lane_core",
  // the reply was ready, but its customer authority went stale / the core held it / the property reply was held
  "principal_stale", "reply_held", "property_reply_held",
  // our own outbound shield, a Meta policy block or warning on the account, a dead channel key (HTTP 401, Meta 190/102)
  "outbound_shield", "meta_send_block", "meta_send_warned", "channel_key_dead",
  // stuck-chat retry: why nothing was (re)sent
  "outbox_owned", "turn_terminal", "held_routing", "turn_changed", "account_disabled", "no_transport", "already_attempted",
  // the replayed turn itself returned no reply (a rule, a lane or the bot chose silence)
  "bot_silent",
  "other",
]);
export const traceStageSchema =z.enum(["ingress", "media_download", "asr", "vision", "resolution", "model", "qualifier_guards", "reply_chain", "recovery", "send", "stamp", "final"]);
const key = z.string().regex(/^[a-f0-9]{64}$/).nullable();
const count = z.number().int().nonnegative();
const time = z.string().datetime();
export const botIngressShapeSchema = z.strictObject({
  eventReferral: z.boolean(), messageReferral: z.boolean(), postbackReferral: z.boolean(),
  quickReplyPayload: z.boolean(), postbackPayload: z.boolean(), replyTo: z.boolean(),
  story: z.boolean(), attachments: count.max(1000), normalizedReferral: z.boolean(),
});
export const traceTextSchema = z.strictObject({ present: z.boolean(), chars: count, text: z.string().max(2000).optional() });
export const traceResolutionFactSchema = z.strictObject({
  kind: z.enum(["ad", "shared", "reply_to", "active", "showcase"]),
  propertyKey: key, status: z.enum(["found", "missing", "unknown"]),
  resolutionStatus: z.enum(["pending", "resolved", "ambiguous", "missing", "denied"]).optional(),
  provenanceKinds: z.array(z.enum(["ad", "url", "media", "reply", "public_selector", "untrusted_reference"])).max(6).optional(),
  candidateCount: z.number().int().min(0).max(8).optional(), superseded: z.boolean().optional(),
});
export const traceModelProjectionSchema = z.strictObject({
  object: z.boolean(), reply: traceTextSchema, replyType: z.enum(["string", "array", "missing", "other"]),
  readyType: z.enum(["boolean", "missing", "other"]), confidentType: z.enum(["boolean", "missing", "other"]),
  leadPresent: z.boolean(), jobPresent: z.boolean(), showingPresent: z.boolean(), topicPresent: z.boolean(),
});
export const traceModelAttemptSchema = z.strictObject({
  index: count, endpoint: z.enum(["lead-qualify", "assistant-tools"]), model: z.string().regex(/^[a-zA-Z0-9._-]{1,100}$/),
  cacheUsed: z.boolean().nullable(), outcome: z.enum(["started", "returned", "parsed", "invalid", "wrong_tool", "multiple_calls", "empty", "blocked", "error"]),
  protocolIssue: z.enum(["wrong_tool", "multiple_calls"]).optional(),
  durationMs: count, projection: traceModelProjectionSchema.optional(),
  schemaIssues: z.array(z.strictObject({ path: z.enum(["reply", "ready", "confident", "lead", "jobApplication", "showing", "topic", "other"]), code: z.enum(["invalid_type", "invalid_value", "too_small", "too_big", "unrecognized_keys", "custom", "other"]) })).max(16),
});
export const traceFilterDeltaSchema = z.strictObject({
  guard: z.enum(["price", "discount", "availability", "media_apology", "reply_chain", "recovery", "place", "renovation"]),
  attemptIndex: count, stage: z.enum(["qualifier_guards", "reply_chain", "recovery"]),
  before: traceTextSchema, after: traceTextSchema, changed: z.boolean(), guardHits: count,
});
export const traceOutgoingPartSchema = z.strictObject({
  ordinal: count, kind: z.enum(["text", "image", "audio", "file", "video", "buttons", "location", "reaction", "other"]),
  origin: z.enum(["bot", "regenerated", "neutral", "widget"]), requestedAt: time, finishedAt: time.nullable(),
  providerOutcome: z.enum(["started", "accepted", "failed", "unknown", "blocked", "available_to_widget", "delivered", "read"]),
  midKey: key, stampOutcome: z.enum(["not_attempted", "success", "failed", "missing"]), text: traceTextSchema,
  visibleAt: time.optional(),
});
export const traceTimingSchema = z.strictObject({ stage: traceStageSchema, durationMs: count });
// Metadata only. Known decisions/outcomes derive from their ONE existing contract.
const decisionKind = z.union(customerAgentDecisionSchema.options.map(option => option.shape.kind));
const receiptOutcome = z.union(customerMutationReceiptSchema.options.map(option => option.shape.outcome));
export const traceCustomerCoreReasonSchema = z.enum(["context_changed", "operation_stopped", "effect_unknown", "protocol_invalid", "limit", "unsupported", "needs_review", "other"]);
export const traceCustomerProtocolReasonSchema = z.enum(["invalid_model_turn", "mixed_model_protocol", "missing_model_parts", "duplicate_call_id", "invalid_model_call", "invalid_call_id", "call_id_reused", "invalid_model_decision", "duplicate_tool_definition"]);
/** Exact internal held reason, retained only when it matches a known Core stop code. */
export const traceCustomerCoreStopCodeSchema = z.enum([
  "managed_operation_required", "publication_context_invalid", "context_scope_mismatch", "media_surface_unqualified", "input_limit",
  "duplicate_tool_definition", "public_write_definition_denied", "unsupported_decision_evidence", "facts_unavailable", "invalid_model_turn",
  "missing_model_parts", "duplicate_call_id", "invalid_model_call", "invalid_call_id", "call_id_reused", "effect_unknown",
  "repeated_effect_denied", "invalid_model_decision", "surface_decision_denied", "receipt_requires_reconciliation", "model_payload_limit",
  "tool_limit", "unavailable_tool", "output_limit", "round_limit", "operation_stopped", "turn_deadline", "turn_unavailable",
  "port_not_started", "port_deadline", "port_cancelled", "original_context_changed", "public_write_denied", "invalid_server_observation",
  "cancelled", "deadline", "expired", "customer_core_unavailable",
]);
const traceCustomerDecisionKindSchema = decisionKind;
const traceCustomerSkipReasonSchema = z.enum(["no_reply_needed", "duplicate", "unsupported"]);
export const traceManagedContextSchema = z.strictObject({
  surface: customerAgentSurfaceSchema.exclude(["voice"]), phase: z.enum(["planning", "delivery", "shadow", "channel"]),
  revisionId: z.string().regex(/^[a-f0-9]{64}$/).optional(), operationKey: key,
});
export const traceCustomerCoreSchema = z.strictObject({
  status: z.enum(["ready", "held", "planned", "unchanged"]), decisionKind: decisionKind.optional(),
  rounds: count.max(8), toolCalls: count.max(17), receiptOutcomes: z.array(receiptOutcome).max(8),
  heldReason: traceCustomerCoreReasonSchema.optional(),
  protocolReason: traceCustomerProtocolReasonSchema.optional(),
  /** Exact finite Core stop plus only schema-validated surface-denied decision fields. */
  stopCode: traceCustomerCoreStopCodeSchema.optional(),
  rejectedDecisionKind: traceCustomerDecisionKindSchema.optional(),
  skipReason: traceCustomerSkipReasonSchema.optional(),
  decisionSource: z.enum(["model", "verified_public_fallback", "receipt_confirmation"]).optional(),
  /** Safe diagnostic code of a held/fallback turn (snake_case reason or error class name); never text or data. */
  causeCode: z.string().regex(/^[A-Za-z][A-Za-z0-9_]{1,47}$/).optional(),
  /** Grounded free-phrase channel: status and verdict code only. The text itself is never written to the trace. */
  sayStatus: customerAgentSayStatusSchema.optional(), sayDropReason: customerAgentSayDropReasonSchema.optional(),
  /** The model's whole reply (one-brain step 1): status and verdict code only, never the text. */
  answerStatus: customerAgentSayStatusSchema.optional(), answerDropReason: customerAgentAnswerDropReasonSchema.optional(),
  /** The mode the turn ran in: live may be on for some channels only (CUSTOMER_AGENT_ANSWER_LIVE_CHANNELS). */
  answerMode: z.enum(["off", "shadow", "live"]).optional(),
}).superRefine((value, ctx) => {
  if (value.skipReason !== undefined && value.rejectedDecisionKind !== "skip") {
    ctx.addIssue({ code: "custom", path: ["skipReason"], message: "skipReason requires rejectedDecisionKind=skip" });
  }
  if ((value.rejectedDecisionKind !== undefined || value.skipReason !== undefined) && value.stopCode !== "surface_decision_denied") {
    ctx.addIssue({ code: "custom", path: ["rejectedDecisionKind"], message: "rejected decisions require a surface decision stop" });
  }
});
export const traceManagedDeliverySchema = z.strictObject({
  status: z.enum(["accepted", "available_widget", "unknown", "suppressed", "not_sent", "waiting", "missing"]),
  projectionPending: z.boolean(),
});
/** One-brain step 2 (16.11.2026): channels whose customer replies still come from the old bot, each with its own shadow switch.
 *  `telegram_direct` = direct messages of the Telegram channel (review #223 N2): its own key, never part of `telegram`. */
export const customerAgentLegacyChannelSchema = z.enum(["meta_dm", "arvan", "website", "youtube", "telegram", "telegram_direct"]);
export type CustomerAgentLegacyChannel = z.infer<typeof customerAgentLegacyChannelSchema>;
/** What the old bot actually did with the turn. Flags only: no text, no lead values. */
const traceLegacyActionSchema = z.enum(["none", "callback", "ask_owner", "showing", "job_application", "guide", "property"]);
/** Shadow comparison of one old-bot turn with the core run on the same words (nothing of the core is sent or written).
 *  The core verdict itself is `customerCore` of the same record. Metadata only, never text. */
export const traceLegacyShadowSchema = z.strictObject({
  channelKey: customerAgentLegacyChannelSchema,
  legacy: z.strictObject({ replied: z.boolean(), bubbles: count.max(8), askedPhone: z.boolean(), action: traceLegacyActionSchema }),
  core: z.strictObject({ replied: z.boolean(), askedPhone: z.boolean(), question: z.string().regex(/^[a-z_]{1,32}$/).optional() }),
  agree: z.strictObject({ replied: z.boolean(), askedPhone: z.boolean() }),
  /** Tools the shadow could serve (public reads only); property-number reads and every write are not offered. */
  toolsOffered: count.max(16), historyTurns: count.max(6),
});
export type TraceLegacyShadow = z.infer<typeof traceLegacyShadowSchema>;
export type TraceManagedContext = z.infer<typeof traceManagedContextSchema>;
export type TraceCustomerCore = z.infer<typeof traceCustomerCoreSchema>;
export type TraceManagedDelivery = z.infer<typeof traceManagedDeliverySchema>;
export const botTurnTracePayloadSchema = z.strictObject({
  schemaVersion: z.literal(1), coverage: z.enum([BOT_TURN_TRACE_COVERAGE, BOT_CUSTOMER_AGENT_TRACE_COVERAGE]), traceId: z.string().uuid(),
  createdAt: time, completedAt: time.nullable(), expiresAt: time, checkpointSeq: count,
  channel: traceChannelSchema, source: traceSourceSchema, outcome: traceOutcomeSchema,
  /** Set with outcome `blocked` / `no_reply` (stays on `partially_sent`: why the rest was not sent). Closed code only. */
  outcomeReason: traceOutcomeReasonSchema.optional(),
  eventKey: key, conversationKey: key, accountKey: key, groupedEventKeys: z.array(key).max(32), groupedTraceIds: z.array(z.string().uuid()).max(32),
  input: z.strictObject({ kind: z.enum(["text", "media", "referral", "echo", "unknown"]), textPresent: z.boolean(), attachmentCount: count.max(1000), mimeKinds: z.array(z.enum(["image", "audio", "video", "document"])).max(4), language: z.enum(["ru", "tg", "unknown"]), echoReason: z.enum(["known_mid", "history_mid", "in_flight", "template", "manual", "unknown"]).nullable() }),
  managed: traceManagedContextSchema.optional(), customerCore: traceCustomerCoreSchema.optional(),
  managedDelivery: traceManagedDeliverySchema.optional(), legacyShadow: traceLegacyShadowSchema.optional(),
  ingress: botIngressShapeSchema.nullable(), resolutions: z.array(traceResolutionFactSchema).max(12),
  modelAttempts: z.array(traceModelAttemptSchema).max(8), filterDeltas: z.array(traceFilterDeltaSchema).max(16),
  outgoing: z.array(traceOutgoingPartSchema).max(12), timings: z.array(traceTimingSchema).max(12),
  guardHits: count, checkpointGaps: count, truncated: z.boolean(),
  omittedCounts: z.strictObject({ resolutions: count, modelAttempts: count, filterDeltas: count, outgoing: count, timings: count, textChars: count, grouped: count }),
  redactedKinds: z.array(z.enum(["free_text_omitted", "phone", "email", "handle", "url", "credential", "known_contact", "truncated"])).max(8),
});
export type BotTurnTracePayload = z.infer<typeof botTurnTracePayloadSchema>;
export type BotIngressShape = z.infer<typeof botIngressShapeSchema>;
export type TraceModelAttempt = z.infer<typeof traceModelAttemptSchema>;
export type TraceOutgoingPart = z.infer<typeof traceOutgoingPartSchema>;
export type TraceOutcome = z.infer<typeof traceOutcomeSchema>;
export type TraceOutcomeReason = z.infer<typeof traceOutcomeReasonSchema>;
export type TraceStage = z.infer<typeof traceStageSchema>;
