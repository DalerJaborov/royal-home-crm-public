import { z } from "zod";
import { formatPropertyCode, isReadOnlyRole, narrationFactWarnings, narrationFactWarningsLine, type NarrationConfig } from "@royal-home/shared";
import { prisma } from "../../../db.js";
import { AssistantActionError, type AssistantActionActor, type AssistantActionExecutor, type AssistantActionSnapshot } from "../../../lib/assistantActions.js";
import { dushanbeDateTimeString } from "../../../lib/dushanbeTime.js";
import { afterNarrationApproved, approveNarrationVersion, isNarrationOwnerRole, narrationAwaitsHuman, narrationAutoEnabled, requestAutoNarration } from "../../../lib/narrationAutoFlow.js";
import { loadNarrationConfiguration, NARRATION_BUSY_TEXT, NARRATION_STUCK_TEXT, unresolvedNarration } from "../../../lib/narrationGeneration.js";
import { clipCountsAsPublished } from "../../../lib/publishedClip.js";
import { NARRATION_PRICE_MISMATCH_APPROVE_TEXT, NARRATION_PRICE_NOT_IN_TJS_APPROVE_TEXT, narrationFactsCurrent, narrationPriceDoubt, narrationRate, narrationScriptError, narrationVersionPrice, narrationVoicePriceBlock } from "../../../lib/propertyNarration.js";
import { afterApproval, narrationForecast } from "../../../lib/narrationForecast.js";
import { logSystemError } from "../../../lib/systemError.js";
import { matchByName, narrationAccessForAgent, narrationTemplatesFor, type NarrationClicker } from "../../../lib/staffNarration.js";
import { narrationApprovedReply, sendNarrationAudioToAgent } from "../../../telegram/assistantNarration.js";
import type { AssistantActor } from "../actor.js";
import { propertyHref } from "./propertyPresenter.js";
import { resolveRefOrThrow } from "./propertyToolSupport.js";
import { safeField } from "./safeField.js";
import type { AssistantReadToolPlugin, AssistantWriteToolPlugin } from "./types.js";
import { propertyField } from "./propertyText.js";

/**
 * ОЗВУЧКА ОБЪЕКТА СЛОВАМИ (18.11.2026, владелец: «всё, что сотрудник делает в CRM, он делает через Шабнам —
 * текстом или голосом»): посмотреть текст озвучки, послушать её файлом и образцы голосов, сменить голос или
 * шаблон, переписать текст, одобрить.
 *
 * Своей логики здесь нет: новая версия — `requestAutoNarration` (та же дверь, что кнопки «Другой голос/шаблон»,
 * «Править текст» и мастер CRM, с тем же дневным потолком расходов), одобрение — `approveNarrationVersion` +
 * `afterNarrationApproved` (те же две функции, что кнопка «Одобрить» и маршрут approve). Права — те же, что у
 * кнопки: хозяин объекта или руководство (`narrationAccessForAgent`). Когда новая озвучка соберётся, человеку
 * приходит обычная карточка с файлом и кнопками (`notifyNarrationApproval`) — второго сообщения от инструмента нет.
 * Всё только в личке: в общей группе ни текст озвучки, ни одобрение (ролик уходит в соцсети).
 */
const TOOL_STATUS = "narration_status";
const TOOL_AUDIO = "send_narration_audio";
const TOOL_REQUEST = "request_narration";
const TOOL_APPROVE = "approve_narration";

const refSchema = z.string().trim().min(1).max(200);
const SCRIPT_MIN = 10;

const STATUS_RU: Record<string, string> = {
  DRAFT: "черновик: голос ещё не заказан",
  GENERATING: "голос готовится, подождите минуту",
  UNKNOWN: "голос завис, итог сверяет руководство (карточка объекта, «Озвучка»)",
  READY: "аудио готово",
  FAILED: "аудио собрать не вышло",
};

const usable = (actor: AssistantActor) => !isReadOnlyRole(actor.role) && actor.role !== "EDITOR" && actor.surface !== "telegram-group";

