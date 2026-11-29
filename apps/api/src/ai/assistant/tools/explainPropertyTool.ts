import { z } from "zod";
import { prisma } from "../../../db.js";
import { maskAssistantContacts } from "../../../lib/assistantContacts.js";
import { automationSwitchOn } from "../../../lib/automationSwitches.js";
import { dushanbeDateTimeString } from "../../../lib/dushanbeTime.js";
import { wrapUntrusted } from "../../untrustedContent.js";
import type { AssistantActor } from "../actor.js";
import { CALL_ROW_SELECT, callAccessOf, callBaseWhere, callToolsAllowed, filterReadable, findPropertyByRef, presentCall, propertyCode } from "./callAccess.js";
import type { AssistantReadToolPlugin } from "./types.js";

/**
 * «РАЗОБРАТЬ ОБЪЕКТ» (владелец 29.11.2026): «когда спорный момент или надо понять, почему с объектом так, она
 * сама собирает историю». Живой случай — объект №178: в карточке 105 м² и 820 000, в посте 78 м² и $65 000.
 *
 * Только данные CRM, ничего от модели: журнал правок карточки (AuditLog PROPERTY_FIELDS_CHANGED — что было,
 * что стало, кто, когда; правка через заявку несёт номер заявки — это и есть записанное основание),
 * история цены (PriceChange), публикации (фото-посты, истории, ролик), пометки системы «подпись поправить
 * руками», звонки по объекту и его продавцу с краткими итогами (CallAnalysis), заметки ИИ и системы в
 * карточке продавца, записи автоподбора (отдельной строкой: клиентам автоподбор ничего не шлёт).
 *
 * Расхождения считает код, не модель: карточка ≠ подпись ролика (числа площади и цены), правка ключевого поля
 * человеком без записанного основания, слова продавца в звонке ≠ карточка (ОЦЕНКА: текст — расшифровка ИИ).
 * Причину не угадываем: нет её в истории — так и говорим и называем, у кого спросить.
 */

const KEY_FIELDS = new Set(["areaSqm", "price", "currency", "address", "landmark", "rooms", "floor", "title"]);
const TIMELINE_LIMIT = 60;
const CALLS_LIMIT = 20;

type Mark = "ФАКТ" | "ОЦЕНКА" | "НЕТ ДАННЫХ";
interface TimelineRow {
  at: string;
  ts: number;
  who: string;
  /** человек / система */
  by: "человек" | "система";
  what: string;
  source: string;
}

interface FieldChange {
  field?: string;
  label?: string;
  was?: unknown;
  becomes?: unknown;
}

const numbers = (text: string, unitRe: RegExp): number[] => {
  const out: number[] = [];
  for (const m of text.matchAll(unitRe)) {
    const n = Number(String(m[1]).replace(/[\s ]/gu, "").replace(",", "."));
    if (Number.isFinite(n) && n > 0) out.push(n);
  }
  return out;
};
const AREA_RE = /(\d{1,4}(?:[.,]\d)?)\s*(?:м²|м2|кв\.?\s*м|кв\b|квадрат|метр)/giu;
const PRICE_RE = /(?:\$\s*(\d[\d\s ]{2,12}\d))|(?:(\d[\d\s ]{2,12}\d)\s*(?:\$|долл|сомон|смн|tjs|usd))/giu;

function priceNumbers(text: string): number[] {
  const out: number[] = [];
  for (const m of text.matchAll(PRICE_RE)) {
    const n = Number(String(m[1] ?? m[2]).replace(/[\s ]/gu, ""));
    if (Number.isFinite(n) && n >= 1000) out.push(n);
  }
  return out;
}

/**
 * Числа площади в разговоре, где единицу не повторяют: «Чанд квадрат?» — «Дар ҳуҷҷат 78… мегӯянд 105».
 * Берём числа из реплики с вопросом о площади и из следующей за ней.
 */
const AREA_WORD_RE = /(квадрат|метр|м2|м²|площад|кв\b|метраж)/iu;
function areaNumbersNearQuestion(transcript: string | null | undefined): number[] {
  const lines = (transcript ?? "").split(/\r?\n/u);
  const out: number[] = [];
  lines.forEach((line, i) => {
    if (!AREA_WORD_RE.test(line)) return;
    for (const raw of [line, lines[i + 1] ?? ""]) {
      // «800 000» — одно число, а не 800 и 000: сначала склеиваем разряды.
      const text = raw.replace(/(\d)[\s ](?=\d{3}(?!\d))/gu, "$1");
      for (const m of text.matchAll(/(?<!\d)(\d{2,4})(?!\d)/gu)) out.push(Number(m[1]));
    }
  });
  return out;
}

