import { parseShortCode } from "@royal-home/shared";
import { z } from "zod";
import { prisma } from "../../../db.js";
import type { Prisma } from "../../../generated/prisma/client.js";
import { maskAssistantContacts } from "../../../lib/assistantContacts.js";
import { automationSwitchOn } from "../../../lib/automationSwitches.js";
import { cardWhereFromParam } from "../../../lib/cardIdParam.js";
import { describeError } from "../../../lib/describeError.js";
import { dushanbeDateTimeString, dushanbeInputToDate } from "../../../lib/dushanbeTime.js";
import { logSystemError } from "../../../lib/systemError.js";
import { ClipOutOfRangeError, clipRange, cutCallClip } from "../../../lib/telephony/callClip.js";
import { ensureTranscriptSegments } from "../../../lib/telephony/callSegmentsOnDemand.js";
import { loadCallRecording } from "../../../lib/telephony/recordingCopy.js";
import { findFragments, loadTranscriptSegments, type TranscriptSegment } from "../../../lib/telephony/transcriptSegments.js";
import { sendAudioCard } from "../../../telegram/api.js";
import { wrapUntrusted } from "../../untrustedContent.js";
import type { AssistantActor } from "../actor.js";
import {
  CALL_LIST_LIMIT,
  CALL_ROW_SELECT,
  callAccessOf,
  callAudioAllowed,
  callBaseWhere,
  callClientName,
  callToolsAllowed,
  filterReadable,
  findPropertyByRef,
  loadReadableCall,
  callDurationLabel,
  presentCall,
  propertyCode,
  type CallRow,
} from "./callAccess.js";
import type { AssistantReadToolPlugin } from "./types.js";

/**
 * ЗВОНКИ И ЗАПИСИ ДЛЯ ШАБНАМ (владелец 29.11.2026). Живой случай: «пришли запись звонка по объекту 178» —
 * Шабнам ответила «записи хранятся в карточках клиентов, назовите клиента»: искать звонки умела только
 * по карточке клиента и только последние 10 строк истории, а саму запись прислать не могла вовсе.
 *
 * Четыре инструмента:
 *  - find_calls — звонки по объекту (номер, ОБ-000178, id; и звонки его продавца), клиенту, дате, фразе;
 *  - get_call_transcript — полный текст разговора;
 *  - find_call_fragment — где в записи сказана фраза (по времени фраз, transcriptSegments.ts);
 *  - send_call_recording — запись целиком или кусок в личный Telegram (за рубильником shabnamCallRecordsEnabled).
 * Права — callAccess.ts (те же, что у экранов CRM). Каждый вызов пишет журнал AiAssistantAuditLog сам ядром
 * (runAuditedTool в ai/assistant.ts) — с аргументами и пометкой отказа.
 */

const TRANSCRIPT_LIMIT = 12_000;
const AI_TRANSCRIPT_NOTE = "Расшифровка сделана ИИ, в таджикских словах возможны неточности.";
/** Сколько звонков без готового времени фраз разбираем по запросу за один вопрос (каждый — платный запрос). */
const ON_DEMAND_SEGMENT_CALLS = 2;
/** Telegram принимает от бота файлы до 50 МБ. */
const TELEGRAM_AUDIO_MAX_BYTES = 49 * 1024 * 1024;

const dateSchema = z.string().trim().regex(/^\d{4}-\d{2}-\d{2}$/u);
const filterSchema = z.object({
  object: z.string().trim().min(1).max(200).optional(),
  client: z.string().trim().min(1).max(100).optional(),
  from: dateSchema.optional(),
  to: dateSchema.optional(),
  phrase: z.string().trim().min(2).max(80).optional(),
  limit: z.number().int().min(1).max(CALL_LIST_LIMIT).optional(),
});
type CallFilter = z.infer<typeof filterSchema>;