async function loadSubject(ref: string, agentId: string) {
  const { id } = await resolveRefOrThrow(ref);
  const access = await narrationAccessForAgent(agentId, id);
  if (!access) throw new AssistantActionError(403, "FORBIDDEN", "Озвучкой этого объекта управляет его агент или руководство");
  const property = await prisma.property.findUniqueOrThrow({ where: { id }, include: { district: true } });
  const latest = await prisma.propertyNarrationVersion.findFirst({ where: { propertyId: id }, orderBy: { revision: "desc" } });
  return { access, property, latest };
}
type Subject = Awaited<ReturnType<typeof loadSubject>>;

const voiceName = (config: NarrationConfig, id: string | null | undefined) => config.voices.find((v) => v.id === id)?.name ?? null;
const templateName = (config: NarrationConfig, id: string | null | undefined) => (config.templates ?? []).find((t) => t.id === id)?.name ?? null;
const codeOf = (p: { shortId: number }) => formatPropertyCode(p.shortId);
const ownerIdOf = (p: { assignedAgentId: string | null; intakeAgentId: string | null; createdById: string | null }) => p.assignedAgentId ?? p.intakeAgentId ?? p.createdById;

/** Подсказка модели, когда имя голоса или шаблона не нашлось или подходит несколько. */
function nameError(kind: "голос" | "шаблон", query: string, result: { reason: "NONE" | "MANY"; candidates: { name: string }[] }): AssistantActionError {
  const list = result.candidates.slice(0, 12).map((c) => c.name).join(", ");
  return new AssistantActionError(400, result.reason === "MANY" ? "NAME_AMBIGUOUS" : "NAME_UNKNOWN",
    result.reason === "MANY" ? `Под «${query}» подходит несколько: ${list}. Уточните, какой ${kind}.` : `Такого (${kind}) в настройках нет: «${query}». Есть: ${list || "ничего"}.`);
}

// ───────────────────────────── narration_status ─────────────────────────────

const statusArgs = z.object({ ref: refSchema });

export const narrationStatusPlugin: AssistantReadToolPlugin = {
  name: TOOL_STATUS,
  level: "A",
  description:
    "Показать озвучку объекта: ТЕКСТ, который читает голос, какой голос и шаблон выбраны, готов ли файл и ждёт ли он одобрения; плюс список голосов и шаблонов, " +
    "из которых можно выбрать. Звать: «что там с озвучкой ОБ-205», «какой текст озвучки», «прочитай текст», «какие есть голоса». " +
    "Текст пересказывай дословно, ничего не добавляй. Послушать файл — send_narration_audio, сменить голос/шаблон/текст — request_narration, выпустить — approve_narration.",
  parameters: { type: "object", properties: { ref: { type: "string", description: "Номер объекта: «ОБ-205», «205» или id. Номер передавай так, как написал человек, с приставкой: «ПР-001299» не сокращай до «1299»" } }, required: ["ref"] },
  statusPhrase: "Смотрю озвучку…",
  allowed: usable,
  async run(raw, { actor }) {
    const { ref } = statusArgs.parse(raw);
    const { property, latest } = await loadSubject(ref, actor.id);
    const { config } = await loadNarrationConfiguration({ clones: { agentId: actor.id } });
    const waiting = !!latest && await narrationAwaitsHuman(property.id, property, latest);
    return {
      property: { code: codeOf(property), title: propertyField(actor, property.title, 120), href: propertyHref(property.shortId) },
      narrationOff: property.narrationOff,
      autoGenerate: narrationAutoEnabled(config),
      clipAlreadyPublished: await clipCountsAsPublished(property.id, property),
      version: latest ? {
        revision: latest.revision,
        status: latest.status,
        statusRu: STATUS_RU[latest.status] ?? latest.status,
        hasAudio: latest.status === "READY" && !!latest.storageKey,
        waitingForApproval: waiting,
        approved: !!latest.approvedAt,
        factsChangedSinceThen: !narrationFactsCurrent(latest, property),
        voice: voiceName(config, latest.voiceId),
        template: templateName(config, latest.templateId),
        language: latest.language,
        preparedAtDushanbe: dushanbeDateTimeString(latest.createdAt),
        scriptLength: latest.script.length,
        script: safeField(latest.script, 2500),
        ...(latest.mixNote ? { note: safeField(latest.mixNote, 200) } : {}),
      } : null,
      voices: config.voices.map((v) => ({ name: v.name, ...(v.gender ? { gender: v.gender } : {}) })),
      templates: narrationTemplatesFor(config, latest?.language, property.type).map((t) => ({ name: t.name, lang: t.lang })),
      hint: waiting ? "Озвучка ждёт одобрения: предложи послушать файл и одобрить." : latest ? undefined : "Озвучки ещё нет: можно заказать (request_narration).",
    };
  },
};

