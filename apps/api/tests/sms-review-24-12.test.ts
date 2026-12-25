import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

/**
 * РЕВЬЮ СМС 24.12.2026: короткие ссылки не трогают ссылку сайта при выключенном рубильнике, повтор без второго СМС,
 * срок короткой ссылки, тревога при слепом чтении остатка.
 */
const { prisma } = await import("../src/db.js");
const prevCrm = process.env.CRM_PUBLIC_URL;

describe("короткие ссылки в СМС", () => {
  beforeAll(() => {
    process.env.CRM_PUBLIC_URL = "https://crm.royalhome.tj";
  });
  afterAll(async () => {
    if (prevCrm === undefined) delete process.env.CRM_PUBLIC_URL;
    else process.env.CRM_PUBLIC_URL = prevCrm;
    await prisma.shortLink.deleteMany({ where: { target: { contains: "review-2412" } } });
  });

  it("рубильник сайта выключен: ссылка сайта остаётся ссылкой сайта, ссылка CRM — короткой на адресе CRM", async () => {
    const { shortenLinksInSmsText } = await import("../src/lib/shortLinks.js");
    const site = "https://royalhome.tj/listing/review-2412-abc";
    expect(await shortenLinksInSmsText(`Объект: ${site}`)).toBe(`Объект: ${site}`);
    const crm = `https://crm.royalhome.tj/api/v1/l/review-2412-${"x".repeat(20)}/go`;
    const out = await shortenLinksInSmsText(crm);
    expect(out).toMatch(/^https:\/\/crm\.royalhome\.tj\/s\/[A-Za-z0-9]{7}$/u);
  });

  it("уже короткую ссылку второй раз не укорачиваем; срок короткой ссылки не длиннее заданного", async () => {
    const { shortenLinksInSmsText, shortenUrlForSms } = await import("../src/lib/shortLinks.js");
    const crm = `https://crm.royalhome.tj/api/v1/l/review-2412-${"y".repeat(20)}/go`;
    const before = Date.now();
    const short = await shortenUrlForSms(crm, { ttlMs: 5 * 24 * 3600_000 });
    const again = await shortenLinksInSmsText(`Объект ${short}`);
    expect(again).toBe(`Объект ${short}`);
    const code = short.split("/s/")[1]!;
    const rows = await prisma.shortLink.findMany({ where: { target: crm } });
    expect(rows).toHaveLength(1);
    expect(rows[0]!.code).toBe(code);
    expect(rows[0]!.expiresAt.getTime() - before).toBeLessThanOrEqual(5 * 24 * 3600_000 + 5_000);
  });
});

describe("СМС ушло, а запись в журнал не легла", () => {
  const phone = "+992900000098";
  let saved: Record<string, unknown> = {};
  const FIELDS = ["smsProvider", "smsApiToken", "smsSender"] as const;
  beforeAll(async () => {
    const { encryptSecret } = await import("../src/crypto.js");
    const cur = await prisma.settings.upsert({ where: { id: "singleton" }, update: {}, create: { id: "singleton" } });
    saved = Object.fromEntries(FIELDS.map((k) => [k, (cur as Record<string, unknown>)[k]]));
    await prisma.settings.update({ where: { id: "singleton" }, data: { smsProvider: "payom", smsApiToken: encryptSecret("test-token-not-real"), smsSender: "RoyalHome" } });
  });
  afterAll(async () => {
    const { __setSmsTransportForTests } = await import("../src/lib/sms/index.js");
    __setSmsTransportForTests(null);
    await prisma.settings.update({ where: { id: "singleton" }, data: saved });
    await prisma.errorLog.deleteMany({ where: { message: { contains: "запись в журнал СМС не сохранена" } } });
  });

  it.each(["одна пара", "разные пары", "разные отправители"])("параллельная бронь: %s", async scenario => {
    const { sendSms, __setSmsTransportForTests } = await import("../src/lib/sms/index.js");
    const { SMS_SHARE_DAILY_CAP } = await import("../src/lib/sms/shareReservation.js");
    const propertyId = randomUUID();
    const data = { phone, text: "Тест", purpose: "PROPERTY_SHARE" as const, propertyId,
      agentId: randomUUID(), clientId: randomUUID() };
    let calls = 0;
    __setSmsTransportForTests(async () => {
      calls++;
      return { ok: true, messageId: "test-parallel", parts: 1, deliveryStatus: null };
    });
    try {
      await prisma.smsMessage.createMany({ data: Array.from({ length: SMS_SHARE_DAILY_CAP - 1 }, () => ({
        ...data, status: "SENT", clientId: null,
      })) });
      const results = await Promise.all([sendSms(data), sendSms({
        ...data,
        ...(scenario === "разные пары" ? { clientId: randomUUID() } : {}),
        ...(scenario === "разные отправители" ? { agentId: randomUUID() } : {}),
      })]);
      expect(calls).toBe(1);
      expect(results.filter(r => r.ok)).toHaveLength(1);
      expect(await prisma.smsMessage.count({ where: { propertyId } })).toBe(SMS_SHARE_DAILY_CAP);
    } finally {
      await prisma.smsMessage.deleteMany({ where: { propertyId } });
    }
  });

  it("сбой квитанции сохраняет бронь и факт принятия", async () => {
    const { sendSms, __setSmsTransportForTests } = await import("../src/lib/sms/index.js");
    const data = { phone, text: "Тест", purpose: "PROPERTY_SHARE" as const, propertyId: randomUUID(),
      agentId: randomUUID(), clientId: randomUUID() };
    let calls = 0;
    __setSmsTransportForTests(async () => {
      calls++;
      return { ok: true, messageId: "test-receipt", parts: 1, deliveryStatus: null };
    });
    const spy = vi.spyOn(prisma.smsMessage, "update").mockRejectedValueOnce(new Error("Сбой записи"));
    try {
      const result = await sendSms(data);
      expect(result).toMatchObject({ ok: true, accepted: true, dryRun: false, journalError: true });
      expect(await sendSms(data)).toMatchObject({ ok: false, skipped: true });
      expect(calls).toBe(1);
      expect(await prisma.smsMessage.findFirst({ where: { propertyId: data.propertyId } })).toMatchObject({ status: "RESERVED" });
    } finally {
      spy.mockRestore();
      await prisma.smsMessage.deleteMany({ where: { propertyId: data.propertyId } });
    }
  });

  it("не бросает: повтор (очередь) не отправит второе СМС", async () => {
    const { sendSms, __setSmsTransportForTests } = await import("../src/lib/sms/index.js");
    let sentCount = 0;
    __setSmsTransportForTests(async () => {
      sentCount += 1;
      return { ok: true, messageId: "t-review", parts: 1, deliveryStatus: null };
    });
    const spy = vi.spyOn(prisma.smsMessage, "create").mockRejectedValueOnce(new Error("база недоступна"));
    const r = await sendSms({ phone, text: "Проверка", purpose: "TEST" });
    spy.mockRestore();
    expect(r).toMatchObject({ ok: true, accepted: true, journalError: true });
    expect(sentCount).toBe(1);
    const warn = await prisma.errorLog.findFirst({ where: { message: { contains: "запись в журнал СМС не сохранена" } } });
    expect(warn).not.toBeNull();
  });
});