const FILTER_PROPERTIES = {
  object: { type: "string", description: "Объект: номер (178), код ОБ-000178 или id. Найдутся звонки по объекту и звонки его продавцу" },
  client: { type: "string", description: "Клиент: номер карточки (ПК-000123, 123) или id" },
  from: { type: "string", description: "С даты ГГГГ-ММ-ДД (по Душанбе)" },
  to: { type: "string", description: "По дату ГГГГ-ММ-ДД включительно (по Душанбе)" },
  phrase: { type: "string", description: "Слово или фраза из разговора, если ищут по содержанию" },
} as const;

type FilterOutcome = { where: Prisma.InteractionWhereInput; scopeNote: string[] } | { error: string };

async function buildFilter(filter: CallFilter): Promise<FilterOutcome> {
  const parts: Prisma.InteractionWhereInput[] = [];
  const scopeNote: string[] = [];
  if (filter.object) {
    const property = await findPropertyByRef(filter.object);
    if (!property) return { error: "Объект не найден: нужен номер (178), код ОБ-000178 или id" };
    parts.push({
      OR: [{ propertyId: property.id }, ...(property.sellerClientId ? [{ clientId: property.sellerClientId }] : [])],
    });
    scopeNote.push(`${propertyCode(property.shortId)}: звонки по объекту${property.sellerClientId ? " и его продавцу" : ""}`);
  }
  if (filter.client) {
    const short = parseShortCode(filter.client);
    const where = cardWhereFromParam(short === null ? filter.client : String(short));
    const client = where ? await prisma.client.findUnique({ where, select: { id: true } }) : null;
    if (!client) return { error: "Клиент не найден: нужен номер карточки (ПК-000123) или id" };
    parts.push({ clientId: client.id });
  }
  if (filter.from || filter.to) {
    const gte = filter.from ? dushanbeInputToDate(filter.from, "00:00") : undefined;
    const lt = filter.to ? new Date(dushanbeInputToDate(filter.to, "00:00").getTime() + 86_400_000) : undefined;
    if ((gte && Number.isNaN(gte.getTime())) || (lt && Number.isNaN(lt.getTime()))) return { error: "Дата нужна в виде ГГГГ-ММ-ДД" };
    parts.push({ createdAt: { ...(gte ? { gte } : {}), ...(lt ? { lt } : {}) } });
  }
  if (filter.phrase) {
    parts.push({
      OR: [
        { transcript: { contains: filter.phrase, mode: "insensitive" } },
        { transcriptRu: { contains: filter.phrase, mode: "insensitive" } },
      ],
    });
  }
  return { where: parts.length ? { AND: parts } : {}, scopeNote };
}

async function findReadableCalls(actor: AssistantActor, where: Prisma.InteractionWhereInput, limit: number, extra: Prisma.InteractionWhereInput = {}) {
  const rows = await prisma.interaction.findMany({
    where: callBaseWhere(actor, { AND: [where, extra] }),
    orderBy: [{ createdAt: "desc" }, { id: "desc" }],
    // С запасом: часть строк может отсеять правило «свой звонок» у агента.
    take: Math.min(limit * 3, 100),
    select: CALL_ROW_SELECT,
  });
  return (await filterReadable(actor, rows)).slice(0, limit);
}

