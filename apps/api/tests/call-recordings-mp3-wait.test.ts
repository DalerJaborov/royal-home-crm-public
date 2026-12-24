import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

/**
 * ЗАПИСЬ РАЗГОВОРА ЗАБИРАЕТСЯ ПОСЛЕ СЖАТИЯ В MP3 (07.12.2026).
 *
 * Свежий WAV (3–10 МБ) по туннелю ARI/AMI занимал его на 25–75 секунд, и зонд
 * станции, и маршрутизация звонков получали таймауты (recordingCompression.ts).
 * Здесь держится поведение:
 *  - свежий WAV отвеченного разговора не качается сразу — ждём mp3 догоняющим
 *    поиском; mp3 появился — берём его; за пределом ожидания — WAV, запись не теряется;
 *  - рубильник выключен — как раньше, WAV сразу;
 *  - недозвон (страховки нет) — как раньше, файл сразу;
 *  - пока в каталоге оба файла (сжатие идёт), берётся целый WAV, а не недописанный mp3;
 *  - со станции качается строго один файл за раз.
 *
 * Подменены внешние границы: HTTP станции (fetch), расшифровка, разбор и
 * журнал ошибок; рубильник — переменной (его чтение из базы проверено отдельно).
 */

let waitMp3 = true;
vi.mock("../src/lib/telephony/recordingCompression.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../src/lib/telephony/recordingCompression.js")>()),
  recordingsWaitMp3On: async () => waitMp3,
}));
vi.mock("../src/ai/transcribe.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../src/ai/transcribe.js")>()),
  isTranscriptionEnabled: async () => true,
  transcribeAudioResult: async () => ({ text: "Здравствуйте, я по поводу квартиры.", failed: false }),
}));
vi.mock("../src/ai/callAnalysis.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../src/ai/callAnalysis.js")>()),
  analyzeCall: vi.fn().mockResolvedValue({ ok: false, reason: "мок" }),
}));
vi.mock("../src/lib/cardSuggestions.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../src/lib/cardSuggestions.js")>()),
  buildSuggestionFromCall: vi.fn().mockResolvedValue({ created: false, reason: "мок" }),
}));
vi.mock("../src/lib/systemError.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../src/lib/systemError.js")>()),
  logSystemError: async () => {},
}));

const { prisma } = await import("../src/db.js");
const {
  ingestCallRecording,
  findRecording,
  fetchRecording,
  resetCallRecordings,
  waitForTranscriptions,
  runRecordingSearchRetryAttempt,
  RECORDING_SEARCH_RETRY_DELAYS_MS,
  RECORDING_SEARCH_RETRY_MAX_ATTEMPTS,
} = await import("../src/lib/telephony/callRecordings.js");
const { MP3_WAIT_LIMIT_MS, recordingsWaitMp3On: realSwitchRead } = await vi.importActual<
  typeof import("../src/lib/telephony/recordingCompression.js")
>("../src/lib/telephony/recordingCompression.js");
const { StationDownloadBusyError } = await import("../src/lib/telephony/stationDownloadSlot.js");
const { recordingGraceMs, RECORDING_GRACE_MP3_MS } = await import("../src/lib/telephony/autoLeadFromCall.js");

const runId = Date.now();
const AGENT_EXT = "1004";
const CLIENT_PHONE = "+992880001007";
const AUDIO = Buffer.concat([Buffer.from("ID3 фальшивая запись"), Buffer.alloc(4096)]);
const CONFIG = { baseUrl: "http://станция.тест:8090", token: "т" };
let agentId = "";
let clientId = "";

/** Имя файла так, как его пишет FreePBX: время — по Душанбе (UTC+5). */
function recordingBase(startedAt: Date): string {
  const local = new Date(startedAt.getTime() + 5 * 3_600_000);
  const p = (n: number) => String(n).padStart(2, "0");
  const stamp = `${local.getUTCFullYear()}${p(local.getUTCMonth() + 1)}${p(local.getUTCDate())}-${p(local.getUTCHours())}${p(local.getUTCMinutes())}${p(local.getUTCSeconds())}`;
  return `out-880001007-${AGENT_EXT}-${stamp}-1786108584.84`;
}
function dayDir(at: Date): string {
  const local = new Date(at.getTime() + 5 * 3_600_000);
  return `${local.getUTCFullYear()}/${String(local.getUTCMonth() + 1).padStart(2, "0")}/${String(local.getUTCDate()).padStart(2, "0")}`;
}

