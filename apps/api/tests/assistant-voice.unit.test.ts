import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
let testCacheRoot: string;
const audioFixture = Buffer.from("OggS0000000000000000000000000000OpusHead00000000");
import { afterEach, beforeEach, expect, it, vi } from "vitest";
const { logError } = vi.hoisted(() => ({ logError: vi.fn() }));
vi.mock("../src/lib/systemError.js", async (importOriginal) => ({ ...(await importOriginal<typeof import("../src/lib/systemError.js")>()), logSystemError: logError }));
const { query, settings, savedVoice, sendVoice, sendVoiceId, chatAction, fetchMock } = vi.hoisted(() => ({ query: vi.fn(), settings: vi.fn(), savedVoice: vi.fn(), sendVoice: vi.fn(), sendVoiceId: vi.fn(), chatAction: vi.fn(), fetchMock: vi.fn() }));
vi.mock("../src/db.js", () => ({ prisma: { $disconnect: vi.fn(), $queryRaw: query, settings: { findUnique: settings }, assistantVoiceConfig: { findUnique: savedVoice } } }));
// «Живой голос Шабнам» (29.11.2026): прежние тесты держат рубильник ВЫКЛ — это и есть проверка «ВЫКЛ = прежний голос».
const warmVoice = vi.hoisted(() => ({ on: false, ambient: false, ambientRu: false }));
const { mixAmbient } = vi.hoisted(() => ({ mixAmbient: vi.fn() }));
vi.mock("../src/telegram/assistantVoiceAmbience.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../src/telegram/assistantVoiceAmbience.js")>()),
  mixAmbientVoice: mixAmbient,
}));
vi.mock("../src/lib/automationSwitches.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../src/lib/automationSwitches.js")>()),
  automationSwitchOn: async (key: string) => key === "shabnamWarmVoiceEnabled" ? warmVoice.on : key === "shabnamAmbientVoiceEnabled" ? warmVoice.ambient : key === "shabnamAmbientVoiceRuEnabled" ? warmVoice.ambientRu : true,
}));
vi.mock("../src/ai/liveVoiceProvider.js", () => ({ resolveElevenLabsKey: (key: string) => key }));
vi.mock("../src/lib/audioTranscode.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../src/lib/audioTranscode.js")>()),
  adjustTelegramVoiceTempo: async () => null,
}));
vi.mock("../src/ai/assistant/mediaProbe.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../src/ai/assistant/mediaProbe.js")>()),
  inspectAssistantMedia: async () => undefined,
}));
vi.mock("../src/telegram/api.js", () => ({ sendChatAction: chatAction, sendVoiceFile: sendVoice, sendAssistantVoiceId: sendVoiceId, TelegramApiError: class extends Error { constructor(public errorCode: number, _method: string, text: string) { super(text); } } }));
import { sendAssistantVoiceReply, speechTextFromReply } from "../src/telegram/assistantVoice.js";
import { recognizeShortAssistantVoice } from "../src/telegram/assistantScribe.js";
import { directAssistantVoice } from "../src/telegram/assistantVoiceDirection.js";
import { TelegramApiError } from "../src/telegram/api.js";
import { assistantVoiceCacheKey, readAssistantVoiceCache, writeAssistantVoiceCache } from "../src/telegram/assistantVoiceCache.js";
import { ASSISTANT_TTS_DAILY_CHARS_DEFAULT, claimAssistantTtsChars } from "../src/telegram/assistantVoiceBudget.js";
import { assistantElevenLabsPaused, noteAssistantElevenLabsFailure } from "../src/telegram/assistantElevenLabsAvailability.js";
import { encryptSecret } from "../src/crypto.js";
import { ASSISTANT_GROUP_GREETING } from "../src/telegram/assistantGroupPhrases.js";
beforeEach(async () => {
  warmVoice.on = false;
  warmVoice.ambient = false;
  warmVoice.ambientRu = false;
  mixAmbient.mockReset().mockImplementation(async ({ main }: { main: Buffer }) => main);
  testCacheRoot = await fs.mkdtemp(path.join(os.tmpdir(), "assistant-voice-test-"));
  vi.stubEnv("PRIVATE_UPLOADS_DIR", testCacheRoot);
  sendVoiceId.mockReset().mockResolvedValue({});
  vi.clearAllMocks();
  query.mockReset().mockResolvedValue([{ count: 20 }]);
  settings.mockReset().mockResolvedValue({ elevenLabsApiKey: 'test-key' });
  savedVoice.mockReset().mockResolvedValue(null);
  sendVoice.mockReset().mockResolvedValue({});
  fetchMock.mockReset().mockResolvedValue({ ok: true, arrayBuffer: async () => Uint8Array.from(audioFixture).buffer });
  vi.stubGlobal('fetch', fetchMock);
  vi.stubEnv('ELEVENLABS_API_KEY', 'test-key');
  vi.stubEnv('ASSISTANT_TTS_VOICE_ID', 'test-voice');
  vi.stubEnv('ASSISTANT_TTS_VOICE_ID_TG', '');
  vi.stubEnv('ASSISTANT_TTS_DICTIONARY_ID_RU', '');
  vi.stubEnv('ASSISTANT_TTS_DICTIONARY_VERSION_RU', '');
  vi.stubEnv('ASSISTANT_TTS_DICTIONARY_ID_TG', '');
  vi.stubEnv('ASSISTANT_TTS_DICTIONARY_VERSION_TG', '');
  vi.stubEnv('TELEGRAM_BOT_TOKEN', 'test-bot');
  vi.stubEnv('ASSISTANT_TTS_DAILY_CHARS', '8000');
});
it('successful Turbo synthesis charges before fetch and sends audio', async () => {
  expect(await sendAssistantVoiceReply('test', 'Готово.')).toBe(true);
  expect(fetchMock.mock.calls[0][0]).toBe('https://api.elevenlabs.io/v1/text-to-speech/test-voice?output_format=opus_48000_64');
  expect(JSON.parse(fetchMock.mock.calls[0][1].body)).toMatchObject({
    text: 'Готово.', model_id: 'eleven_v4_turbo', language_code: 'ru', apply_text_normalization: 'on',
    voice_settings: { stability: 0.45, similarity_boost: 0.75 },
  });
  expect(query.mock.invocationCallOrder[0]).toBeLessThan(fetchMock.mock.invocationCallOrder[0]);
  expect(sendVoice).toHaveBeenCalledTimes(1);
  expect(chatAction.mock.calls).toEqual([
    ["test", undefined, "record_voice"],
    ["test", undefined, "upload_voice"],
  ]);
  expect(chatAction.mock.invocationCallOrder[1]).toBeLessThan(sendVoice.mock.invocationCallOrder[0]);
});
it("synthesizes markerless Russian from a trusted explicit conversation hint", async () => {
  const phrase = "Сначала проверь карточку.";
  expect(await sendAssistantVoiceReply("test", phrase, 23, "ru", 41)).toBe(true);
  expect(JSON.parse(fetchMock.mock.calls[0][1].body).text).toBe(phrase);
  expect(sendVoice).toHaveBeenCalledExactlyOnceWith("test", expect.any(Buffer), 23, undefined, 41);
});
it.each(["budget", "synthesis", "telegram_delivery"] as const)("logs the failed voice stage %s without private errors", async stage => {
  const privateError = new Error("private-token-and-response");
  if (stage === "budget") query.mockRejectedValue(privateError);
  else if (stage === "synthesis") fetchMock.mockRejectedValue(privateError);
  else sendVoice.mockRejectedValue(privateError);
  const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
  try {
    expect(await sendAssistantVoiceReply("test", "Готово.")).toBe(false);
    expect(warn).toHaveBeenCalledWith("[telegram:assistant:voice] voice failed", { stage });
    expect(JSON.stringify(warn.mock.calls)).not.toContain(privateError.message);
  } finally {
    warn.mockRestore();
  }
});
it('budget exhausted prevents synthesis', async () => { query.mockResolvedValue([]); expect(await sendAssistantVoiceReply('test', 'Готово.')).toBe(false); expect(fetchMock).not.toHaveBeenCalled(); });
it.each(["ru", "tg"] as const)("caches the neutral %s group greeting and charges only its first synthesis", async language => {
  vi.stubEnv("ASSISTANT_TTS_VOICE_ID_TG", "test-tajik-voice");
  sendVoice.mockResolvedValue({ voice: { file_id: "test-greeting-file" } });
  const greeting = ASSISTANT_GROUP_GREETING[language];
  expect(await sendAssistantVoiceReply("test-group-one", greeting)).toBe(true);
  expect(await sendAssistantVoiceReply("test-group-two", greeting)).toBe(true);
  expect(fetchMock).toHaveBeenCalledOnce(); expect(query).toHaveBeenCalledOnce();
  expect(JSON.parse(fetchMock.mock.calls[0][1].body).language_code).toBe(language);
  expect(sendVoiceId).toHaveBeenCalledWith("test-group-two", "test-greeting-file", undefined);
});
it("an exhausted budget leaves the new greeting unsynthesized for text fallback", async () => {
  query.mockResolvedValue([]);
  expect(await sendAssistantVoiceReply("test-group", ASSISTANT_GROUP_GREETING.ru)).toBe(false);
  expect(fetchMock).not.toHaveBeenCalled(); expect(sendVoice).not.toHaveBeenCalled();
});
it('budget failure fails closed', async () => { query.mockRejectedValue(new Error('unavailable')); expect(await sendAssistantVoiceReply('test', 'Готово.')).toBe(false); expect(fetchMock).not.toHaveBeenCalled(); });
it('Tajik rejects before budget', async () => { expect(await sendAssistantVoiceReply('test', 'Салом, ман ёфтам.')).toBe(false); expect(query).not.toHaveBeenCalled(); expect(fetchMock).not.toHaveBeenCalled(); });
it('missing voice avoids spending', async () => { vi.stubEnv('ASSISTANT_TTS_VOICE_ID', ''); expect(await sendAssistantVoiceReply('test', 'Готово.')).toBe(false); expect(query).not.toHaveBeenCalled(); });
it('missing key avoids spending', async () => { vi.stubEnv('ELEVENLABS_API_KEY', ''); settings.mockResolvedValue(null); expect(await sendAssistantVoiceReply('test', 'Готово.')).toBe(false); expect(query).not.toHaveBeenCalled(); });
it.each([429, 500])('HTTP %s leaves fallback', async (status) => {
  vi.stubEnv("ELEVENLABS_API_KEY", `test-http-${status}`);
  fetchMock.mockResolvedValue({ ok: false, status });
  expect(await sendAssistantVoiceReply('test', 'Готово.')).toBe(false);
  expect(sendVoice).not.toHaveBeenCalled(); expect(fetchMock).toHaveBeenCalledTimes(1);
});
it("skips new requests and budget claims after a confirmed ElevenLabs quota error", async () => {
  vi.stubEnv("ELEVENLABS_API_KEY", "test-quota-account");
  fetchMock.mockResolvedValueOnce(new Response(JSON.stringify({ detail: { status: "quota_exceeded" } }), { status: 401 }));
  expect(await sendAssistantVoiceReply("test", "Готово.")).toBe(false);
  expect(await sendAssistantVoiceReply("test", "Всё получилось.")).toBe(false);
  expect(fetchMock).toHaveBeenCalledOnce();
  expect(query).toHaveBeenCalledOnce();
  expect(sendVoice).not.toHaveBeenCalled();
  expect(assistantElevenLabsPaused("test-quota-account", "recognition")).toBe(true);
  vi.stubEnv("ELEVENLABS_API_KEY", "test-rotated-account");
  expect(await sendAssistantVoiceReply("test", "Готово.")).toBe(true);
});
it("isolates a Scribe rate limit from synthesis but shares account quota", async () => {
  const key = "test-scribe-account";
  await noteAssistantElevenLabsFailure(key, "recognition", new Response(null, { status: 429 }));
  expect(assistantElevenLabsPaused(key, "recognition")).toBe(true);
  expect(assistantElevenLabsPaused(key, "synthesis")).toBe(false);
  await noteAssistantElevenLabsFailure(key, "recognition", new Response(null, { status: 402 }));
  expect(assistantElevenLabsPaused(key, "synthesis")).toBe(true);
});
it('transport error never synthesizes again', async () => { sendVoice.mockRejectedValue(new Error('timeout')); expect(await sendAssistantVoiceReply('test', 'Готово.')).toBe(false); expect(fetchMock).toHaveBeenCalledTimes(1); });
it('zero budget disables voice and rejects invalid amounts', async () => { vi.stubEnv('ASSISTANT_TTS_DAILY_CHARS', '0'); expect(await claimAssistantTtsChars(1)).toBe(false); expect(await claimAssistantTtsChars(-1)).toBe(false); expect(query).not.toHaveBeenCalled(); });
// 22.11.2026, владелец: «увеличь на максимум» — без переменной потолок 200 000 знаков в день, а не 8000.
it("without ASSISTANT_TTS_DAILY_CHARS the daily cap is 200 000 chars; the variable still wins", async () => {
  const saved = process.env.ASSISTANT_TTS_DAILY_CHARS;
  delete process.env.ASSISTANT_TTS_DAILY_CHARS;
  try {
    expect(ASSISTANT_TTS_DAILY_CHARS_DEFAULT).toBe(200_000);
    expect(await claimAssistantTtsChars(150_000)).toBe(true);
    expect(query.mock.calls[0][0].values).toEqual(expect.arrayContaining([150_000, 200_000]));
    expect(await claimAssistantTtsChars(200_001)).toBe(false);
    expect(query).toHaveBeenCalledOnce();
  } finally {
    if (saved !== undefined) process.env.ASSISTANT_TTS_DAILY_CHARS = saved;
  }
  vi.stubEnv("ASSISTANT_TTS_DAILY_CHARS", "8000");
  expect(await claimAssistantTtsChars(9000)).toBe(false);
});
it('budget uses shared atomic reservations', async () => { await claimAssistantTtsChars(10); await claimAssistantTtsChars(12); for (const [sql] of query.mock.calls) {
  expect(sql.strings.join(' ')).toContain('assistant-tts-global');
  expect(sql.strings.join(' ')).toContain('ON CONFLICT');
  expect(sql.strings.join(' ')).toContain('EXCLUDED."count" <=');
} expect(query.mock.calls[0][0].values).toContain(10); expect(query.mock.calls[1][0].values).toContain(12); });
// 17.11.2026, владелец: «цифры всегда буквами» — сумма звучит словами; дату словами не собрать, поэтому голоса нет, ответ остаётся текстом.
it('speech says amounts in words and leaves a dated reply as text', () => {
  expect(speechTextFromReply('Бюджет 1 200 000 сомони.')).toBe('Бюджет один миллион двести тысяч сомони.');
  expect(speechTextFromReply('Бюджет 1 200 000 сомони, дата 03-11-2026')).toBe('');
});