export const findCallsTool: AssistantReadToolPlugin = {
  name: "find_calls",
  level: "A",
  description:
    "Найти телефонные звонки: по объекту (номер 178, ОБ-000178 — найдутся звонки по объекту И его продавцу, называть клиента не нужно), " +
    "по клиенту, по датам, по фразе из разговора. Отдаёт дату и время по Душанбе, кто звонил, длительность, краткое резюме и callId. " +
    "Зови на «пришли/найди запись звонка по объекту N», «о чём говорили с продавцом», «звонки за вчера». Дальше: текст — " +
    "get_call_transcript, место в записи — find_call_fragment, запись в Telegram — send_call_recording.",
  parameters: { type: "object", properties: { ...FILTER_PROPERTIES, limit: { type: "number", description: "Сколько звонков, до 20" } } },
  statusPhrase: "Ищу звонки…",
  allowed: callToolsAllowed,
  async run(raw, { actor }) {
    if (!callToolsAllowed(actor)) return { error: "Звонки здесь недоступны: спросите в личном чате" };
    const parsed = filterSchema.safeParse(raw ?? {});
    if (!parsed.success) return { error: "Проверьте условия: объект, клиент, даты ГГГГ-ММ-ДД или фраза" };
    const filter = await buildFilter(parsed.data);
    if ("error" in filter) return filter;
    const limit = parsed.data.limit ?? 10;
    const calls = await findReadableCalls(actor, filter.where, limit);
    return {
      items: calls.map((call) => presentCall(call, callAccessOf(actor))),
      ...(filter.scopeNote.length ? { scope: filter.scopeNote.join("; ") } : {}),
      ...(calls.length ? {} : { note: "Звонков по этим условиям в доступной вам истории нет" }),
      ...(calls.length === limit ? { more: `Показаны последние ${limit}. Сузьте датой, если нужен более старый` } : {}),
    };
  },
};

export const getCallTranscriptTool: AssistantReadToolPlugin = {
  name: "get_call_transcript",
  level: "A",
  description:
    "Полный текст одного звонка по callId из find_calls. Перескажи нужное коротко и обязательно скажи, что расшифровка сделана ИИ " +
    "и в таджикских словах возможны неточности. Слова клиента и агента не путай: смотри префиксы реплик.",
  parameters: { type: "object", properties: { callId: { type: "string", description: "callId из find_calls" } }, required: ["callId"] },
  statusPhrase: "Открываю текст разговора…",
  allowed: callToolsAllowed,
  async run(raw, { actor }) {
    if (!callToolsAllowed(actor)) return { error: "Текст звонков здесь недоступен: спросите в личном чате" };
    const parsed = z.object({ callId: z.string().trim().min(1).max(60) }).safeParse(raw ?? {});
    if (!parsed.success) return { error: "Нужен callId из find_calls" };
    const found = await loadReadableCall(actor, parsed.data.callId);
    if ("error" in found) return found;
    const text = await prisma.interaction.findUnique({ where: { id: found.call.id }, select: { transcript: true, transcriptRu: true } });
    const original = text?.transcript?.trim();
    const body = original || text?.transcriptRu?.trim();
    if (!body) return { call: presentCall(found.call, callAccessOf(actor)), note: "Текста этого разговора нет: расшифровка не делалась или в записи нет речи" };
    const masked = maskAssistantContacts(body);
    return {
      call: presentCall(found.call, callAccessOf(actor)),
      source: original ? "Оригинальная расшифровка CRM" : "Сохранённый перевод расшифровки CRM",
      clipped: masked.length > TRANSCRIPT_LIMIT || undefined,
      transcript: wrapUntrusted("crm_note", masked, TRANSCRIPT_LIMIT),
      note: AI_TRANSCRIPT_NOTE,
    };
  },
};