/** Станция: листинг каталога дня + отдача файла. Считает скачивания файлов и их одновременность. */
function stubStation(listing: () => string[], fileDelayMs = 0) {
  const stats = { files: [] as string[], concurrent: 0, maxConcurrent: 0 };
  const fetchMock = vi.fn(async (url: string) => {
    if (String(url).endsWith("/")) {
      // Файл лежит только в папке СВОЕГО дня, как на живой станции: сразу после полуночи поиск смотрит и вчерашнюю папку.
      const inThisDay = (name: string) => {
        const day = /-(20\d{2})(\d{2})(\d{2})-\d{6}-/.exec(name);
        return !day || String(url).endsWith(`/${day[1]}/${day[2]}/${day[3]}/`);
      };
      const html = listing().filter(inThisDay).map((n) => `<a href="${n}">${n}</a>`).join("\n");
      return { ok: true, status: 200, text: async () => html } as unknown as Response;
    }
    stats.files.push(decodeURIComponent(String(url)));
    stats.concurrent += 1;
    stats.maxConcurrent = Math.max(stats.maxConcurrent, stats.concurrent);
    if (fileDelayMs > 0) await new Promise((r) => setTimeout(r, fileDelayMs));
    stats.concurrent -= 1;
    return {
      ok: true,
      status: 200,
      arrayBuffer: async () => AUDIO.buffer.slice(AUDIO.byteOffset, AUDIO.byteOffset + AUDIO.byteLength),
    } as unknown as Response;
  });
  vi.stubGlobal("fetch", fetchMock);
  return stats;
}

async function newInteraction(): Promise<string> {
  const row = await prisma.interaction.create({
    data: { clientId, agentId, type: "CALL", notes: "Звонок через CRM, разговор 1:00" },
  });
  return row.id;
}

const ownSearchJobs = async (interactionId: string) =>
  (
    await prisma.backgroundJob.findMany({
      where: { type: "recording-search-retry", status: "PENDING" },
      select: { payload: true, maxAttempts: true },
      take: 5000,
    })
  ).filter((j) => (j.payload as { interactionId?: string } | null)?.interactionId === interactionId);
const pendingSearchJobs = async (interactionId: string) => (await ownSearchJobs(interactionId)).length;

function retryPayload(interactionId: string, startedAt: Date, durationSec = 60) {
  return {
    interactionId,
    search: { startedAt: startedAt.toISOString(), agentExtension: AGENT_EXT, clientPhone: CLIENT_PHONE, answeredAt: null, direction: "outgoing" as const },
    durationSec,
    mp3Ladder: true,
  };
}

beforeAll(async () => {
  const agent = await prisma.agent.create({
    data: { fullName: `Агент mp3 ${runId}`, phone: `+99293${String(runId).slice(-7)}`, role: "AGENT", passwordHash: "x" },
  });
  agentId = agent.id;
  const client = await prisma.client.create({
    data: { fullName: `Клиент mp3 ${runId}`, phone: `+99294${String(runId).slice(-7)}`, source: "PHONE_CALL", assignedAgentId: agent.id, acceptedAt: new Date() },
  });
  clientId = client.id;
});

beforeEach(() => {
  process.env.PBX_RECORDINGS_URL = CONFIG.baseUrl;
  process.env.PBX_RECORDINGS_TOKEN = CONFIG.token;
  waitMp3 = true;
});

afterEach(async () => {
  vi.unstubAllGlobals();
  await resetCallRecordings();
  await waitForTranscriptions();
  await prisma.interaction.deleteMany({ where: { clientId } });
});

afterAll(async () => {
  await prisma.client.deleteMany({ where: { id: clientId } });
  await prisma.agent.deleteMany({ where: { id: agentId } });
  await prisma.$disconnect();
});

describe("Выбор файла в каталоге: mp3 только когда исходника уже нет", () => {
  const startedAt = new Date("2026-08-07T13:16:24.000Z");
  const base = recordingBase(startedAt);
  const search = { startedAt, agentExtension: AGENT_EXT, clientPhone: CLIENT_PHONE, direction: "outgoing" as const };

  it("в каталоге только mp3 — берётся mp3", async () => {
    stubStation(() => [`${base}.mp3`]);
    expect(await findRecording(search, CONFIG)).toBe(`${dayDir(startedAt)}/${base}.mp3`);
  });

  it("в каталоге и mp3, и WAV (сжатие идёт прямо сейчас) — берётся целый WAV, а не недописанный mp3", async () => {
    stubStation(() => [`${base}.mp3`, `${base}.wav`]);
    expect(await findRecording(search, CONFIG)).toBe(`${dayDir(startedAt)}/${base}.wav`);
  });
});

