import { randomInt } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import request from "supertest";
import { app } from "../src/app.js";
import { prisma } from "../src/db.js";
import { signAccessToken } from "../src/auth/jwt.js";
import { forgetPerson, PERSONAL_MEMORY_KINDS } from "../src/lib/shabnamLife/memory.js";

// Уточнения владельца 29.11.2026 к «жизни Шабнам»:
// 1) «Забудь про меня» стирает только личную память о человеке; рабочее (клиенты, объекты, сделки, обещания по работе,
//    события, журнал сообщений) не трогается никогда.
// 2) «Мысли Шабнам» и её память — только владелец продукта (Agent.isOwner); директору и остальным 403.

const unique = randomInt(100_000, 900_000);
const chatId = String(-990_000_000 - unique);
const tgId = String(990_000_000 + unique);
let ownerId = "";
let directorId = "";
let clientId = "";

beforeAll(async () => {
  ownerId = (await prisma.agent.create({ data: { fullName: "Владелец тест", phone: `+992991${unique}`, role: "DIRECTOR", isOwner: true } })).id;
  directorId = (await prisma.agent.create({ data: { fullName: "Директор тест", phone: `+992992${unique}`, role: "DIRECTOR" } })).id;
  clientId = (await prisma.client.create({ data: { fullName: `Клиент забудь ${unique}`, phone: `+992993${unique}`, source: "WEBSITE" } })).id;
});

afterAll(async () => {
  await prisma.shabnamMemory.deleteMany({ where: { chatId } });
  await prisma.shabnamImpulse.deleteMany({ where: { chatId } });
  await prisma.client.deleteMany({ where: { id: clientId } });
  await prisma.agent.deleteMany({ where: { id: { in: [ownerId, directorId] } } });
});

describe("«забудь про меня» — только личное", () => {
  it("личные воспоминания стираются, рабочие и данные CRM остаются", async () => {
    const kinds = ["person", "joke", "diary", "client", "property", "promise", "event", "taste"];
    for (const kind of kinds) {
      await prisma.shabnamMemory.create({ data: { chatId, kind, text: `${kind} ${unique}`, authorTelegramId: tgId } });
    }
    await prisma.shabnamImpulse.create({ data: { chatId, action: "say", text: "журнал" } });
    const removed = await forgetPerson({ telegramUserId: tgId, agentId: null });
    expect(removed).toBe(PERSONAL_MEMORY_KINDS.length);
    const left = (await prisma.shabnamMemory.findMany({ where: { chatId }, select: { kind: true } })).map((m) => m.kind).sort();
    expect(left).toEqual(["client", "event", "promise", "property", "taste"]);
    expect(await prisma.shabnamImpulse.count({ where: { chatId } })).toBe(1);
    expect(await prisma.client.count({ where: { id: clientId } })).toBe(1);
  });

  it("имя целым словом: «Али» не стирает «реалистично», «анализ», «Алишер»; журнал порывов обезличивается, а не удаляется", async () => {
    const ali = (await prisma.agent.create({ data: { fullName: "Али Тестов", phone: `+992994${unique}` } })).id;
    try {
      const mk = (text: string) => prisma.shabnamMemory.create({ data: { chatId, kind: "diary", text } });
      const gone = [await mk("Али сегодня шутил про кофе"), await mk("Похвалила Алию за показ"), await mk("Али-джон опять первым")];
      const kept = [await mk("реалистично смотрит на цены"), await mk("анализ рынка за неделю"), await mk("Алишер любит чай")];
      const imp = await prisma.shabnamImpulse.create({ data: { chatId, action: "say", text: "Али, как вы?", why: "Алишер и анализ" } });
      const before = await prisma.shabnamImpulse.count({ where: { chatId } });
      const removed = await forgetPerson({ telegramUserId: null, agentId: ali });
      expect(await prisma.shabnamMemory.count({ where: { id: { in: gone.map((m) => m.id) } } })).toBe(0);
      expect(await prisma.shabnamMemory.count({ where: { id: { in: kept.map((m) => m.id) } } })).toBe(kept.length);
      // Потолок порывов за сутки считается по этим строкам — их число не меняется.
      expect(await prisma.shabnamImpulse.count({ where: { chatId } })).toBe(before);
      const after = await prisma.shabnamImpulse.findUniqueOrThrow({ where: { id: imp.id } });
      expect(after.text).not.toMatch(/Али(?![\p{L}])/u);
      expect(after.why).toBe("Алишер и анализ");
      expect(removed).toBe(gone.length + 1);
    } finally {
      await prisma.agent.deleteMany({ where: { id: ali } });
    }
  });
});

describe("«Мысли Шабнам» — только владелец", () => {
  const get = (agentId: string, role: "DIRECTOR", path: string) =>
    request(app).get(`/api/v1/shabnam/life${path}`).set("Authorization", `Bearer ${signAccessToken({ sub: agentId, role })}`);

  it("директор без флага владельца — 403 и на журнал, и на память", async () => {
    expect((await get(directorId, "DIRECTOR", "/impulses")).status).toBe(403);
    expect((await get(directorId, "DIRECTOR", "/memories")).status).toBe(403);
    const del = await request(app).delete("/api/v1/shabnam/life/memories/00000000-0000-4000-8000-000000000000")
      .set("Authorization", `Bearer ${signAccessToken({ sub: directorId, role: "DIRECTOR" })}`);
    expect(del.status).toBe(403);
  });

  it("владелец видит журнал", async () => {
    const res = await get(ownerId, "DIRECTOR", "/impulses");
    expect(res.status).toBe(200);
    expect(Array.isArray(res.body.items)).toBe(true);
  });

  it("выученное слово всегда сверху списка, стирается вместе с двойником (22.12.2026)", async () => {
    const chatId = `-100word${ownerId.slice(0, 8)}`;
    const pair = { chatId, kind: "word", text: "намоши → намоиш", createdAt: new Date("2026-01-01T00:00:00Z") };
    const word = await prisma.shabnamMemory.create({ data: pair });
    await prisma.shabnamMemory.createMany({ data: [pair, { chatId, kind: "diary", text: "свежий дневник" }] });
    try {
      const list = await get(ownerId, "DIRECTOR", "/memories?limit=1");
      expect(list.body.items.map((m: { kind: string }) => m.kind)).toEqual(["word", expect.not.stringMatching("word")]);
      const del = await request(app).delete(`/api/v1/shabnam/life/memories/${word.id}`).set("Authorization", `Bearer ${signAccessToken({ sub: ownerId, role: "DIRECTOR" })}`);
      expect(del.status).toBe(200);
      expect((await prisma.shabnamMemory.findMany({ where: { chatId }, select: { kind: true } }))).toEqual([{ kind: "diary" }]);
    } finally {
      await prisma.shabnamMemory.deleteMany({ where: { chatId } });
    }
  });

  it("/me отдаёт признак владельца", async () => {
    const res = await request(app).get("/api/v1/me").set("Authorization", `Bearer ${signAccessToken({ sub: ownerId, role: "DIRECTOR" })}`);
    expect(res.body.isOwner).toBe(true);
  });
});