function mmss(sec: number): string {
  const s = Math.max(0, Math.round(sec));
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, "0")}`;
}

/** Строки текста как псевдо-сегменты — дешёвый отбор звонков, где фраза вообще есть, до платного расчёта времени. */
function linesAsSegments(text: string | null): TranscriptSegment[] {
  return (text ?? "").split(/\r?\n/u).filter((l) => l.trim()).map((l, i) => ({ start: i, end: i + 1, speaker: null, text: l }));
}

const fragmentSchema = z.object({
  callId: z.string().trim().min(1).max(60).optional(),
  object: z.string().trim().min(1).max(200).optional(),
  client: z.string().trim().min(1).max(100).optional(),
  from: dateSchema.optional(),
  to: dateSchema.optional(),
  phrases: z.array(z.string().trim().min(1).max(80)).min(1).max(8),
});

export const findCallFragmentTool: AssistantReadToolPlugin = {
  name: "find_call_fragment",
  level: "A",
  description:
    "Найти МЕСТО в записи звонка, где сказана фраза или прозвучала тема: «где продавец назвал площадь», «сколько квадратов», «105», «цена». " +
    "Передай callId (или объект/клиента — тогда ищу по их звонкам) и phrases: 2–6 слов и чисел на языке разговора (русский и таджикский: " +
    "«площадь», «квадрат», «метр», «105», «нарх»). Отдаёт время начала и конца фразы и её текст. Ничего не нашлось — так и скажи, " +
    "не придумывай. Прислать этот кусок — send_call_recording с тем же callId и fromSec/toSec из ответа (запас добавится сам).",
  parameters: {
    type: "object",
    properties: {
      callId: { type: "string", description: "callId из find_calls" },
      object: FILTER_PROPERTIES.object,
      client: FILTER_PROPERTIES.client,
      from: FILTER_PROPERTIES.from,
      to: FILTER_PROPERTIES.to,
      phrases: { type: "array", items: { type: "string" }, description: "Слова, числа или короткие фразы для поиска" },
    },
    required: ["phrases"],
  },
  statusPhrase: "Ищу место в записи…",
  allowed: callToolsAllowed,
  async run(raw, { actor, signal }) {
    if (!callToolsAllowed(actor)) return { error: "Записи звонков здесь недоступны: спросите в личном чате" };
    const parsed = fragmentSchema.safeParse(raw ?? {});
    if (!parsed.success) return { error: "Нужны phrases (что искать) и callId или объект/клиент" };
    const args = parsed.data;

    let calls: CallRow[];
    if (args.callId) {
      const found = await loadReadableCall(actor, args.callId);
      if ("error" in found) return found;
      calls = [found.call];
    } else {
      if (!args.object && !args.client) return { error: "Укажите звонок (callId) или объект/клиента" };
      const filter = await buildFilter({ object: args.object, client: args.client, from: args.from, to: args.to });
      if ("error" in filter) return filter;
      calls = await findReadableCalls(actor, filter.where, 10, { recordingUrl: { not: null } });
    }
    if (!calls.length) return { found: false, note: "Звонков с записью по этим условиям нет" };

    // Отбор: в каких звонках фраза вообще есть (по сохранённому тексту), чтобы не платить за время фраз зря.
    const texts = await prisma.interaction.findMany({ where: { id: { in: calls.map((c) => c.id) } }, select: { id: true, transcript: true, transcriptRu: true } });
    const textById = new Map(texts.map((t) => [t.id, t]));
    const ranked = calls
      .map((call) => {
        const t = textById.get(call.id);
        const score = Math.max(
          0,
          ...findFragments(linesAsSegments(t?.transcript ?? null), args.phrases, 1).map((m) => m.score),
          ...findFragments(linesAsSegments(t?.transcriptRu ?? null), args.phrases, 1).map((m) => m.score),
        );
        return { call, score };
      })
      .filter((r) => r.score > 0 || calls.length === 1)
      .sort((a, b) => b.score - a.score);

    const matches: Array<Record<string, unknown>> = [];
    const skipped: string[] = [];
    let onDemand = 0;
    let limitNote: string | null = null;
    // Платный разбор старых звонков по времени — под тем же рубильником, что и отправка записей (решение владельца,
    // ревью PR #551): выключил записи — Шабнам ищет место только в уже готовом времени фраз и денег не тратит.
    const onDemandAllowed = await automationSwitchOn("shabnamCallRecordsEnabled");
    for (const { call } of ranked) {
      let segments = await loadTranscriptSegments(call.id);
      if (!segments?.length) {
        if (!call.recordingUrl) continue;
        if (!onDemandAllowed || limitNote || onDemand >= ON_DEMAND_SEGMENT_CALLS) {
          skipped.push(call.id);
          continue;
        }
        if (signal?.aborted) return { error: "Не успела найти место в записи, спросите ещё раз", code: "ABORTED" };
        onDemand += 1;
        const outcome = await ensureTranscriptSegments(call.id, { agentId: actor.id, signal });
        if (!outcome.ok) {
          if (outcome.limit) limitNote = outcome.reason;
          skipped.push(call.id);
          continue;
        }
        segments = outcome.segments;
      }
      // Время фразы — в пределах записи, если её длина известна: модель могла поставить отметку за концом файла.
      const total = call.recordingDurationSec && call.recordingDurationSec > 0 ? call.recordingDurationSec : null;
      for (const hit of findFragments(segments, args.phrases, 3)) {
        if (total !== null && hit.start >= total) continue;
        if (total !== null) hit.end = Math.min(hit.end, total);
        matches.push({
          callId: call.id,
          callAt: dushanbeDateTimeString(call.createdAt),
          agent: call.agent?.fullName ?? null,
          fromSec: hit.start,
          toSec: hit.end,
          time: `${mmss(hit.start)}–${mmss(hit.end)}`,
          speaker: hit.speaker,
          text: wrapUntrusted("crm_note", maskAssistantContacts(hit.text), 400),
        });
      }
      if (matches.length >= 5) break;
    }
    if (!matches.length) {
      return {
        found: false,
        note: "В расшифровке не нашла этих слов. Можно поискать другими словами или открыть весь текст (get_call_transcript).",
        ...(skipped.length ? { notChecked: skipped.length } : {}),
        ...(limitNote ? { limit: limitNote } : {}),
        ...(skipped.length && !onDemandAllowed ? { switchOff: "Разбор старых звонков по времени выключен вместе с отправкой записей (Настройки)" } : {}),
      };
    }
    return {
      found: true,
      items: matches.slice(0, 5),
      note: `${AI_TRANSCRIPT_NOTE} Время фраз ставит ИИ, возможна ошибка в пару секунд: кусок присылается с запасом.`,
      ...(skipped.length && onDemandAllowed && !limitNote ? { notChecked: `${skipped.length} звонков ещё не разобраны по времени: спросите ещё раз, проверю их` } : {}),
      ...(limitNote ? { limit: limitNote } : {}),
    };
  },
};

const sendSchema = z.object({
  callId: z.string().trim().min(1).max(60),
  fromSec: z.number().min(0).max(36_000).optional(),
  toSec: z.number().min(0).max(36_000).optional(),
});

export const sendCallRecordingTool: AssistantReadToolPlugin = {
  name: "send_call_recording",
  level: "A",
  description:
    "Прислать запись звонка в личный Telegram сотрудника: целиком или кусок. callId — из find_calls; для куска передай fromSec и toSec " +
    "из find_call_fragment как есть (10 секунд до и 5 после добавлю сама). Получил ok — скажи коротко, что запись отправлена. " +
    "Получил error — перескажи честно. Не обещай запись без вызова.",
  parameters: {
    type: "object",
    properties: {
      callId: { type: "string", description: "callId из find_calls" },
      fromSec: { type: "number", description: "Начало куска в секундах (из find_call_fragment). Не указано — вся запись" },
      toSec: { type: "number", description: "Конец куска в секундах" },
    },
    required: ["callId"],
  },
  statusPhrase: "Готовлю запись…",
  // Шлёт файл только самому человеку — действие, не чтение (не в ходах «только прочитать»).
  sideEffect: "own",
  allowed: callAudioAllowed,
  async run(raw, { actor, signal }) {
    if (!callAudioAllowed(actor)) {
      return { error: "Саму запись присылаю только тем, кому в CRM можно слушать записи, и только в личном чате. Текст разговора могу показать." };
    }
    if (!(await automationSwitchOn("shabnamCallRecordsEnabled"))) {
      return { error: "Отправка записей звонков выключена в Настройках (Шабнам присылает записи звонков). Текст разговора могу показать." };
    }
    const parsed = sendSchema.safeParse(raw ?? {});
    if (!parsed.success) return { error: "Нужен callId, а для куска — fromSec и toSec в секундах" };
    const { callId, fromSec, toSec } = parsed.data;
    if ((fromSec === undefined) !== (toSec === undefined)) return { error: "Для куска нужны оба числа: fromSec и toSec" };

    const found = await loadReadableCall(actor, callId, { audio: true });
    if ("error" in found) return found;
    const call = found.call;
    if (!call.recordingUrl) return { error: "У этого звонка нет записи" };

    const me = await prisma.agent.findUnique({ where: { id: actor.id }, select: { telegramChatId: true } });
    const chatId = me?.telegramChatId ? String(me.telegramChatId) : null;
    if (!chatId) return { error: "Telegram не привязан: CRM → Профиль → «Личный чат с ботом CRM в Telegram» → «Привязать»" };

    let audio;
    try {
      audio = await loadCallRecording(call);
    } catch (err) {
      return { error: `Запись сейчас недоступна: ${describeError(err)}` };
    }

    const range = fromSec !== undefined && toSec !== undefined ? clipRange(fromSec, toSec, call.recordingDurationSec) : null;
    if (fromSec !== undefined && !range) {
      const total = callDurationLabel(call.recordingDurationSec);
      return {
        error: total && fromSec >= (call.recordingDurationSec ?? 0)
          ? `Запись длится ${total}, а кусок начинается с ${mmss(fromSec)}: такого места в записи нет. Могу прислать запись целиком`
          : "Такого куска в записи нет: проверьте секунды (кусок до 10 минут)",
      };
    }
    let file: Buffer;
    try {
      file = range || audio.ext !== "mp3" ? await cutCallClip(audio.buffer, audio.ext, range) : audio.buffer;
    } catch (err) {
      if (err instanceof ClipOutOfRangeError) {
        return { error: "В записи нет такого места: она короче, чем указанные секунды. Могу прислать запись целиком" };
      }
      void logSystemError("telephony", `Кусок записи звонка не вырезан: ${describeError(err)}`, { dedupKey: "Кусок записи звонка не вырезан: …" });
      return { error: "Не получилось вырезать кусок записи. Могу прислать запись целиком" };
    }
    if (file.length > TELEGRAM_AUDIO_MAX_BYTES) return { error: "Запись больше 50 МБ, Telegram её не примет. Попросите кусок" };
    if (signal?.aborted) return { error: "Не успела отправить запись, спросите ещё раз", code: "ABORTED" };

    const at = dushanbeDateTimeString(call.createdAt);
    const piece = range ? ` (кусок ${mmss(range.startSec)}–${mmss(range.startSec + range.durationSec)})` : "";
    const who = [call.agent?.fullName, callClientName(call, callAccessOf(actor))].filter(Boolean).join(" и ");
    try {
      await sendAudioCard(chatId, file, {
        filename: `call-${call.id.slice(0, 8)}${range ? `-${Math.round(range.startSec)}s` : ""}.mp3`,
        title: `Звонок ${at}${piece}`,
        performer: who || "Royal Home",
        caption: `Звонок ${at}${who ? `, ${who}` : ""}${call.recordingDurationSec ? `, ${callDurationLabel(call.recordingDurationSec)}` : ""}${piece}`,
      });
    } catch (err) {
      void logSystemError("telegram", `Запись звонка не отправлена в Telegram: ${describeError(err)}`, { dedupKey: "Запись звонка не отправлена в Telegram: …" });
      return { error: "Telegram не принял запись. Попробуйте ещё раз позже" };
    }
    return { ok: true, done: true, sent: "Запись отправлена в личный Telegram", call: presentCall(call, callAccessOf(actor)), ...(range ? { piece: piece.trim() } : {}) };
  },
};

export const callRecordTools: AssistantReadToolPlugin[] = [findCallsTool, getCallTranscriptTool, findCallFragmentTool, sendCallRecordingTool];
