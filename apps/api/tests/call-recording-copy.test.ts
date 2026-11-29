import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { prisma } from "../src/db.js";
import { loadCallRecording } from "../src/lib/telephony/recordingCopy.js";
import { readRecordingCopy, storeRecordingCopy } from "../src/lib/telephony/recordingCopyStore.js";
import { runCallRecordingBackfill } from "../src/lib/telephony/recordingBackfill.js";

/**
 * Своя копия записи звонка (владелец 29.11.2026): хранится в томе CRM, читается первой, догоняется
 * для старых звонков по рубильнику. Станция подменена глобальным fetch; звук — mp3-байты (ffmpeg не
 * нужен: mp3 хранится как пришёл).
 */

const runId = `${Date.now()}`.slice(-7);
const BASE = "http://pbx.test/recordings";
let root: string;
let agentId: string;
let clientId: string;
const files = new Map<string, Buffer>();
const fetchMock = vi.fn(async (input: string | URL | Request) => {
  const url = typeof input === "string" ? input : input.toString();
  const body = files.get(url);
  return body ? new Response(body, { status: 200 }) : new Response(null, { status: 404 });
});
const mp3 = (tag: string) => Buffer.concat([Buffer.from("ID3"), Buffer.alloc(4_000, tag.charCodeAt(0))]);

async function makeCall(recordingUrl: string | null, createdAt = new Date("2026-10-15T06:44:53Z")) {
  return prisma.interaction.create({
    data: { clientId, agentId, type: "CALL", recordingUrl, createdAt, notes: "Звонок через CRM, разговор 5:22" },
    select: { id: true, createdAt: true, recordingUrl: true },
  });
}

async function setSwitches(data: { callRecordingLocalCopyEnabled?: boolean; callRecordingBackfillEnabled?: boolean }) {
  await prisma.settings.upsert({ where: { id: "singleton" }, create: { id: "singleton", ...data }, update: data });
}

beforeAll(async () => {
  root = await fs.mkdtemp(path.join(os.tmpdir(), "rh-call-copy-"));
  process.env.CALL_RECORDINGS_DIR = root;
  process.env.PBX_RECORDINGS_URL = BASE;
  vi.stubGlobal("fetch", fetchMock);
  const agent = await prisma.agent.create({ data: { fullName: "Агент копий", phone: `+99290${runId}11`, role: "AGENT" } });
  agentId = agent.id;
  const client = await prisma.client.create({
    data: { fullName: `Продавец копий ${runId}`, phone: `+99290${runId}12`, source: "PHONE_CALL" },
  });
  clientId = client.id;
});

beforeEach(async () => {
  files.clear();
  fetchMock.mockClear();
  await setSwitches({ callRecordingLocalCopyEnabled: true, callRecordingBackfillEnabled: false });
});

afterAll(async () => {
  vi.unstubAllGlobals();
  delete process.env.CALL_RECORDINGS_DIR;
  await prisma.interaction.deleteMany({ where: { clientId } });
  await prisma.client.delete({ where: { id: clientId } });
  await prisma.agent.delete({ where: { id: agentId } });
  await setSwitches({ callRecordingLocalCopyEnabled: true, callRecordingBackfillEnabled: false });
  await fs.rm(root, { recursive: true, force: true });
});