afterEach(async () => {
  if (!testCacheRoot.startsWith(path.join(os.tmpdir(), "assistant-voice-test-"))) throw new Error("Unsafe test cleanup path");
  await fs.rm(testCacheRoot, {recursive:true,force:true});
  vi.unstubAllEnvs(); vi.unstubAllGlobals();
});
it("reuses Telegram file_id without spending TTS budget", async () => {
  sendVoice.mockResolvedValue({voice:{file_id:"test-file-id"}});
  expect(await sendAssistantVoiceReply("first-chat", "Готово.")).toBe(true);
  expect(await sendAssistantVoiceReply("second-chat", "Готово.")).toBe(true);
  expect(fetchMock).toHaveBeenCalledTimes(1); expect(query).toHaveBeenCalledTimes(1);
  expect(sendVoiceId).toHaveBeenCalledWith("second-chat", "test-file-id", undefined);
  expect(chatAction).toHaveBeenCalledWith("second-chat", undefined, "upload_voice");
  expect(chatAction).not.toHaveBeenCalledWith("second-chat", undefined, "record_voice");
});
it("coalesces concurrent synthesis but sends to both chats", async () => {
  await Promise.all([sendAssistantVoiceReply("first", "Готово."), sendAssistantVoiceReply("second", "Готово.")]);
  expect(fetchMock).toHaveBeenCalledTimes(1); expect(sendVoice).toHaveBeenCalledTimes(2);
});
it("does not globally cache a business answer", async () => {
  await sendAssistantVoiceReply("first", "Цена квартиры 200 сомони.");
  await sendAssistantVoiceReply("second", "Цена квартиры 200 сомони.");
  expect(fetchMock).toHaveBeenCalledTimes(2);
  expect(await fs.readdir(testCacheRoot)).toEqual([]);
});
it("changing voice invalidates cache", async () => {
  await sendAssistantVoiceReply("first", "Готово."); vi.stubEnv("ASSISTANT_TTS_VOICE_ID", "test-new-voice");
  await sendAssistantVoiceReply("first", "Готово."); expect(fetchMock).toHaveBeenCalledTimes(2);
});
it("pins the pronunciation dictionary for each locale on its own endpoint", async () => {
  vi.stubEnv("ASSISTANT_TTS_VOICE_ID_TG", "test-tajik-voice");
  vi.stubEnv("ASSISTANT_TTS_DICTIONARY_ID_RU", "dict-ru");
  vi.stubEnv("ASSISTANT_TTS_DICTIONARY_VERSION_RU", "version-ru");
  vi.stubEnv("ASSISTANT_TTS_DICTIONARY_ID_TG", "dict-tg");
  vi.stubEnv("ASSISTANT_TTS_DICTIONARY_VERSION_TG", "version-tg");
  expect(await sendAssistantVoiceReply("test", "Готово.")).toBe(true);
  expect(await sendAssistantVoiceReply("test", "Салом, ман ёфтам.")).toBe(true);
  expect(fetchMock.mock.calls[0][0]).toContain("/text-to-speech/");
  expect(fetchMock.mock.calls[1][0]).toContain("/text-to-dialogue?");
  expect(JSON.parse(fetchMock.mock.calls[0][1].body).pronunciation_dictionary_locators)
    .toEqual([{ pronunciation_dictionary_id: "dict-ru", version_id: "version-ru" }]);
  expect(JSON.parse(fetchMock.mock.calls[1][1].body).pronunciation_dictionary_locators)
    .toEqual([{ pronunciation_dictionary_id: "dict-tg", version_id: "version-tg" }]);
});
it("waits for a pinned dictionary version and invalidates audio when that version changes", async () => {
  vi.stubEnv("ASSISTANT_TTS_DICTIONARY_ID_RU", "dict-ru");
  expect(await sendAssistantVoiceReply("first", "Готово.")).toBe(true);
  expect(JSON.parse(fetchMock.mock.calls[0][1].body)).not.toHaveProperty("pronunciation_dictionary_locators");
  vi.stubEnv("ASSISTANT_TTS_DICTIONARY_VERSION_RU", "version-one");
  expect(await sendAssistantVoiceReply("second", "Готово.")).toBe(true);
  expect(await sendAssistantVoiceReply("third", "Готово.")).toBe(true);
  expect(fetchMock).toHaveBeenCalledTimes(2);
  vi.stubEnv("ASSISTANT_TTS_DICTIONARY_VERSION_RU", "version-two");
  expect(await sendAssistantVoiceReply("fourth", "Готово.")).toBe(true);
  expect(fetchMock).toHaveBeenCalledTimes(3);
});
it("cache hit remains available after budget is exhausted", async () => {
  await sendAssistantVoiceReply("first", "Готово."); query.mockResolvedValue([]);
  expect(await sendAssistantVoiceReply("second", "Готово.")).toBe(true); expect(fetchMock).toHaveBeenCalledTimes(1);
});