// ───────────────────────────── send_narration_audio ─────────────────────────────

const audioArgs = z.object({
  ref: refSchema.optional(),
  what: z.enum(["current", "samples"]),
  voice: z.string().trim().min(1).max(80).optional(),
  lang: z.enum(["ru", "tg"]).optional(),
}).refine((a) => a.what === "samples" || !!a.ref, { message: "Для готовой озвучки нужен номер объекта" });

export const sendNarrationAudioPlugin: AssistantReadToolPlugin = {
  name: TOOL_AUDIO,
  level: "A",
  description:
    "Прислать в чат ФАЙЛ: готовую озвучку объекта (what=current) или образцы голосов (what=samples, одна и та же фраза каждым голосом; voice — имя, если нужен один). " +
    "Звать: «пришли озвучку 205», «дай послушать», «как звучат голоса». Файл придёт отдельным сообщением выше твоего ответа, поэтому в ответе скажи коротко: «Прислала, послушайте». " +
    "Язык образцов — lang: если человек просит образцы «на таджикском» / «тоҷикӣ» / таджикские — lang=tg; «на русском» — lang=ru; без просьбы не указывай (возьмётся язык чата). " +
    "Если образцов на нужном языке нет — тебе придёт код NO_SAMPLES_LANG: скажи человеку прямо, на каком языке они есть, и не выдавай другой язык за нужный. " +
    "Только в личном чате Telegram. Если образцов ещё нет — так и скажи, их готовит руководство.",
  parameters: {
    type: "object",
    properties: {
      what: { type: "string", enum: ["current", "samples"], description: "current — озвучка объекта; samples — образцы голосов" },
      ref: { type: "string", description: "Номер объекта: «ОБ-205» (нужен для what=current). Номер передавай так, как написал человек, с приставкой: «ПР-001299» не сокращай до «1299»" },
      voice: { type: "string", description: "Имя одного голоса из списка (для what=samples); без него — все готовые" },
      lang: { type: "string", enum: ["ru", "tg"], description: "Язык образцов (what=samples): tg — таджикские, ru — русские; без него — язык чата" },
    },
    required: ["what"],
  },
  statusPhrase: "Готовлю файл…",
  allowed: usable,
  async run(raw, { actor }) {
    const args = audioArgs.parse(raw);
    if (actor.surface !== "telegram-private") {
      return { error: "Файл присылаю только в личный чат Telegram. В CRM озвучку можно послушать в карточке объекта.", code: "NOT_TELEGRAM" };
    }
    if (args.what === "samples") {
      const { config } = await loadNarrationConfiguration({ clones: { agentId: actor.id } });
      let voiceId: string | undefined;
      if (args.voice) {
        const found = matchByName(config.voices, args.voice);
        if (!found.ok) throw nameError("голос", args.voice, found);
        voiceId = found.item.id;
      }
      const sent = await sendNarrationAudioToAgent(actor.id, { samples: { voiceId, lang: args.lang } });
      if (sent.reason === "NO_SAMPLES_LANG") {
        const name = (l: string) => (l === "tg" ? "таджикском" : "русском");
        const have = sent.availableLangs?.length ? `Есть образцы на ${sent.availableLangs.map(name).join(" и ")}.` : "Готовых образцов нет вообще.";
        return { error: `Образцов на ${name(args.lang!)} языке пока нет: их готовит руководство. ${have} Другой язык не присылаю, чтобы не путать.`, code: "NO_SAMPLES_LANG", availableLangs: sent.availableLangs ?? [] };
      }
      if (!sent.sent) return { error: sent.reason === "NO_CHAT" ? "Личный чат с Telegram не привязан" : "Образцы голосов ещё не подготовлены: их готовит руководство", code: sent.reason ?? "NO_SAMPLES" };
      return { sent: sent.sent, note: "Файлы уже в чате." };
    }
    const { property, latest } = await loadSubject(args.ref!, actor.id);
    if (!latest || latest.status !== "READY" || !latest.storageKey) {
      return { error: latest ? `Файла пока нет: ${STATUS_RU[latest.status] ?? latest.status}` : "Озвучки ещё нет: её можно заказать", code: "NO_FILE" };
    }
    const sent = await sendNarrationAudioToAgent(actor.id, { versionId: latest.id });
    if (!sent.sent) return { error: "Не получилось отправить файл, попробуйте ещё раз", code: sent.reason ?? "SEND_FAILED" };
    return { sent: 1, property: codeOf(property), revision: latest.revision, waitingForApproval: await narrationAwaitsHuman(property.id, property, latest), note: "Файл уже в чате." };
  },
};

