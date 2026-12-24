import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import bcrypt from "bcrypt";
import request from "supertest";
import { app } from "../src/app.js";
import { prisma } from "../src/db.js";
import { encryptSecret } from "../src/crypto.js";
import { resetCalls } from "../src/lib/telephony/callTracker.js";
import { signAccessToken } from "../src/auth/jwt.js";
import { clientPhoneHint, countNetworkRefusals, NETWORK_REFUSED_HINT, phoneLooksWrong } from "../src/lib/clientPhoneSuspect.js";
import { reserveExtensionBase } from "./helpers/extensionBase.js";

/**
 * «+992» И ВОСЕМЬ ЦИФР В КАРТОЧКЕ (24.12.2026) — что видит агент. Живой случай: карточка завелась с номером без
 * одной цифры, агенты пять раз получили «сеть не пропустила вызов», а система называла номер «не таджикским».
 * Теперь: кнопка «Позвонить» отказывает сразу и говорит, чего не хватает; у кнопки — строка «в номере не хватает
 * одной цифры»; два отказа сети на номер правильной длины — тоже подсказка. Номера вымышленные (код «00»).
 */
describe("карточка с номером без одной цифры", () => {
  const runId = Date.now();
  const tail = String(runId).slice(-7);
  const shortPhone = `+99200${tail.slice(0, 6)}`; // 8 цифр после 992
  const goodPhone = `+99200${tail}`; // 9 цифр после 992
  const fetchMock = vi.fn();
  let agentId = "";
  let token = "";
  let shortId = "";
  let goodId = "";

  beforeAll(async () => {
    const base = await reserveExtensionBase(1);
    const agent = await prisma.agent.create({
      data: { fullName: "Агент номера без цифры", phone: `+99291${tail}`, role: "AGENT", passwordHash: await bcrypt.hash("testpass123", 4), sipExtension: `${base}` },
    });
    agentId = agent.id;
    token = signAccessToken({ sub: agent.id, role: "AGENT" });
    shortId = (await prisma.client.create({ data: { fullName: `Клиент без цифры ${runId}`, phone: shortPhone, source: "INSTAGRAM", assignedAgentId: agentId, acceptedAt: new Date() } })).id;
    goodId = (await prisma.client.create({ data: { fullName: `Клиент с номером ${runId}`, phone: goodPhone, source: "INSTAGRAM", assignedAgentId: agentId, acceptedAt: new Date() } })).id;
    await prisma.settings.upsert({
      where: { id: "singleton" },
      create: { id: "singleton", asteriskAriUrl: "http://ari.test:8088", asteriskAriUsername: "royalhome", asteriskAriPassword: encryptSecret("secret") },
      update: { asteriskAriUrl: "http://ari.test:8088", asteriskAriUsername: "royalhome", asteriskAriPassword: encryptSecret("secret") },
    });
  });

  afterEach(() => {
    fetchMock.mockReset();
    vi.unstubAllGlobals();
    resetCalls();
  });

  afterAll(async () => {
    await prisma.interaction.deleteMany({ where: { clientId: { in: [shortId, goodId] } } });
    await prisma.client.deleteMany({ where: { id: { in: [shortId, goodId] } } });
    await prisma.agent.deleteMany({ where: { id: agentId } });
  });

  it("«Позвонить» — 422 «в номере не хватает одной цифры», станция не зовётся, «не ответил» не пишется", async () => {
    vi.stubGlobal("fetch", fetchMock);
    const res = await request(app).post(`/api/v1/clients/${shortId}/call`).set("Authorization", `Bearer ${token}`).send({});
    expect(res.status).toBe(422);
    expect(res.body.code).toBe("not_dialable");
    expect(res.body.error).toMatch(/^В номере не хватает одной цифры/u);
    expect(res.body.error).not.toMatch(/не таджикский/u);
    expect(fetchMock).not.toHaveBeenCalled();
    expect(await prisma.interaction.count({ where: { clientId: shortId, type: "CALL" } })).toBe(0);
  });

  it("ручной набор такого номера — отказ до карточки", async () => {
    vi.stubGlobal("fetch", fetchMock);
    const other = `+99200${String(runId + 1).slice(-6)}`;
    const res = await request(app).post("/api/v1/clients/dial").set("Authorization", `Bearer ${token}`).send({ phone: other });
    expect(res.status).toBe(422);
    expect(res.body.error).toMatch(/не хватает одной цифры/u);
    expect(fetchMock).not.toHaveBeenCalled();
    expect(await prisma.client.count({ where: { phone: other } })).toBe(0);
  });

  it("строка у кнопки: подсказка о номере видна и без задачи «Дозвониться»", async () => {
    const res = await request(app).get(`/api/v1/must-reach/clients/${shortId}`).set("Authorization", `Bearer ${token}`);
    expect(res.status).toBe(200);
    expect(res.body.phoneHint).toBe("В номере не хватает одной цифры, уточните у клиента");
    const ok = await request(app).get(`/api/v1/must-reach/clients/${goodId}`).set("Authorization", `Bearer ${token}`);
    expect(ok.body.phoneHint).toBeNull();
    expect(await phoneLooksWrong(shortId)).toBe(true);
  });

  it("номер правильной длины: два отказа сети — подсказка «возможно, в номере ошибка», «международный» не в счёт", async () => {
    const note = "Звонок через CRM: сеть не пропустила вызов. Оператор не соединил — проверьте номер в карточке или напишите клиенту в мессенджер.";
    await prisma.interaction.create({ data: { clientId: goodId, agentId, type: "CALL", outcome: "NO_ANSWER", notes: note, callAttempt: "NO_ANSWER" } });
    expect(await countNetworkRefusals(goodId)).toBe(1);
    expect(await phoneLooksWrong(goodId)).toBe(true); // со следующим отказом станет два — задача «уточните номер»
    expect(await clientPhoneHint({ id: goodId, phone: goodPhone })).toBeNull();
    await prisma.interaction.create({ data: { clientId: goodId, agentId, type: "CALL", outcome: "NO_ANSWER", notes: note, callAttempt: "NO_ANSWER" } });
    expect(await clientPhoneHint({ id: goodId, phone: goodPhone })).toBe(NETWORK_REFUSED_HINT);
    // Состоялся разговор — подозрение снято: отказы до него не в счёт.
    await prisma.interaction.create({ data: { clientId: goodId, agentId, type: "CALL", outcome: "POSITIVE", notes: "Звонок через CRM: разговор", callAttempt: "TALKED", createdAt: new Date(Date.now() + 1000) } });
    expect(await clientPhoneHint({ id: goodId, phone: goodPhone }, new Date(Date.now() + 2000))).toBeNull();
  });
});

