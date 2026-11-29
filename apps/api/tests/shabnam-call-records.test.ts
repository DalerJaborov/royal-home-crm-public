import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

/**
 * ШАБНАМ: ЗВОНКИ, ЗАПИСИ И РАЗБОР ОБЪЕКТА (владелец 29.11.2026).
 *
 * Фикстуры повторяют случай объекта №178 (данные придуманы): объект создан агентом 20.10 с 78 м² и $65 000,
 * пост 22.10, звонок продавцу 15.10 (78 по документам, «говорят 105»), правка РОП 16.11 78→105 и цена →820 000
 * без основания, три пометки системы «подпись поправить руками», звонок продавцу 12.11 без цифр.
 * Telegram, звук записи, нарезка ffmpeg и поставщик расшифровки подменены: к сети и к Gemini тест не ходит.
 */
const { sendAudioCard, loadCallRecording, cutCallClip, transcribeAudioResult } = vi.hoisted(() => ({
  sendAudioCard: vi.fn(async (..._args: unknown[]) => ({ message_id: 7 })),
  loadCallRecording: vi.fn(async (..._args: unknown[]) => ({ buffer: Buffer.from("ID3-полная-запись"), contentType: "audio/mpeg", ext: "mp3", fromCopy: true })),
  cutCallClip: vi.fn(async (..._args: unknown[]) => Buffer.from("ID3-кусок")),
  transcribeAudioResult: vi.fn(async (..._args: unknown[]) => ({ text: null as string | null, failed: false })),
}));
vi.mock("../src/telegram/api.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../src/telegram/api.js")>()),
  sendAudioCard,
}));
vi.mock("../src/lib/telephony/recordingCopy.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../src/lib/telephony/recordingCopy.js")>()),
  loadCallRecording,
}));
vi.mock("../src/lib/telephony/callClip.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../src/lib/telephony/callClip.js")>()),
  cutCallClip,
}));
vi.mock("../src/ai/transcribe.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../src/ai/transcribe.js")>()),
  transcribeAudioResult,
}));

const { prisma } = await import("../src/db.js");
const { loadAgentAccess } = await import("../src/auth/middleware.js");
const { actorFromAccess } = await import("../src/ai/assistant/actor.js");
const { findAssistantToolPlugin, assistantPluginAllowed } = await import("../src/ai/assistant/tools/index.js");
const { runAssistantToolPlugin } = await import("../src/ai/assistant/tools/run.js");
const { runAuditedTool } = await import("../src/ai/assistant.js");
const { deleteAgentsWithTraces } = await import("./helpers/cleanupAgents.js");
const { waitFor } = await import("./helpers/waitFor.js");

type Surface = "telegram-private" | "telegram-group" | "crm-private";
const runId = `${Date.now()}`.slice(-6);
const agentIds: string[] = [];
let directorId: string, ropId: string, surayeId: string, otherAgentId: string;
let sellerId: string, otherClientId: string, propertyId: string, propertyShortId: number;
let call1Id: string, call2Id: string, call3Id: string;
const ROP_NAME = `Ноза РОП тест ${runId}`;
const SURAYE_NAME = `Сурайё тест ${runId}`;

async function actor(id: string, surface: Surface = "telegram-private") {
  const access = (await loadAgentAccess(id))!;
  return actorFromAccess(id, access, surface);
}
async function run(tool: string, id: string, args: Record<string, unknown>, surface: Surface = "telegram-private") {
  const plugin = findAssistantToolPlugin(tool)!;
  expect(plugin).toBeTruthy();
  return (await runAssistantToolPlugin(plugin, args, await actor(id, surface), { channel: "telegram" })) as Record<string, any>;
}
async function setSwitch(data: Record<string, boolean>) {
  await prisma.settings.upsert({ where: { id: "singleton" }, create: { id: "singleton", ...data }, update: data });
}

const CALL1_TRANSCRIPT = [
  "Агент: Ассалому алейкум, аз Royal Home.",
  "Агент: Чанд квадрат?",
  "Клиент: Дар ҳуҷҷат 78. Одамон мегӯянд 100, мо ҳисоб накардем, мегӯянд 105 шудааст, дар ҳуҷҷат 78.",
  "Клиент: Нархаш 800 000.",
].join("\n");