// ───────────────────────────── request_narration ─────────────────────────────

const requestArgs = z.object({
  ref: refSchema,
  voice: z.string().trim().min(1).max(80).optional(),
  template: z.string().trim().min(1).max(120).optional(),
  reroll: z.boolean().optional(),
  script: z.string().trim().min(SCRIPT_MIN).max(5000).optional(),
  /** «Озвучь и выложи» без правок (26.12.2026): озвучка по данным карточки, ролик выйдет после одобрения. */
  release: z.boolean().optional(),
}).refine((a) => !!(a.voice || a.template || a.reroll || a.script || a.release), { message: "Скажите, что поменять: голос, шаблон или текст" });
type RequestArgs = z.infer<typeof requestArgs>;

const NARRATION_READY_TO_APPROVE_TEXT = "Озвучка с этими данными и ценой уже готова, вторую не заказываю. Чтобы ролик вышел, её нужно одобрить (approve_narration).";
const numbersOf = (text: string) => new Set(text.match(/\d+/gu) ?? []);

/** Что в тексте спорит с карточкой, но не запрещает озвучку: непонятная сумма, этаж, комнаты, площадь, район. */
async function scriptDoubts(script: string, property: Subject["property"]): Promise<string | null> {
  const rate = property.currency === "USD" ? await narrationRate() : null;
  const districts = (await prisma.district.findMany({ select: { name: true } })).map((d) => d.name);
  const facts = narrationFactWarningsLine(narrationFactWarnings(script, { rooms: property.rooms, floor: property.floor, areaSqm: Number(property.areaSqm) || null, district: property.district?.name ?? null }, districts));
  return [narrationPriceDoubt(narrationVersionPrice({ script, factsSnapshot: { usdToTjs: rate } }, property)), facts].filter(Boolean).join(" ") || null;
}

/** Всё, что проверяется и на карточке «было → станет», и перед записью (состояние читается свежим). */
async function prepareRequest(args: RequestArgs, agentId: string) {
  const subject = await loadSubject(args.ref, agentId);
  const { property, latest } = subject;
  if (property.narrationOff) throw new AssistantActionError(409, "DISABLED", "Для этого объекта выбрано «Без озвучки». Включить можно в карточке объекта.");
  const { config } = await loadNarrationConfiguration({ clones: { agentId: agentId } });
  if (!narrationAutoEnabled(config)) throw new AssistantActionError(409, "OFF", "Автоозвучка выключена в настройках.");
  const held = await unresolvedNarration(property.id);
  if (held) throw new AssistantActionError(409, "BUSY", held === "STUCK" ? NARRATION_STUCK_TEXT : NARRATION_BUSY_TEXT);
  // «Озвучь и выложи», а голос с этими данными уже есть: второй платный не нужен, говорим, что с ним делать, до «Подтвердить».
  if (args.release && !args.voice && !args.template && !args.reroll && !args.script && latest?.status === "READY" && latest.storageKey && narrationFactsCurrent(latest, property) && !narrationVoicePriceBlock(latest, property)) {
    throw new AssistantActionError(409, "UNCHANGED", await narrationAwaitsHuman(property.id, property, latest) ? NARRATION_READY_TO_APPROVE_TEXT
      : `Озвучка с этими данными и ценой уже готова и одобрена. ${(await narrationForecast(property.id)).ru} Нужен другой голос или текст, скажите какой.`);
  }
  let voiceId: string | undefined;
  if (args.voice) {
    const found = matchByName(config.voices, args.voice);
    if (!found.ok) throw nameError("голос", args.voice, found);
    voiceId = found.item.id;
  }
  let templateId: string | undefined;
  if (args.template) {
    const found = matchByName(narrationTemplatesFor(config, latest?.language, property.type), args.template);
    if (!found.ok) throw nameError("шаблон", args.template, found);
    templateId = found.item.id;
  }
  if (args.script) {
    const rate = property.currency === "USD" ? await narrationRate() : null;
    const card = { price: Number(property.price), currency: property.currency, usdToTjs: rate };
    // Другая цена в тексте (26.12.2026: №211, 253, 268 вышли с чужой ценой) — отказ с подсказкой, что сделать первым.
    const blocked = narrationVoicePriceBlock({ script: args.script, factsSnapshot: { usdToTjs: rate } }, property);
    if (blocked) throw new AssistantActionError(409, blocked.code, blocked.code === "PRICE_MISMATCH" ? `${blocked.text} (Инструмент: change_property_price с renewVoice.)` : blocked.text);
    const problem = narrationScriptError(args.script, card);
    if (problem) throw new AssistantActionError(400, "INVALID", problem);
  }
  return { ...subject, config, voiceId, templateId };
}