it("loads both saved voices and the encrypted assistant key without process overrides", async () => {
  vi.stubEnv("SETTINGS_ENCRYPTION_KEY", "ab".repeat(32));
  vi.stubEnv("ASSISTANT_TTS_VOICE_ID", "");
  vi.stubEnv("ELEVENLABS_API_KEY", "stale-shared-key");
  savedVoice.mockResolvedValue({
    voiceIdRu: "saved-ru", voiceIdTg: "saved-tg", encryptedKey: encryptSecret("assistant-key"),
  });
  expect(await sendAssistantVoiceReply("test", "Готово.")).toBe(true);
  expect(await sendAssistantVoiceReply("test", "Салом, ман ёфтам.")).toBe(true);
  expect(fetchMock.mock.calls[0][0]).toContain("/text-to-speech/saved-ru?");
  expect(JSON.parse(fetchMock.mock.calls[1][1].body).inputs[0].voice_id).toBe("saved-tg");
  for (const [, request] of fetchMock.mock.calls) expect(request.headers["xi-api-key"]).toBe("assistant-key");
  expect(settings).not.toHaveBeenCalled();
});
it("sends Tajik time and price in words and reserves their expanded length", async () => {
  vi.stubEnv("ASSISTANT_TTS_VOICE_ID_TG", "test-tajik-voice");
  expect(await sendAssistantVoiceReply("test", "Пагоҳ соати 10:15. Нархаш 630000 сомонӣ.")).toBe(true);
  expect(fetchMock.mock.calls[0][0]).toBe("https://api.elevenlabs.io/v1/text-to-dialogue?output_format=opus_48000_64");
  const spoken = "Пагоҳ соати даҳу понздаҳ. Нархаш шашсаду сӣ ҳазор сомонӣ.";
  expect(JSON.parse(fetchMock.mock.calls[0][1].body)).toEqual({
    inputs: [{ text: spoken, voice_id: "test-tajik-voice" }],
    model_id: "eleven_v4", language_code: "tg", apply_text_normalization: "off",
  });
  expect(query.mock.calls[0][0].values).toContain(spoken.length);
});
it("speaks an everyday Tajik acknowledgement without rewriting the time or amount", async () => {
  vi.stubEnv("ASSISTANT_TTS_VOICE_ID_TG", "test-tajik-voice");
  const phrase = "Хуб, фаҳмидам. Пагоҳ соати 10:15. Нархаш 630000 сомонӣ.";
  expect(await sendAssistantVoiceReply("test", phrase)).toBe(true);
  const spoken = "[warmly] Хуб, фаҳмидам. [neutral tone] Пагоҳ соати даҳу понздаҳ. Нархаш шашсаду сӣ ҳазор сомонӣ.";
  const request = JSON.parse(fetchMock.mock.calls[0][1].body);
  expect(request.inputs[0].text).toBe(spoken);
  expect(request.language_code).toBe("tg");
  expect(request.apply_text_normalization).toBe("off");
  expect(query.mock.calls[0][0].values).toContain(spoken.length);
});
it.each([
  { language: "ru", phrase: "Готово.", field: "elevenLabsVoiceIdRu", voice: "test-crm-ru" },
  { language: "tg", phrase: "Салом, ман ёфтам.", field: "elevenLabsVoiceIdTg", voice: "test-crm-tg" },
])("uses the configured CRM $language voice and key in one settings read", async ({ language, phrase, field, voice }) => {
  vi.stubEnv("ASSISTANT_TTS_VOICE_ID", ""); vi.stubEnv("ASSISTANT_TTS_VOICE_ID_TG", ""); vi.stubEnv("ELEVENLABS_API_KEY", "");
  settings.mockResolvedValue({ elevenLabsApiKey: "test-crm-key", [field]: ` ${voice} ` });
  expect(await sendAssistantVoiceReply("test", phrase)).toBe(true);
  expect(settings).toHaveBeenCalledTimes(1);
  if (language === "ru") {
    expect(fetchMock.mock.calls[0][0]).toContain(`/text-to-speech/${voice}?`);
  } else {
    expect(JSON.parse(fetchMock.mock.calls[0][1].body).inputs[0].voice_id).toBe(voice);
  }
  expect(fetchMock.mock.calls[0][1].headers["xi-api-key"]).toBe("test-crm-key");
  expect(JSON.parse(fetchMock.mock.calls[0][1].body).language_code).toBe(language);
});
it("explicit assistant voice overrides the CRM voice while resolving the key once", async () => {
  vi.stubEnv("ELEVENLABS_API_KEY", "");
  settings.mockResolvedValue({ elevenLabsApiKey: "test-crm-key", elevenLabsVoiceIdRu: "test-crm-ru" });
  expect(await sendAssistantVoiceReply("test", "Готово.")).toBe(true);
  expect(fetchMock.mock.calls[0][0]).toContain("/text-to-speech/test-voice?");
  expect(settings).toHaveBeenCalledTimes(1);
});
it("does not use a configured CRM Russian voice for Tajik", async () => {
  settings.mockResolvedValue({ elevenLabsApiKey: "test-crm-key", elevenLabsVoiceIdRu: "test-crm-ru", elevenLabsVoiceIdTg: " " });
  expect(await sendAssistantVoiceReply("test", "Салом, ман ёфтам.")).toBe(false);
  expect(fetchMock).not.toHaveBeenCalled(); expect(query).not.toHaveBeenCalled();
});
it("a changed CRM voice invalidates cached speech", async () => {
  vi.stubEnv("ASSISTANT_TTS_VOICE_ID", "");
  settings.mockResolvedValue({ elevenLabsVoiceIdRu: "test-crm-voice-one" });
  await sendAssistantVoiceReply("test", "Готово.");
  settings.mockResolvedValue({ elevenLabsVoiceIdRu: "test-crm-voice-two" });
  await sendAssistantVoiceReply("test", "Готово.");
  expect(fetchMock).toHaveBeenCalledTimes(2);
  expect(fetchMock.mock.calls[1][0]).toContain("/text-to-speech/test-crm-voice-two?");
});
it("never reuses the previous v3 audio or Telegram file cache", async () => {
  const oldKey = assistantVoiceCacheKey("Готово.", {
    voiceId: "test-voice", model: "eleven_v3", format: "opus_48000_64", language: "ru", normalization: "on",
    settings: { stability: 0.5, similarity_boost: 0.75, style: 0.3, speed: 1.12, use_speaker_boost: true },
  });
  await writeAssistantVoiceCache(oldKey, { createdAt: Date.now(), audio: audioFixture.toString("base64"), fileId: "test-old-v3-file" });
  expect(await sendAssistantVoiceReply("test", "Готово.")).toBe(true);
  expect(fetchMock).toHaveBeenCalledOnce();
  expect(sendVoiceId).not.toHaveBeenCalled();
  expect(JSON.parse(fetchMock.mock.calls[0][1].body).model_id).toBe("eleven_v4_turbo");
});
it.each(["oops", "-1", "2147483648"])("denies synthesis for malformed limit %s", async (limit) => {
  vi.stubEnv("ASSISTANT_TTS_DAILY_CHARS", limit);
  expect(await sendAssistantVoiceReply("test", "Готово.")).toBe(false);
  expect(query).not.toHaveBeenCalled();
  expect(fetchMock).not.toHaveBeenCalled();
});
it("unavailable CRM voice settings leave text without spending", async () => {
  vi.stubEnv("ASSISTANT_TTS_VOICE_ID", ""); settings.mockRejectedValue(new Error("test unavailable"));
  expect(await sendAssistantVoiceReply("test", "Готово.")).toBe(false);
  expect(fetchMock).not.toHaveBeenCalled(); expect(query).not.toHaveBeenCalled();
});
it("reuploads cached audio only after invalid file_id", async () => {
  sendVoice.mockResolvedValue({ voice: { file_id: "test-file-id" } });
  await sendAssistantVoiceReply("first", "Готово.");
  sendVoiceId.mockRejectedValue(new TelegramApiError(400, "sendVoice", "wrong file identifier"));
  expect(await sendAssistantVoiceReply("second", "Готово.", 23, undefined, 41)).toBe(true);
  expect(sendVoiceId).toHaveBeenCalledWith("second", "test-file-id", 23, 41);
  expect(sendVoice).toHaveBeenCalledTimes(2);
  expect(sendVoice).toHaveBeenLastCalledWith("second", expect.any(Buffer), 23, undefined, 41);
  expect(fetchMock).toHaveBeenCalledTimes(1);
  expect(query).toHaveBeenCalledTimes(1);
});
it.each([new Error("timeout"), new TelegramApiError(429, "sendVoice", "Too Many Requests")])("does not reupload after uncertain or rate-limited send", async (error) => {
  sendVoice.mockResolvedValue({ voice: { file_id: "test-file-id" } });
  await sendAssistantVoiceReply("first", "Готово.");
  sendVoiceId.mockRejectedValue(error);
  expect(await sendAssistantVoiceReply("second", "Готово.")).toBe(false);
  expect(sendVoice).toHaveBeenCalledTimes(1);
  expect(chatAction.mock.calls).toEqual([
    ["first", undefined, "record_voice"],
    ["first", undefined, "upload_voice"],
    ["second", undefined, "upload_voice"],
  ]);
  expect(fetchMock).toHaveBeenCalledTimes(1);
});
it("bot identity invalidates Telegram file cache", async () => {
  await sendAssistantVoiceReply("first", "Готово.");
  vi.stubEnv("TELEGRAM_BOT_TOKEN", "test-another-bot");
  await sendAssistantVoiceReply("second", "Готово.");
  expect(fetchMock).toHaveBeenCalledTimes(2);
});
it("rejects expired, future and malformed cache entries", async () => {
  const key = assistantVoiceCacheKey("Готово.", {});
  for (const createdAt of [Date.now() - 31 * 24 * 60 * 60_000, Date.now() + 60_000]) {
    await writeAssistantVoiceCache(key, { createdAt, audio: audioFixture.toString("base64") });
    expect(await readAssistantVoiceCache(key)).toBeNull();
  }
  const cacheFile = path.join(testCacheRoot, "voice", "assistant-opus", `${key}.json`);
  await fs.writeFile(cacheFile, JSON.stringify({ createdAt: Date.now(), audio: "invalid%base64" }));
  expect(await readAssistantVoiceCache(key)).toBeNull();
  await fs.writeFile(cacheFile, "{broken json");
  expect(await readAssistantVoiceCache(key)).toBeNull();
});