beforeAll(async () => {
  const mk = async (fullName: string, role: string, extra: Record<string, unknown> = {}) => {
    const row = await prisma.agent.create({
      data: { fullName, phone: `+99293${runId}${agentIds.length}`, role: role as never, passwordHash: "x", ...extra },
    });
    agentIds.push(row.id);
    return row.id;
  };
  directorId = await mk(`Директор звонков ${runId}`, "DIRECTOR", { telegramChatId: `91${runId}1` });
  ropId = await mk(ROP_NAME, "HEAD_OF_SALES", { telegramChatId: `91${runId}2` });
  surayeId = await mk(SURAYE_NAME, "AGENT", { telegramChatId: `91${runId}3` });
  otherAgentId = await mk(`Другой агент ${runId}`, "AGENT", { telegramChatId: `91${runId}4` });

  const accepted = { assignedAt: new Date("2026-10-15T05:00:00Z"), acceptedAt: new Date("2026-10-15T05:10:00Z") };
  sellerId = (await prisma.client.create({
    data: { fullName: `Продавец тест ${runId}`, phone: `+99292${runId}01`, source: "PHONE_CALL", kind: "SELLER", status: "NEW", assignedAgentId: surayeId, ...accepted },
  })).id;
  otherClientId = (await prisma.client.create({
    data: { fullName: `Чужой клиент ${runId}`, phone: `+99292${runId}02`, source: "PHONE_CALL", kind: "BUYER", status: "NEW", assignedAgentId: otherAgentId, ...accepted },
  })).id;

  const property = await prisma.property.create({
    data: {
      title: `Квартира тест ${runId}`, type: "APARTMENT", areaSqm: 105, rooms: 3, price: 820000, currency: "TJS", condition: "GOOD",
      address: "Воданасос", sellerClientId: sellerId, createdById: surayeId, assignedAgentId: surayeId,
      createdAt: new Date("2026-10-20T07:00:00Z"), reelsCaption: "Продаётся 3-комнатная квартира, 78 м², цена $65 000.",
      instagramUrl: "https://www.instagram.com/reel/TEST178/", publishedChannels: ["instagram"],
    } as never,
  });
  propertyId = property.id;
  propertyShortId = property.shortId;

  await prisma.auditLog.createMany({
    data: [
      {
        action: "PROPERTY_FIELDS_CHANGED", entityType: "Property", entityId: propertyId, agentId: ropId, agentName: ROP_NAME,
        createdAt: new Date("2026-11-16T06:28:00Z"),
        meta: { shortId: propertyShortId, changes: [
          { field: "areaSqm", label: "Площадь", was: "78", becomes: "105" },
          { field: "price", label: "Цена", was: "65000", becomes: "820000" },
          { field: "currency", label: "Валюта", was: "USD", becomes: "TJS" },
          { field: "address", label: "Адрес", was: "", becomes: "Воданасос" },
        ] },
      },
      ...[0, 1, 2].map((i) => ({
        action: "PROPERTY_FIELDS_CHANGED", entityType: "Property", entityId: propertyId, agentId: null, agentName: "Система",
        createdAt: new Date(`2026-11-16T06:3${i}:00Z`),
        meta: { shortId: propertyShortId, changes: [{ field: "reelsCaption", label: "Подпись к ролику", was: "старая цена в тексте", becomes: "цену в подписи нужно поправить руками" }] },
      })),
    ],
  });
  await prisma.propertyPhotoPost.create({
    data: { propertyId, channel: "instagram", status: "PUBLISHED", publishedAt: new Date("2026-10-22T09:00:00Z") },
  });

  const call1 = await prisma.interaction.create({
    data: {
      clientId: sellerId, agentId: surayeId, type: "CALL", notes: "Звонок через CRM, разговор 5:23",
      createdAt: new Date("2026-10-15T06:44:53Z"), recordingUrl: "2026/10/15/out-test-1014-20261015-114453.mp3",
      recordingDurationSec: 323, transcript: CALL1_TRANSCRIPT,
    },
  });
  call1Id = call1.id;
  await prisma.callAnalysis.create({
    data: { interactionId: call1Id, agentId: surayeId, score: 70, objections: [], agreements: [], summary: "Продавец: по документам 78 м², люди говорят около 105; хочет 800 000" },
  });
  await prisma.callTranscriptSegments.create({
    data: {
      interactionId: call1Id, source: "ingest",
      segments: [
        { start: 0, end: 5, speaker: "Агент", text: "Ассалому алейкум, аз Royal Home." },
        { start: 209, end: 211, speaker: "Агент", text: "Чанд квадрат?" },
        { start: 211, end: 227, speaker: "Клиент", text: "Дар ҳуҷҷат 78. Одамон мегӯянд 100, мо ҳисоб накардем, мегӯянд 105 шудааст, дар ҳуҷҷат 78." },
        { start: 240, end: 246, speaker: "Клиент", text: "Нархаш 800 000." },
      ],
    },
  });
  call2Id = (await prisma.interaction.create({
    data: {
      clientId: sellerId, agentId: surayeId, type: "CALL", notes: "Звонок через CRM, разговор 1:10",
      createdAt: new Date("2026-11-12T08:00:00Z"), recordingUrl: "2026/11/12/out-test-2.mp3", recordingDurationSec: 70,
      transcript: "Агент: Салом, кай нишон медиҳем?\nКлиент: Пагоҳ.",
    },
  })).id;
  call3Id = (await prisma.interaction.create({
    data: {
      clientId: otherClientId, agentId: otherAgentId, type: "CALL", notes: "Звонок через CRM",
      createdAt: new Date("2026-11-10T08:00:00Z"), recordingUrl: "2026/11/10/out-test-3.mp3", recordingDurationSec: 40,
      transcript: "Агент: Салом.\nКлиент: Квадрат 60.",
    },
  })).id;
});