const forecastLine = async (propertyId: string): Promise<string> => {
  const f = await narrationForecast(propertyId).catch(() => null);
  return f ? (f.releases ? afterApproval(f.ru) : f.ru) : "";
};

export interface NarrationRequestSnap extends AssistantActionSnapshot {
  propertyId: string; shortId: number; revision: number; latestId: string | null; latestStatus: string | null;
}

export const requestNarrationExecutor: AssistantActionExecutor<RequestArgs> = {
  tool: TOOL_REQUEST,
  channels: ["crm", "telegram"],
  privateTelegram: true,
  parseArgs: (raw) => requestArgs.parse(raw),
  async snapshot(args, actor) {
    const { property, latest } = await loadSubject(args.ref, actor.agentId);
    return { propertyId: property.id, shortId: property.shortId, revision: latest?.revision ?? 0, latestId: latest?.id ?? null, latestStatus: latest?.status ?? null } satisfies NarrationRequestSnap;
  },
  async buildPreview(args, _snapshot, actor) {
    const { property, latest, config, voiceId, templateId } = await prepareRequest(args, actor.agentId);
    const code = codeOf(property);
    const lastScript = latest?.script ?? null;
    const newNumbers = args.script ? [...numbersOf(args.script)].filter((n) => !numbersOf(lastScript ?? "").has(n)) : [];
    const toOwner = ownerIdOf(property) !== actor.agentId;
    const doubts = args.script ? await scriptDoubts(args.script, property) : null;
    const attention = [doubts, newNumbers.length ? `в тексте появились числа, которых не было: ${newNumbers.slice(0, 6).join(", ")} — проверьте` : ""].filter(Boolean).join(" ");
    const forecast = await narrationForecast(property.id);
    return {
      title: `🎙 Новая озвучка ${code}`,
      was: {
        Текст: lastScript ?? "озвучки ещё нет",
        Голос: voiceName(config, latest?.voiceId) ?? "—",
        ...(latest?.templateId ? { Шаблон: templateName(config, latest.templateId) ?? "—" } : {}),
      },
      becomes: {
        Текст: args.script ?? (args.template || args.reroll || (args.release && !args.voice) ? "CRM соберёт новый текст по шаблону" : "тот же"),
        Голос: voiceName(config, voiceId) ?? voiceName(config, latest?.voiceId) ?? "по умолчанию",
        ...(templateId ? { Шаблон: templateName(config, templateId) ?? "—" } : args.reroll ? { Шаблон: "другой случайный" } : {}),
        ...(attention ? { Внимание: attention } : {}),
        // Выйдет ли ролик после этой озвучки: то же решение, по которому CRM его потом собирает (26.12.2026).
        Ролик: [forecast.releases ? afterApproval(forecast.ru) : forecast.ru, forecast.warning].filter(Boolean).join(" "),
      },
      risk: `Озвучка платная и готовится около минуты; прежняя остаётся в истории. ${toOwner ? "Готовую пришлю агенту объекта; вам — по просьбе «пришли озвучку»." : "Готовую пришлю сюда с кнопкой «Одобрить»."}`,
    };
  },
  async execute(args, actor, ctx) {
    const snap = ctx.snapshotBefore as NarrationRequestSnap;
    const { property, config, voiceId, templateId } = await prepareRequest(args, actor.agentId);
    const outcome = await requestAutoNarration({
      propertyId: property.id, actorId: actor.agentId, source: "AGENT", voiceId, templateId, reroll: args.reroll, script: args.script,
      expectedRevision: snap.revision, debounceMs: 0, config,
    });
    const refuse = (status: number, code: string, message: string) => new AssistantActionError(status, code, message);
    switch (outcome.status) {
      case "QUEUED":
        return {
          result: {
            versionId: outcome.versionId, revision: outcome.revision, status: "QUEUED", propertyShortId: property.shortId, href: propertyHref(property.shortId),
            deliversTo: ownerIdOf(property) === actor.agentId ? "you" : "owner",
            message: `Заказала новую озвучку: когда будет готова, файл придёт карточкой с кнопкой «Одобрить». ${await forecastLine(property.id)}`,
          },
          audit: { entityType: "Property", entityId: property.id },
        };
      case "INVALID": throw refuse(400, "INVALID", outcome.error);
      case "BUSY": throw refuse(409, "BUSY", outcome.stuck ? NARRATION_STUCK_TEXT : NARRATION_BUSY_TEXT);
      case "OFF": throw refuse(409, "OFF", "Автоозвучка выключена в настройках.");
      case "DISABLED": throw refuse(409, "DISABLED", "Для этого объекта выбрано «Без озвучки».");
      case "UNCHANGED": if (args.release) throw refuse(409, "UNCHANGED", NARRATION_READY_TO_APPROVE_TEXT);
        throw refuse(409, "UNCHANGED", "Другого подходящего шаблона нет: текст остался бы тем же.");
      default: throw refuse(409, "STALE", "Уже есть новая версия озвучки. Посмотрите её и скажите, что поменять.");
    }
  },
};