it("rejects non-audio provider success without uploading", async () => {
  fetchMock.mockResolvedValue({ ok: true, arrayBuffer: async () => new TextEncoder().encode("not audio").buffer });
  expect(await sendAssistantVoiceReply("test", "Готово.")).toBe(false);
  expect(sendVoice).not.toHaveBeenCalled();
});
it("regenerates valid-base64 but non-audio cached data", async () => {
  await sendAssistantVoiceReply("first", "Готово.");
  const cacheDir = path.join(testCacheRoot, "voice", "assistant-opus");
  const [name] = await fs.readdir(cacheDir);
  await fs.writeFile(path.join(cacheDir, name), JSON.stringify({ createdAt: Date.now(), audio: Buffer.from("garbage").toString("base64") }));
  expect(await sendAssistantVoiceReply("second", "Готово.")).toBe(true);
  expect(fetchMock).toHaveBeenCalledTimes(2);
});

it("sends approved cues only to the speech provider and counts their characters", async () => {
  expect(await sendAssistantVoiceReply("test-chat", "[shouts] Здравствуйте! Чем могу помочь?")).toBe(true);
  const spoken = "[warmly] Здравствуйте! [exhales] Чем могу помочь?";
  expect(JSON.parse(fetchMock.mock.calls[0][1].body).text).toBe(spoken);
  expect(query.mock.calls[0][0].values).toContain(spoken.length);
});

