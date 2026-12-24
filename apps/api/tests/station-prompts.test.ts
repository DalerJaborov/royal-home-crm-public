import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import fs from "node:fs";

/**
 * Постоянные фразы станции (19.12.2026, автодозвон «сначала клиент», ревью PR #626, п.4): свой звук «нажмите
 * один» вместо английского press-1 и записанная фраза клиенту. Готово — только когда станция скачала текущую
 * версию файла; иначе автодозвон идёт «сначала агент». Синтез подменён.
 */
const synth = vi.hoisted(() => ({ calls: [] as { parts: string[]; language: string; fileName: string }[], skipped: 0 }));
vi.mock("../src/lib/telephony/whisperClips.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../src/lib/telephony/whisperClips.js")>()),
  assembleWhisper: async (parts: string[], o: { language: string; fileName: string }) => {
    synth.calls.push({ parts, language: o.language, fileName: o.fileName });
    const { whisperFilePath } = await import("../src/lib/telephony/whisperAudio.js");
    fs.mkdirSync((await import("node:path")).dirname(whisperFilePath(o.fileName, "wav")), { recursive: true });
    fs.writeFileSync(whisperFilePath(o.fileName, "wav"), Buffer.from("RIFF-test"));
    return { durationMs: 2500, synthesized: 1, skipped: synth.skipped };
  },
}));

const { default: request } = await import("supertest");
const { app } = await import("../src/app.js");
const { prisma } = await import("../src/db.js");
const { encryptSecret } = await import("../src/crypto.js");
const { whisperFilePath } = await import("../src/lib/telephony/whisperAudio.js");
const sp = await import("../src/lib/telephony/stationPrompts.js");
const { REDIAL_PRESS_TG, REDIAL_MISSED_RU } = await import("../src/lib/telephony/redialConnect.js");

const token = `test-station-prompt-${Date.now()}`;
const station = (path: string) => request(app).get(`/api/v1/telephony/whisper${path}`).set("x-whisper-token", token);

beforeAll(async () => {
  await prisma.settings.upsert({
    where: { id: "singleton" },
    create: { id: "singleton", callWhisperStationToken: encryptSecret(token) },
    update: { callWhisperStationToken: encryptSecret(token) },
  });
});

beforeEach(async () => {
  synth.calls = [];
  synth.skipped = 0;
  await prisma.stationPrompt.deleteMany({});
  for (const key of sp.STATION_PROMPT_KEYS) fs.rmSync(whisperFilePath(sp.stationPromptFileName(key), "wav"), { force: true });
});

afterAll(async () => {
  await prisma.errorLog.deleteMany({ where: { source: "telephony", message: { startsWith: "Фраза станции" } } });
  await prisma.stationPrompt.deleteMany({});
  for (const key of sp.STATION_PROMPT_KEYS) fs.rmSync(whisperFilePath(sp.stationPromptFileName(key), "wav"), { force: true });
  await prisma.settings.update({ where: { id: "singleton" }, data: { callWhisperStationToken: null } });
  await prisma.$disconnect();
});

describe("озвучка фраз станции", () => {
  it("все фразы (четыре «сначала клиент» и две «нажмите один» агенту, 24.12), каждая на своём языке, имена в формате подсказок; второй проход синтез не зовёт", async () => {
    expect(await sp.syncStationPrompts()).toEqual({ rendered: sp.STATION_PROMPT_KEYS.length, failed: 0 });
    expect(sp.STATION_PROMPT_KEYS).toHaveLength(6);
    expect(synth.calls).toHaveLength(6);
    expect(synth.calls).toContainEqual({ parts: [REDIAL_PRESS_TG], language: "tg", fileName: sp.stationPromptFileName("redial-press:tg") });
    expect(synth.calls).toContainEqual({ parts: [REDIAL_MISSED_RU], language: "ru", fileName: sp.stationPromptFileName("redial-missed:ru") });
    for (const key of sp.STATION_PROMPT_KEYS) expect(sp.stationPromptFileName(key)).toMatch(/^rh[0-9a-f]{16}$/);
    expect(await sp.syncStationPrompts()).toEqual({ rendered: 0, failed: 0 });
    expect(synth.calls).toHaveLength(6);
  });
  it("фраза с цифрами не озвучивается: «нажмите один» словами (правило озвучки)", () => {
    for (const text of [REDIAL_PRESS_TG, REDIAL_MISSED_RU]) expect(text).not.toMatch(/\d/);
  });
  it("синтез прочитал не всё — фраза не считается готовой", async () => {
    synth.skipped = 1;
    const quiet = vi.spyOn(console, "error").mockImplementation(() => {});
    expect((await sp.syncStationPrompts()).failed).toBe(sp.STATION_PROMPT_KEYS.length);
    quiet.mockRestore();
    expect(await prisma.stationPrompt.count()).toBe(0);
  });
});

describe("станция забирает фразы манифестом и тем отмечает готовность", () => {
  it("фразы в манифесте; пока станция их не скачала — «сначала агент» (null)", async () => {
    await sp.syncStationPrompts();
    const manifest = await station("/manifest");
    expect(manifest.status).toBe(200);
    for (const key of sp.STATION_PROMPT_KEYS) {
      expect(manifest.text).toContain(`${sp.stationPromptFileName(key)} ${sp.stationPromptDigest(key)}`);
    }
    expect(await sp.redialPromptFiles("ru")).toBeNull();
  });
  it("станция скачала нужные три — готово; «нажмите один» на языке агента", async () => {
    await sp.syncStationPrompts();
    for (const key of ["redial-press:tg", "redial-missed:tg", "redial-missed:ru"] as const) {
      const res = await station(`/file/${sp.stationPromptFileName(key)}`);
      expect(res.status).toBe(200);
    }
    await vi.waitFor(async () => expect(await sp.redialPromptFiles("tg")).not.toBeNull());
    expect(await sp.redialPromptFiles("tg")).toEqual({
      press: sp.stationPromptFileName("redial-press:tg"),
      missedTg: sp.stationPromptFileName("redial-missed:tg"),
      missedRu: sp.stationPromptFileName("redial-missed:ru"),
    });
    // Русскоязычному агенту нужен свой файл — станция его ещё не брала.
    expect(await sp.redialPromptFiles("ru")).toBeNull();
    // «Не играть мне подсказки» — «нажмите один» всё равно нужен: на языке агентства (ru).
    expect(sp.agentPromptLanguage("off")).toBe("ru");
  });
  it("текст фразы поменяли — старая скачанная версия не считается готовой", async () => {
    await sp.syncStationPrompts();
    for (const key of ["redial-press:ru", "redial-missed:tg", "redial-missed:ru"] as const) {
      await station(`/file/${sp.stationPromptFileName(key)}`);
    }
    await vi.waitFor(async () => expect(await sp.redialPromptFiles("ru")).not.toBeNull());
    await prisma.stationPrompt.update({ where: { key: "redial-press:ru" }, data: { digest: "old", stationDigest: "old" } });
    expect(await sp.redialPromptFiles("ru")).toBeNull();
  });
  it("без токена станции файл не отдаётся", async () => {
    await sp.syncStationPrompts();
    const res = await request(app).get(`/api/v1/telephony/whisper/file/${sp.stationPromptFileName("redial-press:ru")}`);
    expect(res.status).toBe(404);
  });
});