export const requestNarrationPlugin: AssistantWriteToolPlugin = {
  name: TOOL_REQUEST,
  level: "C",
  description:
    "Заказать НОВУЮ озвучку объекта: другой голос (voice — имя из narration_status), другой шаблон (template — имя из narration_status), случайный другой шаблон (reroll) " +
    "или ПЕРЕПИСАННЫЙ ТЕКСТ (script — весь текст целиком; на карточке человек увидит «было → станет»). " +
    "Звать: «поставь мужской голос в 205», «другой шаблон», «убери про ремонт», «сделай короче». Для правки текста сначала возьми текущий из narration_status " +
    "и измени только то, что просили; ничего не выдумывай — ни цену, ни этаж, ни ремонт, ни район, которых нет в тексте или карточке. Цифры можно писать цифрами: при озвучке CRM сама превратит их в слова. Этаж называй без этажности дома («тринадцатый этаж», а не «тринадцатый из пятнадцати»). " +
    "«Озвучь и выложи» без правок текста — release: true. " +
    "Просьба с НОВОЙ ЦЕНОЙ («279-а 1 миллиону 290 ҳазор озвучка кунед, пост кунед») — это change_property_price с renewVoice: true, а не этот инструмент: цену в script не пиши, если она не та, что в карточке, — сервер откажет. " +
    "Другие данные объекта (этаж, комнаты) — request_property_change. На карточке строка «Ролик» говорит, выйдет ли он заново; если не выйдет, перескажи причину. После вызова ответь одной фразой: «Подтвердите».",
  parameters: {
    type: "object",
    properties: {
      ref: { type: "string", description: "Номер объекта: «ОБ-205», «205» или id. Номер передавай так, как написал человек, с приставкой: «ПР-001299» не сокращай до «1299»" },
      voice: { type: "string", description: "Имя голоса из списка narration_status" },
      template: { type: "string", description: "Имя шаблона из списка narration_status" },
      reroll: { type: "boolean", description: "true — взять случайный другой шаблон и концовку" },
      release: { type: "boolean", description: "true — человек просит озвучить и выложить ролик заново, ничего не меняя в тексте" },
      script: { type: "string", description: "Новый текст озвучки ЦЕЛИКОМ (не фрагмент), от 10 знаков" },
    },
    required: ["ref"],
  },
  statusPhrase: "Готовлю заказ озвучки…",
  allowed: usable,
  executor: requestNarrationExecutor as unknown as AssistantWriteToolPlugin["executor"],
};

