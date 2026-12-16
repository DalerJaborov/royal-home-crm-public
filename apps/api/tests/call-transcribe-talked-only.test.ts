import { afterAll, beforeAll, describe, expect, it } from "vitest";

/**
 * ГУДКИ НЕ РАСШИФРОВЫВАЮТСЯ ДОРОГОЙ МОДЕЛЬЮ (17.12.2026, разбор счёта Google).
 * Пропуск — только когда станция ТОЧНО сказала «клиент не ответил» (false). Длительность не используется:
 * у ответа без ANSWEREDTIME она 0 и у настоящего разговора (поймано тестом call-recordings).
 * Неизвестно (undefined) — расшифровываем, как раньше: DIALSTATUS иногда не читается у настоящего разговора.
 */
const { prisma } = await import("../src/db.js");
const { shouldSkipCallTranscription } = await import("../src/lib/telephony/callRecordings.js");

let saved: boolean | null = null;
beforeAll(async () => {
  const s = await prisma.settings.upsert({ where: { id: "singleton" }, update: {}, create: { id: "singleton" }, select: { callTranscribeTalkedOnlyEnabled: true } });
  saved = s.callTranscribeTalkedOnlyEnabled;
  await prisma.settings.update({ where: { id: "singleton" }, data: { callTranscribeTalkedOnlyEnabled: true } });
});
afterAll(async () => {
  if (saved !== null) await prisma.settings.update({ where: { id: "singleton" }, data: { callTranscribeTalkedOnlyEnabled: saved } });
  await prisma.$disconnect();
});

describe("shouldSkipCallTranscription", () => {
  it("клиент точно не ответил — пропуск", async () => {
    expect(await shouldSkipCallTranscription(false)).toBe(true);
  });
  it("ответ не подтверждён и не опровергнут — расшифровываем", async () => {
    expect(await shouldSkipCallTranscription(undefined)).toBe(false);
  });
  it("ответил — расшифровываем, даже если станция насчитала 0 секунд", async () => {
    expect(await shouldSkipCallTranscription(true)).toBe(false);
  });
  it("рубильник выключен — как до 17.12: расшифровываем всё", async () => {
    await prisma.settings.update({ where: { id: "singleton" }, data: { callTranscribeTalkedOnlyEnabled: false } });
    expect(await shouldSkipCallTranscription(false)).toBe(false);
    await prisma.settings.update({ where: { id: "singleton" }, data: { callTranscribeTalkedOnlyEnabled: true } });
  });
});