describe("Свежий отвеченный разговор: ждём mp3, а не качаем WAV", () => {
  it("на станции пока WAV — файл не качается, страховка остаётся, плашка снята, заметка не тронута", async () => {
    const startedAt = new Date(Date.now() - 90_000);
    const base = recordingBase(startedAt);
    const stats = stubStation(() => [`${base}.wav`]);
    const interactionId = await newInteraction();

    const result = await ingestCallRecording({
      interactionId,
      durationSec: 60,
      clientAnswered: true,
      search: { startedAt, agentExtension: AGENT_EXT, clientPhone: CLIENT_PHONE, direction: "outgoing" },
    });

    expect(result).toMatchObject({ ok: false, deferred: true });
    expect(stats.files).toHaveLength(0);
    expect(await pendingSearchJobs(interactionId)).toBe(1);
    // Страховка поставлена новой лесенкой: семь ступеней и метка ожидания mp3.
    const [job] = await ownSearchJobs(interactionId);
    expect(job.maxAttempts).toBe(RECORDING_SEARCH_RETRY_MAX_ATTEMPTS);
    expect((job.payload as { mp3Ladder?: boolean }).mp3Ladder).toBe(true);
    const row = await prisma.interaction.findUnique({ where: { id: interactionId } });
    expect(row?.recordingUrl).toBeNull();
    expect(row?.transcriptionStage).toBeNull();
    // «Запись не найдена на станции» здесь неправда: она найдена и приедет.
    expect(row?.notes).toBe("Звонок через CRM, разговор 1:00");
  }, 40_000);

  it("рубильник выключен — как раньше: WAV качается сразу и сохраняется", async () => {
    waitMp3 = false;
    const startedAt = new Date(Date.now() - 90_000);
    const base = recordingBase(startedAt);
    const stats = stubStation(() => [`${base}.wav`]);
    const interactionId = await newInteraction();

    const result = await ingestCallRecording({
      interactionId,
      durationSec: 60,
      clientAnswered: true,
      search: { startedAt, agentExtension: AGENT_EXT, clientPhone: CLIENT_PHONE, direction: "outgoing" },
    });

    expect(result.ok).toBe(true);
    expect(stats.files).toHaveLength(1);
    expect(stats.files[0]).toMatch(/\.wav$/);
    expect((await prisma.interaction.findUnique({ where: { id: interactionId } }))?.recordingUrl).toBe(`${dayDir(startedAt)}/${base}.wav`);
  }, 40_000);

  it("недозвон (страховки нет) — файл забирается сразу, как раньше: откладывать некому", async () => {
    const startedAt = new Date(Date.now() - 90_000);
    const base = recordingBase(startedAt);
    const stats = stubStation(() => [`${base}.wav`]);
    const interactionId = await newInteraction();

    const result = await ingestCallRecording({
      interactionId,
      clientAnswered: false,
      search: { startedAt, agentExtension: AGENT_EXT, clientPhone: CLIENT_PHONE, direction: "outgoing" },
    });

    expect(result.deferred).toBeUndefined();
    expect(stats.files).toHaveLength(1);
  }, 40_000);

  it("догоняющий поиск: пока WAV — ждёт (бросок на следующую ступень), mp3 появился — сохраняет mp3", async () => {
    const startedAt = new Date(Date.now() - 6 * 60_000);
    const base = recordingBase(startedAt);
    let listing = [`${base}.wav`];
    const stats = stubStation(() => listing);
    const interactionId = await newInteraction();

    await expect(runRecordingSearchRetryAttempt(retryPayload(interactionId, startedAt))).rejects.toThrow(/ждём mp3/);
    expect(stats.files).toHaveLength(0);

    // Сжатие идёт: оба файла — всё ещё ждём (mp3 может быть недописан).
    listing = [`${base}.mp3`, `${base}.wav`];
    await expect(runRecordingSearchRetryAttempt(retryPayload(interactionId, startedAt))).rejects.toThrow(/ждём mp3/);
    expect(stats.files).toHaveLength(0);

    listing = [`${base}.mp3`];
    await runRecordingSearchRetryAttempt(retryPayload(interactionId, startedAt));
    expect(stats.files).toHaveLength(1);
    expect(stats.files[0]).toMatch(/\.mp3$/);
    expect((await prisma.interaction.findUnique({ where: { id: interactionId } }))?.recordingUrl).toBe(`${dayDir(startedAt)}/${base}.mp3`);
  }, 40_000);

  it("задание, поставленное до выката (без метки лесенки, предел 3 попытки), mp3 не ждёт — забирает WAV, как раньше", async () => {
    const startedAt = new Date(Date.now() - 6 * 60_000);
    const base = recordingBase(startedAt);
    const stats = stubStation(() => [`${base}.wav`]);
    const interactionId = await newInteraction();

    const { mp3Ladder, ...legacy } = retryPayload(interactionId, startedAt);
    expect(mp3Ladder).toBe(true);
    await runRecordingSearchRetryAttempt(legacy);
    expect(stats.files).toHaveLength(1);
    expect(stats.files[0]).toMatch(/\.wav$/);
  }, 40_000);

  it("mp3 так и не появился за предел ожидания — берётся WAV: запись не теряется", async () => {
    const startedAt = new Date(Date.now() - MP3_WAIT_LIMIT_MS - 2 * 60_000);
    const base = recordingBase(startedAt);
    const stats = stubStation(() => [`${base}.wav`]);
    const interactionId = await newInteraction();

    await runRecordingSearchRetryAttempt(retryPayload(interactionId, startedAt));
    expect(stats.files).toHaveLength(1);
    expect(stats.files[0]).toMatch(/\.wav$/);
    expect((await prisma.interaction.findUnique({ where: { id: interactionId } }))?.recordingUrl).toBe(`${dayDir(startedAt)}/${base}.wav`);
  }, 40_000);

  it("лесенка догоняющего поиска доходит до попытки ПОСЛЕ предела ожидания и оставляет ещё одну", () => {
    expect(RECORDING_SEARCH_RETRY_MAX_ATTEMPTS).toBe(RECORDING_SEARCH_RETRY_DELAYS_MS.length);
    const at: number[] = [];
    let sum = 0;
    for (const delay of RECORDING_SEARCH_RETRY_DELAYS_MS) {
      sum += delay;
      at.push(sum);
    }
    const firstAfterLimit = at.findIndex((t) => t > MP3_WAIT_LIMIT_MS);
    expect(firstAfterLimit).toBeGreaterThan(-1);
    expect(firstAfterLimit).toBeLessThan(at.length - 1);
    // Ожидание mp3 не дольше 5 минут между проверками: cron сжатия раз в 15 минут.
    for (let i = 1; i <= firstAfterLimit; i++) expect(RECORDING_SEARCH_RETRY_DELAYS_MS[i]).toBeLessThanOrEqual(5 * 60_000);
  });
});