beforeEach(async () => {
  sendAudioCard.mockClear();
  cutCallClip.mockClear();
  loadCallRecording.mockClear();
  transcribeAudioResult.mockReset();
  transcribeAudioResult.mockResolvedValue({ text: null, failed: false });
  await setSwitch({ shabnamCallRecordsEnabled: true, shabnamExplainPropertyEnabled: true });
});

afterAll(async () => {
  await prisma.auditLog.deleteMany({ where: { entityId: propertyId } });
  await prisma.aiAssistantAuditLog.deleteMany({ where: { agentId: { in: agentIds } } });
  await prisma.property.delete({ where: { id: propertyId } });
  await prisma.interaction.deleteMany({ where: { clientId: { in: [sellerId, otherClientId] } } });
  await prisma.client.deleteMany({ where: { id: { in: [sellerId, otherClientId] } } });
  await deleteAgentsWithTraces(agentIds);
  await setSwitch({ shabnamCallRecordsEnabled: true, shabnamExplainPropertyEnabled: true });
});

describe("find_calls: звонки по объекту без «назовите клиента»", () => {
  it("РОП по номеру объекта получает звонки продавца со временем по Душанбе и итогом", async () => {
    const out = await run("find_calls", ropId, { object: String(propertyShortId) });
    const ids = out.items.map((c: { callId: string }) => c.callId);
    expect(ids).toEqual([call2Id, call1Id]);
    const first = out.items.find((c: { callId: string }) => c.callId === call1Id);
    expect(first).toMatchObject({ at: "2026-10-15 11:44", agent: SURAYE_NAME, duration: "5:23", hasRecording: true });
    expect(first.summary).toContain("78");
    expect(out.scope).toContain("продавцу");
  });

  it("код ОБ-000NNN и фраза тоже работают", async () => {
    const code = `ОБ-${String(propertyShortId).padStart(6, "0")}`;
    const out = await run("find_calls", directorId, { object: code, phrase: "квадрат" });
    expect(out.items.map((c: { callId: string }) => c.callId)).toEqual([call1Id]);
  });

  it("агент видит только свои звонки: чужой агент по этому объекту не получает ничего", async () => {
    const own = await run("find_calls", surayeId, { object: String(propertyShortId) });
    expect(own.items).toHaveLength(2);
    const foreign = await run("find_calls", otherAgentId, { object: String(propertyShortId) });
    expect(foreign.items).toHaveLength(0);
    const mine = await run("find_calls", otherAgentId, { from: "2026-11-10", to: "2026-11-10" });
    expect(mine.items.map((c: { callId: string }) => c.callId)).toEqual([call3Id]);
  });

  it("в общей группе инструмент не объявляется и отказывает", async () => {
    const plugin = findAssistantToolPlugin("find_calls")!;
    expect(assistantPluginAllowed(plugin, await actor(ropId, "telegram-group"))).toBe(false);
    const out = await run("find_calls", ropId, { object: String(propertyShortId) }, "telegram-group");
    expect(out.error).toBeTruthy();
  });

  it("каждый вызов пишется в журнал обращений (через ядро)", async () => {
    const before = await prisma.aiAssistantAuditLog.count({ where: { agentId: ropId, tool: "find_calls" } });
    await runAuditedTool({ name: "find_calls", args: { object: String(propertyShortId) } } as never, await actor(ropId), {
      channel: "telegram", confirmUi: false, writeBudget: { left: 3 }, question: "пришли запись звонка по объекту",
    });
    await waitFor(async () => (await prisma.aiAssistantAuditLog.count({ where: { agentId: ropId, tool: "find_calls" } })) > before);
  });
});