function plainValue(v: unknown): string {
  if (v === null || v === undefined || v === "") return "пусто";
  return maskAssistantContacts(String(v)).slice(0, 120);
}

export const explainPropertyTool: AssistantReadToolPlugin = {
  name: "explain_property",
  level: "A",
  description:
    "Разобрать историю ОДНОГО объекта по данным CRM: «почему у объекта 178 площадь 105, а в посте 78?», «что с объектом не так?», " +
    "«кто менял цену». Отдаёт хронологию (правки карточки было→стало, кто и когда, цена, публикации, пометки системы, звонки с продавцом " +
    "и их итоги, автоподбор) и найденные расхождения с метками ФАКТ/ОЦЕНКА/НЕТ ДАННЫХ. Ответ: коротко, каждый факт с датой и источником, " +
    "отличай «правил человек» от «сделала система». Причину НЕ угадывай и виноватого не назначай: нет причины в истории — скажи это и " +
    "назови, у кого спросить (askWho) и какой вопрос задать. В конце — не больше 3 пунктов «что ещё проверить» и предложи прислать кусок " +
    "записи, где продавец называет площадь или цену (find_call_fragment, потом send_call_recording).",
  parameters: {
    type: "object",
    properties: { object: { type: "string", description: "Объект: номер (178), код ОБ-000178 или id" } },
    required: ["object"],
  },
  statusPhrase: "Собираю историю объекта…",
  allowed: callToolsAllowed,
  async run(raw, { actor }) {
    if (!callToolsAllowed(actor)) return { error: "Разбор объекта здесь недоступен: спросите в личном чате" };
    if (!(await automationSwitchOn("shabnamExplainPropertyEnabled"))) {
      return { error: "Разбор истории объекта выключен в Настройках (Шабнам разбирает историю объекта)" };
    }
    const parsed = z.object({ object: z.string().trim().min(1).max(200) }).safeParse(raw ?? {});
    if (!parsed.success) return { error: "Укажите объект: номер, ОБ-000178 или id" };
    const property = await findPropertyByRef(parsed.data.object);
    if (!property) return { error: "Объект не найден: нужен номер (178), код ОБ-000178 или id" };
    if (!callAccessOf(actor).all && ![property.assignedAgentId, property.intakeAgentId, property.createdById].includes(actor.id)) {
      return { error: "Это не ваш объект: разбор чужого объекта открыт руководству" };
    }
    return explainProperty(actor, property);
  },
};

type FoundProperty = NonNullable<Awaited<ReturnType<typeof findPropertyByRef>>>;