// ───────────────────────────── approve_narration ─────────────────────────────

const approveArgs = z.object({ ref: refSchema });
type ApproveArgs = z.infer<typeof approveArgs>;

export interface NarrationApproveSnap extends AssistantActionSnapshot {
  propertyId: string; shortId: number; versionId: string | null; revision: number; status: string | null; approved: boolean;
}

async function checkApprovable(subject: Subject): Promise<NonNullable<Subject["latest"]>> {
  const { property, latest, access } = subject;
  if (!latest) throw new AssistantActionError(409, "NO_VERSION", "Озвучки ещё нет: сначала её нужно заказать.");
  if (latest.status !== "READY" || !latest.storageKey) throw new AssistantActionError(409, "NOT_READY", `Озвучка ещё не готова: ${STATUS_RU[latest.status] ?? latest.status}.`);
  if ((latest.source ?? "MANUAL") === "MANUAL" && !latest.approvedAt && !await clipCountsAsPublished(property.id, property)) throw new AssistantActionError(409, "MANUAL", "Эту озвучку одобряют в карточке объекта в CRM.");
  // Аудио по тексту маркетинга и самоодобренное на вышедшем ролике тоже ждут человека (ревью 18.11) — те же права.
  if (!await narrationAwaitsHuman(property.id, property, latest)) throw new AssistantActionError(409, "ALREADY", "Эту озвучку уже одобрили.");
  if (latest.source === "BACKFILL" && !isNarrationOwnerRole(access.role)) throw new AssistantActionError(403, "FORBIDDEN", "Эту озвучку одобряет владелец (директор).");
  const priceBlock = narrationVoicePriceBlock(latest, property);
  if (priceBlock) throw new AssistantActionError(409, priceBlock.code, `${priceBlock.text} Одобрить её нельзя.`);
  if (!narrationFactsCurrent(latest, property)) throw new AssistantActionError(409, "STALE", "Данные объекта изменились после подготовки озвучки. Нужна новая озвучка с актуальными данными.");
  return latest;
}

const approveClicker = async (actor: AssistantActionActor, propertyId: string): Promise<NarrationClicker> => {
  const clicker = await narrationAccessForAgent(actor.agentId, propertyId);
  if (!clicker) throw new AssistantActionError(403, "FORBIDDEN", "Озвучкой этого объекта управляет его агент или руководство");
  return clicker;
};