it.each([
  ["Рада помочь!", "[warmly] Рада помочь!"],
  ["Ташаккур, хушҳолам.", "[warmly] Ташаккур, хушҳолам."],
  ["Ҳозир мебинам.", "[warmly] Ҳозир мебинам."],
  ["Хабари хуш!", "[delighted] Хабари хуш!"],
  ["Раҳмат. Навор ба охир нарасидааст.", "Раҳмат. Навор ба охир нарасидааст."],
  ["Ха-ха, хорошая шутка!", "[giggling] хорошая шутка!"],
  ["Вот это смешно!", "[laughs] Вот это смешно!"],
  ["Офарин, хеле хуб шуд!", "[delighted] Офарин, хеле хуб шуд!"],
  ["Ҷолиб, баъд чӣ шуд?", "[curious] Ҷолиб, баъд чӣ шуд?"],
  ["Хайрият, ҳамааш хуб шуд.", "[exhales] Хайрият, ҳамааш хуб шуд."],
  ["Самое главное: делаем спокойно.", "Самое главное — делаем спокойно."],
  ["Офарин, нархи хона дигар шуд.", "Офарин, нархи хона дигар шуд."],
  ["Отлично, цена объекта 810 000 сомони.", "Отлично, цена объекта 810 000 сомони."],
  ["[laughs] [плачет] Мне очень жаль, примите соболезнования.", "Мне очень жаль, примите соболезнования."],
  ["[crying] [гиря] Ба шумо ҳамдардӣ баён мекунам.", "Ба шумо ҳамдардӣ баён мекунам."],
  [
    "Сначала послушаю. Вот это здорово! Ха-ха, хорошая шутка! Интересно, что дальше?",
    "Сначала послушаю. [delighted] Вот это здорово! [giggling] хорошая шутка! Интересно, что дальше?",
  ],
  [
    "Цена объекта 810 000 сомони. Спасибо, рада помочь!",
    "Цена объекта 810 000 сомони. [warmly] Спасибо, рада помочь!",
  ],
  [
    "Ха-ха, хорошая шутка! Цена объекта 810 000 сомони. Офарин, хеле хуб шуд!",
    "[giggling] хорошая шутка! [neutral tone] Цена объекта 810 000 сомони. Офарин, хеле хуб шуд!",
  ],
  [
    "Спасибо, что рассказали. Мне очень жаль. Рада помочь.",
    "Спасибо, что рассказали. Мне очень жаль. Рада помочь.",
  ],
])("directs the performance of %s without arbitrary tags", (phrase, expected) => {
  expect(directAssistantVoice(phrase)).toBe(expected);
});