describe("get_call_transcript", () => {
  it("свой звонок агенту — с пометкой про ИИ; чужому агенту — отказ", async () => {
    const own = await run("get_call_transcript", surayeId, { callId: call1Id });
    expect(own.transcript).toContain("Чанд квадрат");
    expect(own.note).toContain("сделана ИИ");
    const foreign = await run("get_call_transcript", otherAgentId, { callId: call1Id });
    expect(foreign.error).toBeTruthy();
    expect(JSON.stringify(foreign)).not.toContain("квадрат");
  });
});

describe("find_call_fragment: фраза → место в записи", () => {
  it("находит вопрос о площади и ответ продавца в пределах пары секунд от 209–227", async () => {
    const out = await run("find_call_fragment", ropId, { object: String(propertyShortId), phrases: ["сколько квадратов", "105"] });
    expect(out.found).toBe(true);
    const best = out.items[0];
    expect(best.callId).toBe(call1Id);
    expect(Math.abs(best.fromSec - 211)).toBeLessThanOrEqual(2);
    expect(Math.abs(best.toSec - 227)).toBeLessThanOrEqual(2);
    expect(best.time).toBe("3:31–3:47");
    expect(transcribeAudioResult).not.toHaveBeenCalled();
  });

  it("нет такой фразы — честное «не нашла», без выдумки", async () => {
    const out = await run("find_call_fragment", ropId, { callId: call1Id, phrases: ["ипотека"] });
    expect(out.found).toBe(false);
    expect(out.note).toContain("не нашла");
  });

  it("у звонка нет времени фраз — считает по запросу один раз и кэширует", async () => {
    transcribeAudioResult.mockResolvedValue({ text: "[00:05] Агент: Салом, кай нишон медиҳем?\n[00:09] Клиент: Пагоҳ.", failed: false });
    const out = await run("find_call_fragment", ropId, { callId: call2Id, phrases: ["пагоҳ"] });
    expect(out.found).toBe(true);
    expect(out.items[0]).toMatchObject({ fromSec: 9, callId: call2Id });
    expect(transcribeAudioResult).toHaveBeenCalledTimes(1);
    expect((transcribeAudioResult.mock.calls[0][3] as { timestamps?: boolean }).timestamps).toBe(true);
    const cached = await prisma.callTranscriptSegments.findUnique({ where: { interactionId: call2Id } });
    expect(cached?.source).toBe("on_demand");
    await run("find_call_fragment", ropId, { callId: call2Id, phrases: ["пагоҳ"] });
    expect(transcribeAudioResult).toHaveBeenCalledTimes(1);
  });
});