export const approveNarrationExecutor: AssistantActionExecutor<ApproveArgs> = {
  tool: TOOL_APPROVE,
  channels: ["crm", "telegram"],
  privateTelegram: true,
  parseArgs: (raw) => approveArgs.parse(raw),
  async snapshot(args, actor) {
    const { property, latest } = await loadSubject(args.ref, actor.agentId);
    return { propertyId: property.id, shortId: property.shortId, versionId: latest?.id ?? null, revision: latest?.revision ?? 0, status: latest?.status ?? null, approved: !!latest?.approvedAt } satisfies NarrationApproveSnap;
  },
  async buildPreview(args, _snapshot, actor) {
    const subject = await loadSubject(args.ref, actor.agentId);
    const latest = await checkApprovable(subject);
    const { config } = await loadNarrationConfiguration({ clones: { agentId: actor.agentId } });
    const forecast = await narrationForecast(subject.property.id);
    const doubts = await scriptDoubts(latest.script, subject.property);
    return {
      title: `✅ Одобрить озвучку ${codeOf(subject.property)}`,
      was: { Статус: "ждёт одобрения", Текст: latest.script, Голос: voiceName(config, latest.voiceId) ?? "—", Версия: latest.revision },
      becomes: { Статус: forecast.releases ? "одобрена и идёт в ролик" : "одобрена, но ролик не поменяется", Ролик: [forecast.ru, forecast.warning].filter(Boolean).join(" "), ...(doubts ? { Внимание: doubts } : {}) },
      risk: "Одобрение отменить нельзя: поправить можно только новой озвучкой.",
      irreversible: true,
    };
  },
  async execute(_args, actor, ctx) {
    const snap = ctx.snapshotBefore as NarrationApproveSnap;
    if (!snap.versionId) throw new AssistantActionError(409, "NO_VERSION", "Озвучки ещё нет");
    const clicker = await approveClicker(actor, snap.propertyId);
    // Одна функция одобрения с кнопкой «Одобрить» и маршрутом approve, затем та же передача дальше.
    const approval = await approveNarrationVersion({ propertyId: snap.propertyId, versionId: snap.versionId, expectedRevision: snap.revision, actorId: clicker.agentId, isManager: clicker.isManager, actorRole: clicker.role, releaseAsked: true });
    if (approval === "FORBIDDEN") throw new AssistantActionError(403, "FORBIDDEN", "Эту озвучку вам одобрять нельзя");
    if (approval === "PRICE_NOT_IN_TJS") throw new AssistantActionError(409, "PRICE_NOT_IN_TJS", NARRATION_PRICE_NOT_IN_TJS_APPROVE_TEXT);
    if (approval === "PRICE_MISMATCH") throw new AssistantActionError(409, "PRICE_MISMATCH", NARRATION_PRICE_MISMATCH_APPROVE_TEXT);
    if (approval !== "AUDIO_APPROVED") throw new AssistantActionError(409, "STALE", "Уже есть новая версия озвучки или данные объекта изменились: посмотрите актуальную.");
    let delivery: Awaited<ReturnType<typeof afterNarrationApproved>> | null = null;
    try { delivery = await afterNarrationApproved(snap.propertyId, snap.versionId); }
    catch (err) {
      // Одобрение записано; передача дальше не вышла — честно говорим, кнопка «Одобрить» под карточкой повторит её.
      void logSystemError("ai", `Озвучка, одобрение словами: передача дальше не вышла: ${err instanceof Error ? err.message : String(err)}`, { dedupKey: "narration-approve-tool-delivery" });
    }
    return {
      result: {
        versionId: snap.versionId, revision: snap.revision, approved: true, delivery, propertyShortId: snap.shortId, href: propertyHref(snap.shortId),
        message: delivery ? await narrationApprovedReply(snap.propertyId, delivery) : "Одобрено, но передать дальше сразу не вышло. Нажмите «Одобрить» под карточкой озвучки ещё раз или проверьте в CRM.",
      },
      audit: { entityType: "Property", entityId: snap.propertyId },
    };
  },
};

export const approveNarrationPlugin: AssistantWriteToolPlugin = {
  name: TOOL_APPROVE,
  level: "C",
  description:
    "Одобрить готовую озвучку объекта: после этого она идёт в ролик; выйдет ли ролик и когда — строка «Ролик» на карточке, перескажи её. Звать: «выпускай», «одобряю озвучку 205», «всё хорошо, давай». " +
    "Одобряется только готовая озвучка последней версии; если её ещё нет или она не готова — отказ с причиной, перескажи её. " +
    "Если человек не слышал файл и не видел текст — предложи сначала послушать (send_narration_audio). После вызова ответь одной фразой: «Подтвердите».",
  parameters: { type: "object", properties: { ref: { type: "string", description: "Номер объекта: «ОБ-205», «205» или id. Номер передавай так, как написал человек, с приставкой: «ПР-001299» не сокращай до «1299»" } }, required: ["ref"] },
  statusPhrase: "Готовлю одобрение озвучки…",
  allowed: usable,
  executor: approveNarrationExecutor as unknown as AssistantWriteToolPlugin["executor"],
};

export const narrationTools: readonly (AssistantReadToolPlugin | AssistantWriteToolPlugin)[] = [
  narrationStatusPlugin,
  sendNarrationAudioPlugin,
  requestNarrationPlugin,
  approveNarrationPlugin,
];

/** Для теста-сторожа группы Telegram (assistantBot.ts, GROUP_HIDDEN_TOOLS): имена буквами, сверка с реестром. */
export const NARRATION_TOOL_NAMES = [TOOL_STATUS, TOOL_AUDIO, TOOL_REQUEST, TOOL_APPROVE] as const;