it("uses the Tajik profile and bills only the speech-provider payload with its approved cue", async () => {
  vi.stubEnv("ASSISTANT_TTS_VOICE_ID_TG", "test-tajik-voice");
  const phrase = "Офарин, хеле хуб шуд!";
  expect(speechTextFromReply(phrase)).toBe(phrase);
  expect(await sendAssistantVoiceReply("tg-chat", phrase)).toBe(true);
  const spoken = `[delighted] ${phrase}`;
  expect(JSON.parse(fetchMock.mock.calls[0][1].body)).toMatchObject({
    inputs: [{ text: spoken, voice_id: "test-tajik-voice" }],
    language_code: "tg",
    model_id: "eleven_v4",
  });
  expect(query.mock.calls[0][0].values).toContain(spoken.length);
});

it.each(["synthesis", "telegram_delivery"] as const)("сбой озвучки (%s) пишется в журнал ошибок с ключом дедупа и без секретов", async stage => {
  logError.mockReset().mockResolvedValue(undefined);
  const privateError = new Error("private-token-and-response");
  if (stage === "synthesis") fetchMock.mockRejectedValue(privateError); else sendVoice.mockRejectedValue(privateError);
  vi.spyOn(console, "warn").mockImplementation(() => {});
  expect(await sendAssistantVoiceReply("test", "Готово.")).toBe(false);
  expect(logError).toHaveBeenCalledWith("telegram", expect.stringContaining(stage), { dedupKey: `assistant-voice-${stage}`, silent: true });
  expect(JSON.stringify(logError.mock.calls)).not.toContain(privateError.message);
});
it("голос не настроен — в журнал; исчерпанный предел — штатно, без записи об ошибке", async () => {
  logError.mockReset().mockResolvedValue(undefined);
  vi.stubEnv("ASSISTANT_TTS_VOICE_ID", "");
  expect(await sendAssistantVoiceReply("test", "Готово.")).toBe(false);
  expect(logError).toHaveBeenCalledWith("telegram", expect.stringContaining("не настроен"), { dedupKey: "assistant-voice-config-ru", silent: true });
  vi.stubEnv("ASSISTANT_TTS_VOICE_ID", "test-voice");
  logError.mockClear();
  query.mockResolvedValue([]);
  vi.spyOn(console, "info").mockImplementation(() => {});
  expect(await sendAssistantVoiceReply("test", "Нашла.")).toBe(false);
  expect(logError).not.toHaveBeenCalled();
});

// 26.11.2026, владелец: «вообще ни одного голосового не было». С 14.11 ключ и голос Шабнам переехали на новый
// аккаунт ElevenLabs, а словари произношения в окружении остались от старого: каждый синтез получал отказ,
// журнал говорил только «этап synthesis». Отказ со словарём — повтор без словаря, словарь запоминается и в журнал.
it("rejected pronunciation dictionary of another account: voice still goes out, dictionary skipped afterwards", async () => {
  vi.stubEnv("ELEVENLABS_API_KEY", "test-new-account");
  vi.stubEnv("ASSISTANT_TTS_DICTIONARY_ID_RU", "old-account-dict");
  vi.stubEnv("ASSISTANT_TTS_DICTIONARY_VERSION_RU", "old-version");
  fetchMock.mockImplementation(async (_url: string, init: { body: string }) => JSON.parse(init.body).pronunciation_dictionary_locators
    ? new Response(JSON.stringify({ detail: { status: "pronunciation_dictionary_not_found", message: "Dictionary old-account-dict not found" } }), { status: 404 })
    : new Response(Uint8Array.from(audioFixture), { status: 200 }));
  expect(await sendAssistantVoiceReply("test", "Хорошо, проверила, всё на месте.")).toBe(true);
  expect(sendVoice).toHaveBeenCalledTimes(1);
  expect(fetchMock).toHaveBeenCalledTimes(2);
  expect(query).toHaveBeenCalledTimes(1); // повтор не списывает знаки второй раз
  expect(logError).toHaveBeenCalledWith("telegram", expect.stringMatching(/словарь произношения \(ru, HTTP 404 pronunciation_dictionary_not_found\)/u),
    expect.objectContaining({ dedupKey: "assistant-voice-dictionary-ru", silent: true }));
  expect(JSON.stringify(logError.mock.calls)).not.toContain("Dictionary old-account-dict not found");
  // Следующий ответ сразу идёт без отвергнутого словаря — без лишнего отказа.
  expect(await sendAssistantVoiceReply("test", "Отлично, записала.")).toBe(true);
  expect(fetchMock).toHaveBeenCalledTimes(3);
  expect(JSON.parse(fetchMock.mock.calls[2][1].body)).not.toHaveProperty("pronunciation_dictionary_locators");
});
it("a failure that persists without the dictionary does not blame it; the journal names the HTTP status", async () => {
  vi.stubEnv("ELEVENLABS_API_KEY", "test-voice-missing");
  vi.stubEnv("ASSISTANT_TTS_DICTIONARY_ID_RU", "dict-ru");
  vi.stubEnv("ASSISTANT_TTS_DICTIONARY_VERSION_RU", "version-ru");
  fetchMock.mockImplementation(async () => new Response(JSON.stringify({ detail: { status: "voice_not_found", message: "secret text" } }), { status: 404 }));
  const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
  try {
    expect(await sendAssistantVoiceReply("test", "Хорошо, проверила, всё на месте.")).toBe(false);
  } finally { warn.mockRestore(); }
  // Со словарём и без — оба отказа: словарь не виноват и не запоминается.
  expect(fetchMock).toHaveBeenCalledTimes(2);
  expect(logError).toHaveBeenCalledWith("telegram", "Озвучка ответа помощника не вышла (этап synthesis, ElevenLabs HTTP 404 voice_not_found)",
    expect.objectContaining({ dedupKey: "assistant-voice-synthesis-404" }));
  expect(JSON.stringify(logError.mock.calls)).not.toContain("secret text");
  fetchMock.mockReset().mockResolvedValue(new Response(Uint8Array.from(audioFixture), { status: 200 }));
  expect(await sendAssistantVoiceReply("test", "Отлично, записала.")).toBe(true);
  expect(JSON.parse(fetchMock.mock.calls[0][1].body).pronunciation_dictionary_locators).toEqual([{ pronunciation_dictionary_id: "dict-ru", version_id: "version-ru" }]);
});
it("a rejected voice recognition is logged with its HTTP status, without the provider text", async () => {
  vi.stubEnv("SETTINGS_ENCRYPTION_KEY", "ab".repeat(32));
  savedVoice.mockResolvedValue({ voiceIdRu: "saved-ru", voiceIdTg: "saved-tg", encryptedKey: encryptSecret("test-scribe-rejected") });
  fetchMock.mockResolvedValue(new Response(JSON.stringify({ detail: { status: "invalid_api_key", message: "secret text" } }), { status: 401 }));
  expect(await recognizeShortAssistantVoice(audioFixture)).toBeNull();
  expect(logError).toHaveBeenCalledWith("telegram", "Распознавание голосового помощника: ElevenLabs HTTP 401 invalid_api_key",
    expect.objectContaining({ dedupKey: "assistant-scribe-401", silent: true }));
  expect(JSON.stringify(logError.mock.calls)).not.toContain("secret text");
});
// Ревью 26.11.2026: квота, права и частота словарём не лечатся — повтора без словаря нет, лишний запрос не уходит.
it.each([
  [401, null], [402, null], [429, null], [400, "quota_exceeded"], [401, "quota_exceeded"],
] as const)("HTTP %s (%s) with a dictionary is not retried without it", async (status, code) => {
  vi.stubEnv("ELEVENLABS_API_KEY", `test-no-dictionary-retry-${status}-${code ?? "none"}`);
  vi.stubEnv("ASSISTANT_TTS_DICTIONARY_ID_RU", "dict-ru");
  vi.stubEnv("ASSISTANT_TTS_DICTIONARY_VERSION_RU", "version-ru");
  fetchMock.mockImplementation(async () => new Response(code ? JSON.stringify({ detail: { status: code } }) : null, { status }));
  const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
  try {
    expect(await sendAssistantVoiceReply("test", "Хорошо, проверила, всё на месте.")).toBe(false);
  } finally { warn.mockRestore(); }
  expect(fetchMock).toHaveBeenCalledOnce();
  expect(JSON.parse(fetchMock.mock.calls[0][1].body).pronunciation_dictionary_locators).toHaveLength(1);
  expect(sendVoice).not.toHaveBeenCalled();
});