/**
 * Ревью 24.12.2026: правило длины строже, а старые записи живут. Объект и карточка с номером, записанным раньше
 * по старому правилу, сохраняются, пока номер не трогают; новый неверный номер — отказ.
 */
describe("старая запись с номером не той длины", () => {
  const runId = Date.now();
  const tail = String(runId).slice(-6);
  let agentId = "";
  let token = "";
  let districtId = "";
  let propertyId = "";
  let clientId = "";

  beforeAll(async () => {
    const agent = await prisma.agent.create({ data: { fullName: "Директор старых записей", phone: `+99292${String(runId).slice(-7)}`, role: "DIRECTOR",
      passwordHash: await bcrypt.hash("testpass123", 4) } });
    agentId = agent.id;
    token = signAccessToken({ sub: agent.id, role: "DIRECTOR" });
    districtId = (await prisma.district.create({ data: { name: `Район старых номеров ${runId}` } })).id;
    propertyId = (await prisma.property.create({ data: { title: `Старый объект ${runId}`, type: "APARTMENT", areaSqm: 50, price: 40000,
      currency: "USD", districtId, address: "Тестовая, 1", condition: "GOOD", assignedAgentId: agentId,
      ownerContact: `+99200${tail}` } })).id; // восемь цифр после 992 — записано до правила
    clientId = (await prisma.client.create({ data: { fullName: `Старая карточка ${runId}`, phone: `+99201${tail}`, source: "PHONE_CALL",
      assignedAgentId: agentId, acceptedAt: new Date() } })).id;
  });

  afterAll(async () => {
    await prisma.property.deleteMany({ where: { id: propertyId } });
    await prisma.district.deleteMany({ where: { id: districtId } });
    await prisma.client.deleteMany({ where: { id: clientId } });
    await prisma.agent.deleteMany({ where: { id: agentId } });
  });

  it("объект: правка цены с прежним номером собственника — сохраняется; новый неверный номер — отказ", async () => {
    const same = await request(app).patch(`/api/v1/properties/${propertyId}`).set("Authorization", `Bearer ${token}`)
      .send({ price: 41000, ownerContact: `+99200${tail}` });
    expect(same.status).toBe(200);
    expect(Number((await prisma.property.findUniqueOrThrow({ where: { id: propertyId } })).price)).toBe(41000);
    const bad = await request(app).patch(`/api/v1/properties/${propertyId}`).set("Authorization", `Bearer ${token}`)
      .send({ ownerContact: `+99202${tail}` });
    expect(bad.status).toBe(400);
  });

  it("карточка: правка бюджета с прежним номером — сохраняется; новый неверный — отказ", async () => {
    const same = await request(app).patch(`/api/v1/clients/${clientId}`).set("Authorization", `Bearer ${token}`)
      .send({ phone: `+99201${tail}`, notes: "правка без номера" });
    expect(same.status).toBe(200);
    const bad = await request(app).patch(`/api/v1/clients/${clientId}`).set("Authorization", `Bearer ${token}`)
      .send({ phone: `+99203${tail}` });
    expect(bad.status).toBe(400);
  });
});