describe("Со станции качается один файл за раз", () => {
  it("два скачивания одновременно идут по очереди, оба доезжают", async () => {
    const stats = stubStation(() => [], 300);
    const [a, b] = await Promise.all([
      fetchRecording("2026/08/07/a.mp3", CONFIG),
      fetchRecording("2026/08/07/b.mp3", CONFIG),
    ]);
    expect(a.path).toBe("2026/08/07/a.mp3");
    expect(b.path).toBe("2026/08/07/b.mp3");
    expect(stats.maxConcurrent).toBe(1);
  }, 20_000);

  it("ожидание очереди входит в срок: не дождался — отказ «занято», а не вечное ожидание", async () => {
    stubStation(() => [], 1_500);
    const first = fetchRecording("2026/08/07/long.mp3", CONFIG);
    await new Promise((r) => setTimeout(r, 50));
    await expect(fetchRecording("2026/08/07/short.mp3", CONFIG, 300)).rejects.toBeInstanceOf(StationDownloadBusyError);
    await expect(first).resolves.toMatchObject({ path: "2026/08/07/long.mp3" });
  }, 20_000);
});

describe("Рубильник и соседние ожидания", () => {
  it("рубильник читается из Настроек; по умолчанию ВКЛ", async () => {
    const row = await prisma.settings.findUnique({ where: { id: "singleton" }, select: { recordingsWaitMp3Enabled: true } });
    expect(await realSwitchRead()).toBe(row ? row.recordingsWaitMp3Enabled : true);
  });

  it("крон заявок по входящим ждёт запись дольше, пока включено ожидание mp3", async () => {
    expect(RECORDING_GRACE_MP3_MS).toBeGreaterThan(MP3_WAIT_LIMIT_MS);
    waitMp3 = true;
    expect(await recordingGraceMs()).toBe(RECORDING_GRACE_MP3_MS);
    waitMp3 = false;
    expect(await recordingGraceMs()).toBe(12 * 60_000);
  });
});