it("живой голос ВКЛ: тёплый тон, без style для v4 Turbo, тёплое начало и свой ключ кэша", async () => {
  warmVoice.on = true;
  expect(await sendAssistantVoiceReply("test", "Сейчас посмотрю.")).toBe(true);
  const body = JSON.parse(fetchMock.mock.calls[0][1].body);
  expect(body.voice_settings).toEqual({ stability: 0.4, similarity_boost: 0.75, speed: 1.04 });
  expect(body.text).toBe("[warmly] Сейчас посмотрю.");
  // Та же фраза при ВЫКЛ — прежние параметры и новый синтез (кэш тёплой версии не подсовывается).
  warmVoice.on = false;
  expect(await sendAssistantVoiceReply("test", "Сейчас посмотрю.")).toBe(true);
  expect(fetchMock).toHaveBeenCalledTimes(2);
  const before = JSON.parse(fetchMock.mock.calls[1][1].body);
  expect(before.voice_settings).toEqual({ stability: 0.45, similarity_boost: 0.75 });
  expect(before.text).toBe("Сейчас посмотрю.");
});
it("живой голос: поздравление в группе по подсказке вызывающего, разбор звонка спокойно", async () => {
  warmVoice.on = true;
  await sendAssistantVoiceReply("test", "Сделка закрыта, команда сегодня отлично поработала.", undefined, undefined, undefined, "celebrate");
  expect(JSON.parse(fetchMock.mock.calls[0][1].body)).toMatchObject({ voice_settings: { stability: 0.35, speed: 1.06 }, text: expect.stringMatching(/^\[excited\] /u) });
  await sendAssistantVoiceReply("test", "Посмотрела звонок. Клиент спрашивал про цену и район. Перезвоните ему завтра утром.");
  const calm = JSON.parse(fetchMock.mock.calls[1][1].body);
  expect(calm.voice_settings).toEqual({ stability: 0.5, similarity_boost: 0.75, speed: 1 });
  expect(calm.text.startsWith("[")).toBe(false);
});
it("живой голос: таджикский уходит с settings двери диалога, ВЫКЛ — без них, как раньше", async () => {
  vi.stubEnv("ASSISTANT_TTS_VOICE_ID_TG", "test-voice-tg");
  warmVoice.on = true;
  expect(await sendAssistantVoiceReply("test", "Табрик мекунам, офарин!")).toBe(true);
  const tg = JSON.parse(fetchMock.mock.calls[0][1].body);
  expect(fetchMock.mock.calls[0][0]).toContain("/v1/text-to-dialogue?");
  expect(tg.settings).toEqual({ stability: 0.35 });
  warmVoice.on = false;
  expect(await sendAssistantVoiceReply("test", "Табрик мекунам, офарин!")).toBe(true);
  expect(JSON.parse(fetchMock.mock.calls[1][1].body).settings).toBeUndefined();
});