describe("своя копия записи звонка", () => {
  it("сохраняет mp3 как есть, в ГГГГ/ММ по Душанбе, и строку в базе", async () => {
    const call = await makeCall("2026/10/15/out-1.mp3");
    const stored = await storeRecordingCopy(call, mp3("a"), "2026/10/15/out-1.mp3");
    expect(stored).toEqual({ storagePath: `2026/10/${call.id}.mp3`, format: "mp3", bytes: 4_003 });
    const onDisk = await fs.readFile(path.join(root, "2026", "10", `${call.id}.mp3`));
    expect(onDisk.equals(mp3("a"))).toBe(true);
    const row = await prisma.callRecordingCopy.findUnique({ where: { interactionId: call.id } });
    expect(row).toMatchObject({ storagePath: `2026/10/${call.id}.mp3`, sourcePath: "2026/10/15/out-1.mp3", bytes: 4_003 });
  });

  it("свежий wav сжимается в mp3 (ffmpeg), чтобы копия весила в разы меньше", async () => {
    const seconds = 3;
    const data = Buffer.alloc(8_000 * 2 * seconds);
    for (let i = 0; i < data.length / 2; i++) data.writeInt16LE(Math.round(8_000 * Math.sin(i / 3)), i * 2);
    const header = Buffer.alloc(44);
    header.write("RIFF", 0); header.writeUInt32LE(36 + data.length, 4); header.write("WAVEfmt ", 8);
    header.writeUInt32LE(16, 16); header.writeUInt16LE(1, 20); header.writeUInt16LE(1, 22); header.writeUInt32LE(8_000, 24);
    header.writeUInt32LE(16_000, 28); header.writeUInt16LE(2, 32); header.writeUInt16LE(16, 34); header.write("data", 36);
    header.writeUInt32LE(data.length, 40);
    const wav = Buffer.concat([header, data]);
    const call = await makeCall("2026/10/15/out-wav.wav");
    const stored = await storeRecordingCopy(call, wav, "2026/10/15/out-wav.wav");
    expect(stored?.format).toBe("mp3");
    expect(stored!.bytes).toBeLessThan(wav.length / 3);
  });

  it("читает свою копию, не ходя на АТС", async () => {
    const call = await makeCall("2026/10/15/out-2.mp3");
    await storeRecordingCopy(call, mp3("b"), "2026/10/15/out-2.mp3");
    const loaded = await loadCallRecording(call);
    expect(loaded.fromCopy).toBe(true);
    expect(loaded.contentType).toBe("audio/mpeg");
    expect(loaded.buffer.equals(mp3("b"))).toBe(true);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("нет копии — берёт с АТС (соседнее расширение), запоминает путь и досохраняет копию", async () => {
    const call = await makeCall("2026/10/15/out-3.wav");
    files.set(`${BASE}/2026/10/15/out-3.mp3`, mp3("c"));
    const loaded = await loadCallRecording(call);
    expect(loaded.fromCopy).toBe(false);
    expect(loaded.stationPath).toBe("2026/10/15/out-3.mp3");
    await vi.waitFor(async () => {
      expect(await prisma.callRecordingCopy.findUnique({ where: { interactionId: call.id } })).toMatchObject({ format: "mp3" });
    });
    expect((await prisma.interaction.findUnique({ where: { id: call.id } }))?.recordingUrl).toBe("2026/10/15/out-3.mp3");
    fetchMock.mockClear();
    expect((await loadCallRecording(call)).fromCopy).toBe(true);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("выключатель «своя копия» выключен — копия не пишется", async () => {
    await setSwitches({ callRecordingLocalCopyEnabled: false });
    const call = await makeCall("2026/10/15/out-4.mp3");
    expect(await storeRecordingCopy(call, mp3("d"), "2026/10/15/out-4.mp3")).toBeNull();
    expect(await prisma.callRecordingCopy.count({ where: { interactionId: call.id } })).toBe(0);
  });

  it("файл копии пропал с диска — строка чистится, звук снова с АТС", async () => {
    const call = await makeCall("2026/10/15/out-5.mp3");
    await storeRecordingCopy(call, mp3("e"), "2026/10/15/out-5.mp3");
    await fs.rm(path.join(root, "2026", "10", `${call.id}.mp3`));
    expect(await readRecordingCopy(call.id)).toBeNull();
    expect((await prisma.callRecordingCopy.findUnique({ where: { interactionId: call.id } }))?.storagePath).toBeNull();
  });
});

describe("догонялка старых записей", () => {
  it("по умолчанию выключена и ничего не качает", async () => {
    const result = await runCallRecordingBackfill({ pauseMs: 0, onlyIds: [] });
    expect(result.skipped).toBe("switch_off");
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("включена — копирует звонки без копии; неудача копится и не повторяется раньше суток", async () => {
    const ok = await makeCall("2026/09/01/out-ok.mp3", new Date("2026-09-01T05:00:00Z"));
    const missing = await makeCall("2026/09/01/out-gone.mp3", new Date("2026-09-01T04:00:00Z"));
    files.set(`${BASE}/2026/09/01/out-ok.mp3`, mp3("f"));
    await setSwitches({ callRecordingBackfillEnabled: true });

    const onlyIds = [ok.id, missing.id];
    const first = await runCallRecordingBackfill({ pauseMs: 0, onlyIds });
    expect(first).toMatchObject({ copied: 1, failed: 1 });
    expect(await prisma.callRecordingCopy.findUnique({ where: { interactionId: ok.id } })).toMatchObject({ format: "mp3" });
    const failed = await prisma.callRecordingCopy.findUnique({ where: { interactionId: missing.id } });
    expect(failed).toMatchObject({ storagePath: null, attempts: 1 });

    // Повтор сразу — ни готовую, ни неудачную (моложе суток) не берёт.
    fetchMock.mockClear();
    const again = await runCallRecordingBackfill({ pauseMs: 0, onlyIds });
    expect(again.copied + again.failed).toBe(0);
    // Через сутки неудачная берётся снова.
    const later = await runCallRecordingBackfill({ pauseMs: 0, onlyIds, now: new Date(Date.now() + 25 * 3_600_000) });
    expect(later.failed).toBe(1);
    expect((await prisma.callRecordingCopy.findUnique({ where: { interactionId: missing.id } }))?.attempts).toBe(2);
  });

  it("копия пропала из тома (storagePath обнулён без отметки неудачи) — догонялка берёт звонок снова", async () => {
    const call = await makeCall("2026/09/02/out-lost.mp3", new Date("2026-09-02T05:00:00Z"));
    await storeRecordingCopy(call, mp3("g"), "2026/09/02/out-lost.mp3");
    await fs.rm(path.join(root, "2026", "09", `${call.id}.mp3`));
    expect(await readRecordingCopy(call.id)).toBeNull();
    const row = await prisma.callRecordingCopy.findUnique({ where: { interactionId: call.id } });
    expect(row).toMatchObject({ storagePath: null, failedAt: null });

    files.set(`${BASE}/2026/09/02/out-lost.mp3`, mp3("g"));
    await setSwitches({ callRecordingBackfillEnabled: true });
    const result = await runCallRecordingBackfill({ pauseMs: 0, onlyIds: [call.id] });
    expect(result.copied).toBe(1);
    expect((await readRecordingCopy(call.id))?.buffer.length).toBeGreaterThan(0);
  });
});
