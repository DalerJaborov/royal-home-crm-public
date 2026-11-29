import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

/**
 * РЕВЬЮ PR #551: платный разбор старых звонков по времени и границы куска записи.
 *  6. ensureTranscriptSegments — дневной предел (на сотрудника и общий, Settings) и отмена вопроса (AbortSignal).
 *  4. Разбор по запросу работает при выключенном «времени фраз в расшифровке», но только под рубильником
 *     отправки записей; текст расшифровки в карточке он не меняет.
 *  7. Время фразы не выходит за длину записи; кусок за концом файла — понятный ответ, а не сбой в журнале.
 * Поставщик расшифровки, звук, нарезка и Telegram подменены.
 */
const { sendAudioCard, loadCallRecording, cutCallClip, transcribeAudioResult } = vi.hoisted(() => ({
  sendAudioCard: vi.fn(async (..._args: unknown[]) => ({ message_id: 7 })),
  loadCallRecording: vi.fn(async (..._args: unknown[]) => ({ buffer: Buffer.from("ID3-запись"), contentType: "audio/mpeg", ext: "mp3", fromCopy: true })),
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
const { findAssistantToolPlugin } = await import("../src/ai/assistant/tools/index.js");
const { runAssistantToolPlugin } = await import("../src/ai/assistant/tools/run.js");
const { ensureTranscriptSegments } = await import("../src/lib/telephony/callSegmentsOnDemand.js");
const { ClipOutOfRangeError } = await import("../src/lib/telephony/callClip.js");
const { deleteAgentsWithTraces } = await import("./helpers/cleanupAgents.js");

const runId = `${Date.now()}`.slice(-6);
const agentIds: string[] = [];
let directorId: string, ropId: string, clientId: string;
const callIds: string[] = [];
const ORIGINAL_TRANSCRIPT = "Агент: Салом.\nКлиент: Квадрат 90.";

async function run(tool: string, id: string, args: Record<string, unknown>) {
  const access = (await loadAgentAccess(id))!;
  const plugin = findAssistantToolPlugin(tool)!;
  return (await runAssistantToolPlugin(plugin, args, actorFromAccess(id, access, "telegram-private"), { channel: "telegram" })) as Record<string, any>;
}
async function settings(data: Record<string, unknown>) {
  await prisma.settings.upsert({ where: { id: "singleton" }, create: { id: "singleton", ...data }, update: data });
}
async function oldCall(i: number, durationSec: number | null = 60) {
  const row = await prisma.interaction.create({
    data: {
      clientId, agentId: ropId, type: "CALL", notes: "Звонок через CRM", createdAt: new Date(`2026-11-0${i}T08:00:00Z`),
      recordingUrl: `2026/11/0${i}/out-limits-${runId}-${i}.mp3`, recordingDurationSec: durationSec, transcript: ORIGINAL_TRANSCRIPT,
    },
  });
  callIds.push(row.id);
  return row.id;
}

beforeAll(async () => {
  const mk = async (fullName: string, role: string, extra: Record<string, unknown> = {}) => {
    const row = await prisma.agent.create({
      data: { fullName, phone: `+99295${runId}${agentIds.length}`, role: role as never, passwordHash: "x", ...extra },
    });
    agentIds.push(row.id);
    return row.id;
  };
  directorId = await mk(`Директор пределов ${runId}`, "DIRECTOR", { telegramChatId: `92${runId}1` });
  ropId = await mk(`РОП пределов ${runId}`, "HEAD_OF_SALES", { telegramChatId: `92${runId}2` });
  clientId = (await prisma.client.create({
    data: {
      fullName: `Продавец пределов ${runId}`, phone: `+99293${runId}01`, source: "PHONE_CALL", kind: "SELLER", status: "NEW",
      assignedAgentId: ropId, assignedAt: new Date("2026-10-15T05:00:00Z"), acceptedAt: new Date("2026-10-15T05:10:00Z"),
    },
  })).id;
});

beforeEach(async () => {
  transcribeAudioResult.mockReset();
  transcribeAudioResult.mockResolvedValue({ text: "[00:03] Агент: Салом.\n[00:07] Клиент: Квадрат 90.", failed: false });
  cutCallClip.mockReset();
  cutCallClip.mockResolvedValue(Buffer.from("ID3-кусок"));
  sendAudioCard.mockClear();
  await prisma.callSegmentsRequest.deleteMany({ where: { agentId: { in: agentIds } } });
  await prisma.callTranscriptSegments.deleteMany({ where: { interactionId: { in: callIds } } });
  await settings({
    shabnamCallRecordsEnabled: true, callTranscriptTimestampsEnabled: false,
    callSegmentsDailyPerAgent: 10, callSegmentsDailyTotal: 100,
  });
});

afterAll(async () => {
  await prisma.callSegmentsRequest.deleteMany({ where: { agentId: { in: agentIds } } });
  await prisma.aiAssistantAuditLog.deleteMany({ where: { agentId: { in: agentIds } } });
  await prisma.interaction.deleteMany({ where: { clientId } });
  await prisma.client.deleteMany({ where: { id: clientId } });
  await deleteAgentsWithTraces(agentIds);
  await settings({ shabnamCallRecordsEnabled: true, callSegmentsDailyPerAgent: 10, callSegmentsDailyTotal: 100 });
});

describe("разбор старого звонка по времени — по запросу", () => {
  it("работает при выключенном «времени фраз в расшифровке» и не меняет текст в карточке", async () => {
    const id = await oldCall(1);
    const out = await run("find_call_fragment", directorId, { callId: id, phrases: ["квадрат"] });
    expect(out.found).toBe(true);
    expect(out.items[0]).toMatchObject({ fromSec: 7 });
    expect(transcribeAudioResult).toHaveBeenCalledTimes(1);
    const row = await prisma.interaction.findUnique({ where: { id }, select: { transcript: true } });
    expect(row?.transcript).toBe(ORIGINAL_TRANSCRIPT);
  });

  it("рубильник отправки записей выключен — платного разбора нет, честная пометка", async () => {
    await settings({ shabnamCallRecordsEnabled: false });
    const id = await oldCall(2);
    const out = await run("find_call_fragment", directorId, { callId: id, phrases: ["квадрат"] });
    expect(out.found).toBe(false);
    expect(out.switchOff).toContain("выключен");
    expect(transcribeAudioResult).not.toHaveBeenCalled();
  });
});

describe("дневной предел платного разбора", () => {
  it("на сотрудника: второй старый звонок за день — понятный отказ, второго платного запроса нет", async () => {
    await settings({ callSegmentsDailyPerAgent: 1 });
    const a = await oldCall(3);
    const b = await oldCall(4);
    expect((await run("find_call_fragment", directorId, { callId: a, phrases: ["квадрат"] })).found).toBe(true);
    const second = await run("find_call_fragment", directorId, { callId: b, phrases: ["квадрат"] });
    expect(second.found).toBe(false);
    expect(second.limit).toContain("ваш предел");
    expect(transcribeAudioResult).toHaveBeenCalledTimes(1);
    // Готовое время из кэша предел не тратит.
    expect((await run("find_call_fragment", directorId, { callId: a, phrases: ["квадрат"] })).found).toBe(true);
    // У другого сотрудника — свой счёт.
    expect((await run("find_call_fragment", ropId, { callId: b, phrases: ["квадрат"] })).found).toBe(true);
    expect(transcribeAudioResult).toHaveBeenCalledTimes(2);
  });

  it("общий предел на компанию", async () => {
    await settings({ callSegmentsDailyTotal: 0 });
    const id = await oldCall(5);
    const outcome = await ensureTranscriptSegments(id, { agentId: directorId });
    expect(outcome).toMatchObject({ ok: false, limit: true });
    expect(!outcome.ok && outcome.reason).toContain("общий предел");
    expect(transcribeAudioResult).not.toHaveBeenCalled();
  });

  it("отменённый вопрос не начинает платный запрос и не тратит предел", async () => {
    const id = await oldCall(6);
    const controller = new AbortController();
    controller.abort();
    const outcome = await ensureTranscriptSegments(id, { agentId: directorId, signal: controller.signal });
    expect(outcome.ok).toBe(false);
    expect(transcribeAudioResult).not.toHaveBeenCalled();
    expect(await prisma.callSegmentsRequest.count({ where: { agentId: directorId } })).toBe(0);
  });
});

describe("границы куска записи", () => {
  it("фраза с отметкой за концом записи не отдаётся, конец фразы — не дальше длины записи", async () => {
    const id = await oldCall(7, 20);
    await prisma.callTranscriptSegments.create({
      data: {
        interactionId: id, source: "ingest",
        segments: [
          { start: 15, end: 40, speaker: "Клиент", text: "Квадрат 90." },
          { start: 30, end: 35, speaker: "Клиент", text: "Квадрат 95." },
        ],
      },
    });
    const out = await run("find_call_fragment", directorId, { callId: id, phrases: ["квадрат"] });
    expect(out.items).toHaveLength(1);
    expect(out.items[0]).toMatchObject({ fromSec: 15, toSec: 20 });
  });

  it("кусок с началом за концом записи — понятный ответ с длиной записи", async () => {
    const id = await oldCall(8, 20);
    const out = await run("send_call_recording", directorId, { callId: id, fromSec: 45, toSec: 50 });
    expect(out.error).toContain("Запись длится 0:20");
    expect(sendAudioCard).not.toHaveBeenCalled();
  });

  it("длина записи неизвестна, кусок вышел пустым — понятный ответ, журнал ошибок не трогается", async () => {
    const id = await oldCall(9, null);
    cutCallClip.mockRejectedValue(new ClipOutOfRangeError());
    const before = await prisma.errorLog.count({ where: { message: { contains: "Кусок записи звонка не вырезан" } } });
    const out = await run("send_call_recording", directorId, { callId: id, fromSec: 4000, toSec: 4010 });
    expect(out.error).toContain("нет такого места");
    expect(await prisma.errorLog.count({ where: { message: { contains: "Кусок записи звонка не вырезан" } } })).toBe(before);
  });
});