it("жизнь голоса ВКЛ (таджикский): приветствие из готовых, фон и склейка; ВЫКЛ — прежний путь без сборки", async () => {
  vi.stubEnv("ASSISTANT_TTS_VOICE_ID_TG", "test-voice-tg");
  warmVoice.ambient = true;
  expect(await sendAssistantVoiceReply("chat-amb", "Салом! Ман Шабнам, хона ёфтам.")).toBe(true);
  // Первый раз: записать приветствие + основной ответ без «Салом!».
  expect(fetchMock).toHaveBeenCalledTimes(2);
  const greetingText = JSON.parse(fetchMock.mock.calls[0][1].body).inputs[0].text as string;
  expect(["Салом!", "Ассалом!", "[laughs] Салом-салом!", "Субҳ ба хайр,", "Рӯз ба хайр,", "Шом ба хайр,"]).toContain(greetingText);
  const mainText = JSON.parse(fetchMock.mock.calls[1][1].body).inputs[0].text as string;
  expect(mainText).not.toMatch(/Салом!/u);
  expect(mainText).toContain("Ман Шабнам");
  expect(mixAmbient).toHaveBeenCalledOnce();
  expect(mixAmbient.mock.calls[0][0]).toMatchObject({ greeting: expect.any(Buffer), background: expect.objectContaining({ id: expect.any(String) }) });
  // Ответ без отдельного приветствия: только фон, приветствие не записывается.
  fetchMock.mockClear(); mixAmbient.mockClear();
  expect(await sendAssistantVoiceReply("chat-amb", "Хона ёфтам, нархаш хуб аст.")).toBe(true);
  expect(fetchMock).toHaveBeenCalledOnce();
  expect(mixAmbient.mock.calls[0][0].greeting).toBeUndefined();
  // ВЫКЛ: сборки нет, «Салом!» озвучивается в ответе как раньше.
  warmVoice.ambient = false; fetchMock.mockClear(); mixAmbient.mockClear();
  expect(await sendAssistantVoiceReply("chat-amb", "Салом! Ман Шабнам, хона ёфтам.")).toBe(true);
  expect(mixAmbient).not.toHaveBeenCalled();
  expect(JSON.parse(fetchMock.mock.calls[0][1].body).inputs[0].text).toContain("Салом!");
});
it("русский: живой голос — модель eleven_v4 (образец C), ВЫКЛ — прежняя v4 Turbo", async () => {
  warmVoice.on = true;
  await sendAssistantVoiceReply("test", "Сейчас посмотрю.");
  expect(JSON.parse(fetchMock.mock.calls[0][1].body).model_id).toBe("eleven_v4");
  warmVoice.on = false;
  await sendAssistantVoiceReply("test", "Сейчас посмотрю.");
  expect(JSON.parse(fetchMock.mock.calls[1][1].body).model_id).toBe("eleven_v4_turbo");
});
it("русский: жизнь голоса ВКЛ — приветствие из банка записано тёплым тоном, фон, темп без изменений; ВЫКЛ — без сборки", async () => {
  warmVoice.on = true;
  warmVoice.ambientRu = true;
  expect(await sendAssistantVoiceReply("chat-ru-amb", "Привет! Нашла квартиру в Сино.")).toBe(true);
  expect(fetchMock).toHaveBeenCalledTimes(2);
  const greeting = JSON.parse(fetchMock.mock.calls[0][1].body);
  expect(greeting).toMatchObject({ model_id: "eleven_v4", language_code: "ru", voice_settings: { stability: 0.4, speed: 1.04 } });
  expect(fetchMock.mock.calls[0][0]).toContain("/v1/text-to-speech/");
  const main = JSON.parse(fetchMock.mock.calls[1][1].body).text as string;
  expect(main).not.toMatch(/^\[?\w*\]?\s*Привет/u);
  expect(main).toContain("Нашла квартиру");
  expect(mixAmbient.mock.calls[0][0]).toMatchObject({ greeting: expect.any(Buffer), tempo: 1 });
  warmVoice.ambientRu = false; fetchMock.mockClear(); mixAmbient.mockClear();
  await sendAssistantVoiceReply("chat-ru-amb", "Привет! Нашла квартиру в Сино.");
  expect(mixAmbient).not.toHaveBeenCalled();
  expect(JSON.parse(fetchMock.mock.calls[0][1].body).text).toContain("Привет!");
});
it("жизнь голоса: «Ассалому алейкум» из ответа модели в голос не попадает ни в начале, ни внутри", async () => {
  vi.stubEnv("ASSISTANT_TTS_VOICE_ID_TG", "test-voice-tg");
  warmVoice.ambient = true;
  await sendAssistantVoiceReply("chat-formal", "Ассалому алейкум, ман Шабнам. Ба мизоҷ ассалому алейкум гӯед.");
  const texts = fetchMock.mock.calls.map((c) => JSON.parse(c[1].body).inputs[0].text as string).join(" | ");
  expect(texts).not.toMatch(/ал[ае]йкум/iu);
  expect(texts).toContain("ассалом гӯед");
});
it("жизнь голоса: записанное приветствие берётся с диска, знаки второй раз не тратятся; русский не трогается", async () => {
  vi.stubEnv("ASSISTANT_TTS_VOICE_ID_TG", "test-voice-tg");
  warmVoice.ambient = true;
  const recorded = new Map<string, number>();
  for (let i = 0; i < 12; i++) {
    fetchMock.mockClear();
    await sendAssistantVoiceReply("chat-disk", "Салом! Ман Шабнам, хона ёфтам.");
    if (fetchMock.mock.calls.length === 2) {
      const text = JSON.parse(fetchMock.mock.calls[0][1].body).inputs[0].text as string;
      recorded.set(text, (recorded.get(text) ?? 0) + 1);
    }
  }
  // Каждое приветствие записано ровно один раз, дальше берётся с диска; на любое время суток их не больше четырёх.
  expect(recorded.size).toBeGreaterThan(0);
  expect(recorded.size).toBeLessThanOrEqual(4);
  expect([...recorded.values()].every((n) => n === 1)).toBe(true);
  mixAmbient.mockClear();
  await sendAssistantVoiceReply("chat-ru", "Готово, нашла квартиру.");
  expect(mixAmbient).not.toHaveBeenCalled();
});
it('one ambience per reply: the chunks of one reply share the background chosen by the first chunk', async () => {
  vi.stubEnv("ASSISTANT_TTS_VOICE_ID_TG", "test-voice-tg");
  warmVoice.ambient = true;
  const options = { ambience: {} as { background?: { id: string } } };
  expect(await sendAssistantVoiceReply('chat-one-ambience', 'Хона ёфтам, нархаш хуб аст.', undefined, 'tg', undefined, undefined, options as never)).toBe(true);
  expect(await sendAssistantVoiceReply('chat-one-ambience', 'Ман Шабнам, хонаи нав ёфтам.', undefined, 'tg', undefined, undefined, options as never)).toBe(true);
  const backgrounds = mixAmbient.mock.calls.map((c) => (c[0] as { background: { id: string } }).background.id);
  expect(backgrounds.length).toBe(2);
  expect(mixAmbient).toHaveBeenCalledTimes(2);
  expect(new Set(backgrounds).size).toBe(1);
  expect(options.ambience.background?.id).toBe(backgrounds[0]);
});
it('preview forces tone, background and greeting regardless of switches, skips the cache and sends the caption', async () => {
  expect(warmVoice.on || warmVoice.ambient || warmVoice.ambientRu).toBe(false);
  const text = 'Здравствуйте! Нашла для вас квартиру. Показ можно назначить на завтра.';
  for (let i = 0; i < 2; i++) {
    expect(await sendAssistantVoiceReply('12345', text, undefined, 'ru', undefined, undefined, { preview: true, caption: 'Образец' })).toBe(true);
  }
  // Без кэша: оба образца собраны заново и оба ушли с подписью.
  expect(mixAmbient).toHaveBeenCalledTimes(2);
  expect(sendVoice).toHaveBeenCalledTimes(2);
  for (const call of sendVoice.mock.calls) expect(call[5]).toBe('Образец');
  expect(JSON.parse(fetchMock.mock.calls.at(-1)![1].body).model_id).toBe('eleven_v4');
});
it('a reply of two parts keeps one background even when parts go through separate calls sharing the options', async () => {
  vi.stubEnv("ASSISTANT_TTS_VOICE_ID_TG", "test-voice-tg");
  warmVoice.ambient = true;
  const options = { ambience: {} as { background?: { id: string } } };
  for (const text of ['Хона ёфтам, нархаш хуб аст.', 'Ман Шабнам, хонаи нав ёфтам.', 'Агент ба шумо занг мезанад.']) {
    expect(await sendAssistantVoiceReply('chat-two-parts', text, undefined, 'tg', undefined, undefined, options as never)).toBe(true);
  }
  const ids = mixAmbient.mock.calls.map((c) => (c[0] as { background: { id: string } }).background.id);
  expect(ids).toHaveLength(3);
  expect(new Set(ids).size).toBe(1);
});
it('ffmpeg failure: voice still goes out, the degraded variant is not cached (a second identical reply is built again)', async () => {
  vi.stubEnv("ASSISTANT_TTS_VOICE_ID_TG", "test-voice-tg");
  warmVoice.ambient = true;
  mixAmbient.mockReset().mockResolvedValue(null);
  expect(await sendAssistantVoiceReply('chat-ffmpeg-fail', 'Хона ёфтам, нархаш хуб аст.', undefined, 'tg')).toBe(true);
  expect(await sendAssistantVoiceReply('chat-ffmpeg-fail', 'Хона ёфтам, нархаш хуб аст.', undefined, 'tg')).toBe(true);
  expect(mixAmbient).toHaveBeenCalledTimes(2);
  expect(sendVoiceId).not.toHaveBeenCalled();
});
