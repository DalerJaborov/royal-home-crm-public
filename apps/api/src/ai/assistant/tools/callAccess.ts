import { formatClientCode, formatShortCode } from "@royal-home/shared";
import { prisma } from "../../../db.js";
import type { Prisma } from "../../../generated/prisma/client.js";
import { maskAssistantContacts } from "../../../lib/assistantContacts.js";
import { canHearCall, canReadCall, transcriptAccess, type TranscriptAccess } from "../../../lib/callTranscripts.js";
import { clientNamePhoneSafe } from "../../../lib/clientPhone.js";
import { dushanbeDateTimeString } from "../../../lib/dushanbeTime.js";
import { visibleInteractionWhere } from "../../../lib/investigationPrivacy.js";
import { parseExactPropertyRef } from "../../../lib/propertyRefLookup.js";
import { incomingInteractionIds } from "../../../lib/telephony/incomingInteractions.js";
import { assistantInvestigationRole, type AssistantActor } from "../actor.js";

/**
 * ДОСТУП ШАБНАМ К ЗВОНКАМ — ОДНО МЕСТО ДЛЯ НОВЫХ ИНСТРУМЕНТОВ (29.11.2026: find_calls, get_call_transcript,
 * find_call_fragment, send_call_recording, explain_property).
 *
 * Правило не своё, а то же, что у экранов CRM (lib/callTranscripts.ts):
 *  - текст и поиск звонков — calls.transcripts (все звонки: директор, РОП, служба безопасности, маркетинг)
 *    или calls.ownTranscripts (только СВОИ звонки и входящие, принятые очередью для своего клиента: агент);
 *  - сама запись (звук) — ещё и calls.hearRecording (агенту закрыта и своя, решение 04.09.2026);
 *  - записи «только для проверки» — по праву clients.securityReview (visibleInteractionWhere).
 * Только личный чат (CRM или личка Telegram): в общей группе записи разговоров не показываются никому.
 * Непривязанный к CRM человек в Telegram до инструментов не доходит вовсе: у него нет актора.
 */

export function callToolsSurface(actor: AssistantActor): boolean {
  return actor.surface === "crm-private" || actor.surface === "telegram-private";
}

export function callAccessOf(actor: AssistantActor): TranscriptAccess {
  return transcriptAccess({ id: actor.id, role: actor.role, can: (p) => actor.permissions?.has(p) ?? false });
}

export function callToolsAllowed(actor: AssistantActor): boolean {
  const access = callAccessOf(actor);
  return callToolsSurface(actor) && (access.all || access.own);
}

export function callAudioAllowed(actor: AssistantActor): boolean {
  return callToolsAllowed(actor) && callAccessOf(actor).hearRecording;
}

/** Предел выборки звонков на один вопрос. */
export const CALL_LIST_LIMIT = 20;

export const CALL_ROW_SELECT = {
  id: true,
  createdAt: true,
  agentId: true,
  clientId: true,
  propertyId: true,
  recordingUrl: true,
  recordingDurationSec: true,
  outcome: true,
  agent: { select: { fullName: true } },
  client: { select: { shortId: true, kind: true, fullName: true, assignedAgentId: true } },
  callAnalysis: { select: { summary: true } },
} satisfies Prisma.InteractionSelect;

export type CallRow = Prisma.InteractionGetPayload<{ select: typeof CALL_ROW_SELECT }>;

/** Базовый фильтр звонков, видимых актору без учёта «свой/чужой» (его докручивает filterReadable). */
export function callBaseWhere(actor: AssistantActor, extra: Prisma.InteractionWhereInput): Prisma.InteractionWhereInput {
  const access = callAccessOf(actor);
  const scope: Prisma.InteractionWhereInput = access.all
    ? {}
    : { OR: [{ agentId: actor.id }, { client: { assignedAgentId: actor.id } }] };
  return {
    type: "CALL",
    client: { deletedAt: null },
    ...visibleInteractionWhere(assistantInvestigationRole(actor)),
    AND: [scope, extra],
  };
}

