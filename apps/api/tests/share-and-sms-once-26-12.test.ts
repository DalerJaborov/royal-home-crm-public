import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import crypto from "node:crypto";
import request from "supertest";
import { app } from "../src/app.js";
import { prisma } from "../src/db.js";
import { encryptSecret } from "../src/crypto.js";
import { sendSms, __setSmsTransportForTests } from "../src/lib/sms/index.js";
import { payomWebhookKey } from "../src/lib/sms/webhookKey.js";
import { waitFor, waitForSettled } from "./helpers/waitFor.js";

/**
 * ГОНКИ ДВУХ ЗАПРОСОВ (26.12.2026).
 * №11: ссылку на объект открыли в двух вкладках разом — интерес клиента считался дважды.
 * №7: Payom прислал окончательный статус раньше, чем CRM записала саму СМС, — статус терялся навсегда.
 */
const runId = Date.now();
let agentId = "";
let districtId = "";
let propertyId = "";
let saved: { smsProvider: string | null; smsApiToken: string | null; smsSender: string | null } | null = null;
const smsIds: string[] = [];

beforeAll(async () => {
  agentId = (await prisma.agent.create({ data: { fullName: "Агент гонок", phone: `+99294${String(runId).slice(-7)}`, role: "AGENT", passwordHash: "x" } })).id;
  districtId = (await prisma.district.create({ data: { name: `Район гонок ${runId}` } })).id;
  propertyId = (await prisma.property.create({ data: { title: `Объект гонок ${runId}`, type: "APARTMENT", areaSqm: 50, price: 40000, currency: "TJS",
    districtId, address: "Гонок, 1", condition: "GOOD", status: "AVAILABLE", assignedAgentId: agentId, createdById: agentId } })).id;
  const s = await prisma.settings.upsert({ where: { id: "singleton" }, update: {}, create: { id: "singleton" } });
  saved = { smsProvider: s.smsProvider, smsApiToken: s.smsApiToken, smsSender: s.smsSender };
  await prisma.settings.update({ where: { id: "singleton" }, data: { smsProvider: "payom", smsApiToken: encryptSecret("test-token-26-12"), smsSender: "RoyalHome" } });
});
afterEach(() => { vi.restoreAllMocks(); __setSmsTransportForTests(null); });
afterAll(async () => {
  if (saved) await prisma.settings.update({ where: { id: "singleton" }, data: saved });
  await prisma.smsMessage.deleteMany({ where: { providerMessageId: { in: smsIds } } });
  await prisma.recruitmentSmsReceipt.deleteMany({ where: { providerId: { in: smsIds } } });
  await prisma.propertyInterestEvent.deleteMany({ where: { propertyId } });
  await prisma.propertyShareLink.deleteMany({ where: { propertyId } });
  await prisma.property.deleteMany({ where: { id: propertyId } });
  await prisma.district.deleteMany({ where: { id: districtId } });
  await prisma.agent.deleteMany({ where: { id: agentId } });
});

describe("ссылка на объект открыта дважды разом", () => {
  it("интерес к объекту записан один раз", async () => {
    const link = await prisma.propertyShareLink.create({ data: { token: crypto.randomBytes(24).toString("base64url"), propertyId, createdByAgentId: agentId } });
    // Обе вкладки читают ссылку до того, как любая из них поставила метку просмотра.
    const original = prisma.propertyShareLink.findUnique.bind(prisma.propertyShareLink);
    let seen = 0;
    let open: () => void = () => {};
    const both = new Promise<void>((resolve) => { open = resolve; });
    vi.spyOn(prisma.propertyShareLink, "findUnique").mockImplementation((async (args: never) => {
      const row = await original(args);
      if (++seen >= 2) open();
      await both;
      return row;
    }) as never);
    const [one, two] = await Promise.all([request(app).get(`/api/v1/l/${link.token}`), request(app).get(`/api/v1/l/${link.token}`)]);
    expect([one.status, two.status]).toEqual([200, 200]);
    const count = () => prisma.propertyInterestEvent.count({ where: { propertyId, kind: "SHARE_OPENED" } });
    await waitFor(count);
    expect(await waitForSettled(count, { intervalMs: 200 })).toBe(1);
  });
});

describe("статус СМС пришёл раньше записи СМС", () => {
  const hook = (id: string, status: string, timestamp: number) =>
    request(app).post(`/api/v1/sms/webhook/payom/${payomWebhookKey()}`).send({ id, status, timestamp });
  async function sendWithEarly(id: string, status: string, at: number) {
    smsIds.push(id);
    __setSmsTransportForTests(async () => {
      expect((await hook(id, status, at)).status).toBe(200);
      return { ok: true, messageId: id, parts: 1, deliveryStatus: "SERVICE_ACCEPTED" };
    });
    const sent = await sendSms({ phone: "+992980001006", text: "проверка", purpose: "TEST" });
    expect(sent.ok).toBe(true);
    return prisma.smsMessage.findFirstOrThrow({ where: { providerMessageId: id } });
  }

  it("окончательный отказ не потерян; более старый статус его не затирает", async () => {
    const id = `payom-early-${runId}`;
    const at = Date.now();
    const row = await sendWithEarly(id, "UNDELIVERABLE", at);
    expect(row.deliveryStatus).toBe("UNDELIVERABLE");
    expect(row.deliveryStatusAt?.getTime()).toBe(at);
    await hook(id, "SENT", at - 5_000);
    expect((await prisma.smsMessage.findUniqueOrThrow({ where: { id: row.id } })).deliveryStatus).toBe("UNDELIVERABLE");
  });

  it("сверка упала — СМС всё равно отправлена", async () => {
    const id = `payom-broken-${runId}`;
    smsIds.push(id);
    __setSmsTransportForTests(async () => ({ ok: true, messageId: id, parts: 1, deliveryStatus: "SERVICE_ACCEPTED" }));
    vi.spyOn(prisma.recruitmentSmsReceipt, "findUnique").mockRejectedValueOnce(new Error("соединение с базой потеряно"));
    expect((await sendSms({ phone: "+992980001006", text: "проверка", purpose: "TEST" })).ok).toBe(true);
  });
});