describe("send_call_recording: запись в Telegram", () => {
  it("РОП получает кусок с запасом 10 с до и 5 с после", async () => {
    const out = await run("send_call_recording", ropId, { callId: call1Id, fromSec: 211, toSec: 227 });
    expect(out).toMatchObject({ ok: true });
    expect(cutCallClip).toHaveBeenCalledWith(expect.any(Buffer), "mp3", { startSec: 201, durationSec: 31 });
    expect(sendAudioCard).toHaveBeenCalledTimes(1);
    const [chatId, file, card] = sendAudioCard.mock.calls[0] as [string, Buffer, { caption: string; filename: string }];
    expect(chatId).toBe(`91${runId}2`);
    expect(file.toString()).toBe("ID3-кусок");
    expect(card.caption).toContain("2026-10-15 11:44");
    expect(card.filename).toMatch(/\.mp3$/);
  });

  it("директор получает запись целиком (mp3 как есть, без нарезки)", async () => {
    const out = await run("send_call_recording", directorId, { callId: call1Id });
    expect(out.ok).toBe(true);
    expect(cutCallClip).not.toHaveBeenCalled();
    expect((sendAudioCard.mock.calls[0][0] as string)).toBe(`91${runId}1`);
  });

  it("агенту запись не отдаётся (слушать записи ему закрыто), даже своя", async () => {
    const plugin = findAssistantToolPlugin("send_call_recording")!;
    expect(assistantPluginAllowed(plugin, await actor(surayeId))).toBe(false);
    const out = await run("send_call_recording", surayeId, { callId: call1Id });
    expect(out.error).toBeTruthy();
    expect(sendAudioCard).not.toHaveBeenCalled();
  });

  it("рубильник выключен — запись не уходит", async () => {
    await setSwitch({ shabnamCallRecordsEnabled: false });
    const out = await run("send_call_recording", ropId, { callId: call1Id });
    expect(out.error).toContain("выключена");
    expect(sendAudioCard).not.toHaveBeenCalled();
  });

  it("не привязан Telegram — честная подсказка, файла нет", async () => {
    await prisma.agent.update({ where: { id: directorId }, data: { telegramChatId: null } });
    const out = await run("send_call_recording", directorId, { callId: call1Id }, "crm-private");
    expect(out.error).toContain("Telegram не привязан");
    expect(sendAudioCard).not.toHaveBeenCalled();
    await prisma.agent.update({ where: { id: directorId }, data: { telegramChatId: `91${runId}1` } });
  });
});

describe("explain_property: разбор объекта только по данным", () => {
  it("собирает ожидаемые факты, расхождения и не угадывает причину", async () => {
    const out = await run("explain_property", ropId, { object: String(propertyShortId) });
    const timeline = JSON.stringify(out.timeline);
    // Создание агентом и пост.
    // Хронология по времени: звонок продавцу 15.10 раньше создания карточки 20.10.
    expect(out.timeline[0].what).toContain("Звонок продавцу");
    const created = out.timeline.find((r: { what: string }) => r.what === "Карточка объекта создана");
    expect(created).toMatchObject({ who: SURAYE_NAME, by: "человек" });
    expect(created.at).toContain("2026-10-20");
    expect(timeline).toContain("2026-10-22");
    expect(timeline).toContain("фото-пост (instagram)");
    // Звонок продавцу 15.10 с итогом, звонок 12.11.
    expect(timeline).toContain("2026-10-15 11:44");
    expect(timeline).toContain("78 м²");
    expect(timeline).toContain("800 000");
    expect(timeline).toContain("2026-11-12");
    // Правка РОП 16.11 по Душанбе 11:28, без основания.
    const edit = out.timeline.find((r: { who: string; what: string }) => r.who === ROP_NAME);
    expect(edit.at).toBe("2026-11-16 11:28");
    expect(edit.what).toContain("Площадь: 78 → 105");
    expect(edit.what).toContain("Валюта: USD → TJS");
    expect(edit.what).toContain("Воданасос");
    expect(edit.what).toContain("основание в истории не записано");
    // Расхождения: подпись ≠ карточка, три пометки системы, правка без основания, слова продавца.
    const disc = JSON.stringify(out.discrepancies);
    expect(disc).toContain("в подписи ролика 78");
    expect(disc).toContain("65000");
    expect(disc).toContain("3 раз");
    expect(out.discrepancies.some((d: { mark: string; text: string }) => d.mark === "НЕТ ДАННЫХ" && d.text.includes("основание"))).toBe(true);
    expect(out.discrepancies.some((d: { mark: string }) => d.mark === "ОЦЕНКА")).toBe(true);
    // Не угадывает: «причины нет» и у кого спросить.
    expect(out.cause).toBe("Причины правки в истории нет");
    expect(out.askWho).toEqual([ROP_NAME]);
    expect(out.checkNext.length).toBeLessThanOrEqual(3);
    expect(out.offer).toContain("кусок записи");
    // Системные пометки — «система», не человек.
    expect(out.timeline.filter((r: { by: string; what: string }) => r.by === "система" && r.what.includes("руками"))).toHaveLength(3);
  });

  it("чужой агент разбор объекта не получает; рубильник выключен — отказ", async () => {
    expect((await run("explain_property", otherAgentId, { object: String(propertyShortId) })).error).toBeTruthy();
    await setSwitch({ shabnamExplainPropertyEnabled: false });
    expect((await run("explain_property", ropId, { object: String(propertyShortId) })).error).toContain("выключен");
  });
});