/** Оставить только звонки, которые актору можно читать (то же правило, что у экрана). */
export async function filterReadable<T extends { id: string; agentId: string | null; client: { assignedAgentId: string | null } | null }>(
  actor: AssistantActor,
  rows: T[],
): Promise<T[]> {
  const access = callAccessOf(actor);
  if (access.all) return rows;
  const foreign = rows.filter((r) => r.agentId !== actor.id && r.client?.assignedAgentId === actor.id).map((r) => r.id);
  const routed = await incomingInteractionIds(foreign);
  return rows.filter((r) => canReadCall(access, r.agentId, routed.has(r.id)));
}

/** Один звонок по id с проверкой права на текст (и на звук, если `audio`). */
export async function loadReadableCall(
  actor: AssistantActor,
  callId: string,
  opts: { audio?: boolean } = {},
): Promise<{ call: CallRow } | { error: string }> {
  if (!/^[0-9a-f-]{36}$/i.test(callId.trim())) return { error: "Нужен id звонка из find_calls" };
  const call = await prisma.interaction.findFirst({
    where: callBaseWhere(actor, { id: callId.trim().toLowerCase() }),
    select: CALL_ROW_SELECT,
  });
  if (!call) return { error: "Звонок не найден или вам не открыт" };
  const [readable] = await filterReadable(actor, [call]);
  if (!readable) return { error: "Это чужой звонок: его текст открыт только руководству" };
  if (opts.audio) {
    const access = callAccessOf(actor);
    const routed = call.agentId !== actor.id && call.client?.assignedAgentId === actor.id
      ? (await incomingInteractionIds([call.id])).has(call.id)
      : false;
    if (!canHearCall(access, call.agentId, routed)) {
      return { error: "Саму запись присылаю только тем, кому в CRM можно слушать записи: директору, РОП, службе безопасности и маркетингу. Текст разговора могу показать." };
    }
  }
  return { call };
}

export function callDurationLabel(sec: number | null | undefined): string | null {
  if (!sec || sec <= 0) return null;
  const m = Math.floor(sec / 60);
  const s = Math.round(sec % 60);
  return `${m}:${String(s).padStart(2, "0")}`;
}

/**
 * НОМЕРА В ОТВЕТЕ ШАБНАМ (ревью PR #551, 29.11.2026). Имя клиента — по праву clients.viewPhone, как в экранах CRM
 * (clientNamePhoneSafe: карточка незнакомого звонившего заводится с номером в имени). Свободный текст звонка
 * (резюме разбора, расшифровка, фраза из записи) уходит в модель и дальше в Telegram — маскируется всегда, тем же
 * maskAssistantContacts, что и расшифровка в get_call_transcript: номер в пересказе разговора Шабнам не нужен никому.
 */
export function callTextSafe(text: string | null | undefined): string | null {
  return text ? maskAssistantContacts(text) : null;
}

export function callClientName(call: Pick<CallRow, "client">, access: TranscriptAccess): string | null {
  return call.client?.fullName ? clientNamePhoneSafe(call.client.fullName, access.phone) : null;
}

export function presentCall(call: CallRow, access: TranscriptAccess) {
  return {
    callId: call.id,
    at: dushanbeDateTimeString(call.createdAt),
    agent: call.agent?.fullName ?? null,
    client: call.client ? { code: formatClientCode(call.client.shortId, call.client.kind), name: callClientName(call, access) } : null,
    duration: callDurationLabel(call.recordingDurationSec),
    hasRecording: Boolean(call.recordingUrl),
    noAnswer: call.outcome === "NO_ANSWER" || undefined,
    summary: callTextSafe(call.callAnalysis?.summary),
  };
}

/** Объект по ссылке: 178, «ОБ-000178», uuid или ссылка на карточку. */
export async function findPropertyByRef(ref: string) {
  const exact = parseExactPropertyRef(ref);
  if (!exact) return null;
  return prisma.property.findFirst({
    where: exact,
    select: {
      id: true, shortId: true, title: true, address: true, landmark: true, areaSqm: true, price: true, currency: true,
      sellerClientId: true, assignedAgentId: true, intakeAgentId: true, createdById: true, createdAt: true,
      reelsCaption: true, instagramUrl: true, publishedChannels: true, status: true, deletedAt: true,
    },
  });
}

export function propertyCode(shortId: number): string {
  return formatShortCode("ОБ", shortId);
}