export async function explainProperty(actor: AssistantActor, property: FoundProperty) {
  const code = propertyCode(property.shortId);
  const agentIds = [property.createdById, property.intakeAgentId, property.assignedAgentId].filter((x): x is string => !!x);

  const [audit, prices, photoPosts, stories, matchEvents, sellerNotes, callRows] = await Promise.all([
    prisma.auditLog.findMany({
      where: { entityType: "Property", entityId: property.id },
      orderBy: { createdAt: "asc" },
      take: 200,
      select: { action: true, agentId: true, agentName: true, meta: true, createdAt: true },
    }),
    prisma.priceChange.findMany({
      where: { propertyId: property.id },
      orderBy: { createdAt: "asc" },
      take: 50,
      select: { oldPrice: true, oldCurrency: true, newPrice: true, newCurrency: true, createdAt: true, changedBy: { select: { fullName: true } } },
    }),
    prisma.propertyPhotoPost.findMany({
      where: { propertyId: property.id, publishedAt: { not: null } },
      orderBy: { publishedAt: "asc" },
      take: 20,
      select: { channel: true, publishedAt: true },
    }),
    prisma.propertyStoryPost.findMany({
      where: { propertyId: property.id },
      orderBy: { publishedAt: "asc" },
      take: 20,
      select: { channel: true, publishedAt: true },
    }),
    prisma.propertyInterestEvent.findMany({
      where: { propertyId: property.id, kind: "MATCH_SENT" },
      orderBy: { createdAt: "asc" },
      select: { createdAt: true },
    }),
    property.sellerClientId
      ? prisma.interaction.findMany({
          where: { clientId: property.sellerClientId, type: { not: "CALL" }, actorKind: { in: ["AI", "SYSTEM"] }, NOT: { notes: "" } },
          orderBy: { createdAt: "desc" },
          take: 10,
          select: { createdAt: true, actorKind: true, notes: true },
        })
      : Promise.resolve([]),
    prisma.interaction.findMany({
      where: callBaseWhere(actor, {
        OR: [{ propertyId: property.id }, ...(property.sellerClientId ? [{ clientId: property.sellerClientId }] : [])],
      }),
      orderBy: [{ createdAt: "asc" }, { id: "asc" }],
      take: CALLS_LIMIT * 2,
      select: { ...CALL_ROW_SELECT, transcript: true, transcriptRu: true },
    }),
  ]);
  const agents = agentIds.length
    ? await prisma.agent.findMany({ where: { id: { in: agentIds } }, select: { id: true, fullName: true } })
    : [];
  const nameOf = (id: string | null | undefined) => agents.find((a) => a.id === id)?.fullName ?? null;
  const calls = (await filterReadable(actor, callRows)).slice(-CALLS_LIMIT);

  const timeline: TimelineRow[] = [];
  const push = (at: Date, who: string, by: TimelineRow["by"], what: string, source: string) =>
    timeline.push({ at: dushanbeDateTimeString(at), ts: at.getTime(), who, by, what, source });

  push(property.createdAt, nameOf(property.createdById) ?? "нет данных", property.createdById ? "человек" : "система",
    "Карточка объекта создана", "карточка объекта (дата создания)");

  const unexplained: Array<{ at: string; who: string; whoId: string | null; changes: string }> = [];
  let manualCaptionNotes = 0;
  for (const row of audit) {
    const meta = (row.meta ?? {}) as { changes?: FieldChange[]; viaChangeRequest?: string };
    const by: TimelineRow["by"] = row.agentId ? "человек" : "система";
    if (row.action === "PROPERTY_FIELDS_CHANGED" && Array.isArray(meta.changes)) {
      const changes = meta.changes.map((c) => `${c.label ?? c.field}: ${plainValue(c.was)} → ${plainValue(c.becomes)}`).join("; ");
      const captionNote = meta.changes.some((c) => c.field === "reelsCaption" && /руками/u.test(String(c.becomes ?? "")));
      if (captionNote) manualCaptionNotes += 1;
      const basis = meta.viaChangeRequest ? `основание: заявка на изменение ${meta.viaChangeRequest.slice(0, 8)}` : by === "человек" ? "основание в истории не записано" : null;
      push(row.createdAt, row.agentName, by, `Правка карточки: ${changes}${basis ? ` (${basis})` : ""}`, "журнал правок карточки");
      if (by === "человек" && !meta.viaChangeRequest && meta.changes.some((c) => c.field && KEY_FIELDS.has(c.field))) {
        unexplained.push({ at: dushanbeDateTimeString(row.createdAt), who: row.agentName, whoId: row.agentId, changes });
      }
    } else {
      push(row.createdAt, row.agentName, by, `Событие: ${row.action}`, "журнал действий");
    }
  }
  for (const p of prices) {
    push(p.createdAt, p.changedBy.fullName, "человек", `Цена: ${p.oldPrice} ${p.oldCurrency} → ${p.newPrice} ${p.newCurrency}`, "история цены");
  }
  for (const post of photoPosts) push(post.publishedAt!, "система", "система", `Опубликован фото-пост (${post.channel})`, "публикации");
  for (const story of stories) push(story.publishedAt, "система", "система", `Опубликована история (${story.channel})`, "публикации");
  for (const call of calls) {
    const p = presentCall(call);
    push(call.createdAt, p.agent ?? "нет данных", "человек",
      `Звонок${call.clientId === property.sellerClientId ? " продавцу" : ""}${p.duration ? ` (${p.duration})` : ""}: ${p.summary ?? "итога разговора нет"}`,
      `звонок, callId ${call.id}`);
  }
  for (const note of sellerNotes) {
    push(note.createdAt, note.actorKind === "AI" ? "ИИ" : "система", "система",
      `Заметка в карточке продавца: ${maskAssistantContacts(note.notes ?? "").slice(0, 200)}`, "история карточки продавца");
  }
  timeline.sort((a, b) => a.ts - b.ts);

  // ---------- Расхождения ----------
  const discrepancies: Array<{ mark: Mark; text: string; source: string }> = [];
  const area = Number(property.areaSqm);
  const price = Number(property.price);
  const caption = property.reelsCaption ?? "";
  if (caption) {
    const capAreas = numbers(caption, AREA_RE);
    if (capAreas.length && !capAreas.some((a) => Math.abs(a - area) < 0.5)) {
      discrepancies.push({ mark: "ФАКТ", text: `В карточке ${area} м², в подписи ролика ${capAreas.join(", ")} м²`, source: "карточка и подпись ролика" });
    }
    const capPrices = priceNumbers(caption);
    if (capPrices.length && !capPrices.some((p) => Math.abs(p - price) < 1)) {
      discrepancies.push({ mark: "ФАКТ", text: `В карточке цена ${price} ${property.currency}, в подписи ролика ${capPrices.join(", ")}`, source: "карточка и подпись ролика" });
    }
  }
  if (manualCaptionNotes > 0) {
    discrepancies.push({ mark: "ФАКТ", text: `Система ${manualCaptionNotes} раз отметила: цену в подписи к ролику нужно поправить руками`, source: "журнал правок карточки" });
  }
  for (const u of unexplained) {
    discrepancies.push({ mark: "НЕТ ДАННЫХ", text: `${u.at} ${u.who} изменил(а) карточку (${u.changes}); основание этой правки в истории не записано`, source: "журнал правок карточки" });
  }
  for (const call of calls) {
    if (call.clientId !== property.sellerClientId) continue;
    const said = [
      ...numbers(`${call.transcript ?? ""}\n${call.transcriptRu ?? ""}\n${call.callAnalysis?.summary ?? ""}`, AREA_RE),
      ...areaNumbersNearQuestion(call.transcript),
      ...areaNumbersNearQuestion(call.transcriptRu),
    ].filter((n) => n >= 10 && n <= 2000);
    const unique = [...new Set(said)];
    if (unique.length && !unique.every((n) => Math.abs(n - area) < 0.5)) {
      discrepancies.push({
        mark: "ОЦЕНКА",
        text: `В звонке продавцу ${dushanbeDateTimeString(call.createdAt)} звучат площади ${unique.join(", ")} м², в карточке ${area} м² (текст — расшифровка ИИ, проверьте по записи)`,
        source: `звонок, callId ${call.id}`,
      });
    }
  }

  const askWho = unexplained.length ? [...new Set(unexplained.map((u) => u.who))] : [];
  const checkNext: string[] = [];
  if (askWho.length) checkNext.push(`Спросить у ${askWho.join(", ")}: на каком основании изменены площадь/цена/адрес (документ, слова продавца, замер?)`);
  if (calls.some((c) => c.clientId === property.sellerClientId && c.recordingUrl)) {
    checkNext.push("Послушать в записи звонка продавцу, где он называет площадь и цену");
  }
  if (discrepancies.some((d) => d.source === "карточка и подпись ролика") || manualCaptionNotes) {
    checkNext.push("Сверить опубликованный пост и подпись ролика с карточкой и решить, что верно");
  }

  return {
    property: {
      code,
      title: property.title,
      now: { areaSqm: area, price, currency: property.currency, address: property.address ? maskAssistantContacts(property.address) : null },
      createdBy: nameOf(property.createdById),
      agent: nameOf(property.assignedAgentId),
      published: { channels: property.publishedChannels, instagram: property.instagramUrl ?? null },
      reelsCaption: caption ? wrapUntrusted("crm_note", maskAssistantContacts(caption), 600) : null,
    },
    timeline: timeline.slice(-TIMELINE_LIMIT).map(({ ts: _ts, ...row }) => row),
    discrepancies,
    autopick: matchEvents.length
      ? {
          count: matchEvents.length,
          first: dushanbeDateTimeString(matchEvents[0].createdAt),
          last: dushanbeDateTimeString(matchEvents[matchEvents.length - 1].createdAt),
          note: "Автоподбор предлагает объект агентам покупателей; клиентам он ничего не отправляет",
        }
      : null,
    ...(askWho.length ? { askWho, cause: "Причины правки в истории нет" } : {}),
    checkNext: checkNext.slice(0, 3),
    offer: "Могу прислать кусок записи звонка, где продавец называет площадь или цену",
    rules: "Каждый факт с датой и источником; метки ФАКТ/ОЦЕНКА/НЕТ ДАННЫХ; причину не угадывать, виноватого не назначать",
  };
}
