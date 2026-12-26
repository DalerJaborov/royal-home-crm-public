import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import request from "supertest";

/**
 * СТОРОЖ: ДВЕРЬ НОМЕРА НЕ БЕРЁТ ВТОРОЕ СОЕДИНЕНИЕ (26.12.2026). Чтение мимо `tx` из-под замка запирает весь пул: все ждут
 * замок, а тот, кто его держит, ждёт свободного соединения. Здесь у процесса ОДНО соединение на всё: такое чтение,
 * где бы оно ни пряталось (общий помощник, перехват в db.ts), не дождётся никогда, и дверь упадёт.
 */
const url = new URL(process.env.DATABASE_URL ?? "");
url.searchParams.set("connection_limit", "1");
url.searchParams.set("pool_timeout", "2");
process.env.DATABASE_URL = url.toString();

const { app } = await import("../src/app.js");
const { prisma } = await import("../src/db.js");
const { signAccessToken } = await import("../src/auth/jwt.js");
const { appendFreeExtraPhones, fillWhatsAppPhone, findPhoneOwners } = await import("../src/lib/clientPhones.js");
const { captureExplicitClientPhoneOutcome } = await import("../src/lib/clientPhoneCapture.js");
const { mergeClients } = await import("../src/lib/clientMerge.js");
const { linkConversationClient } = await import("../src/lib/conversationClientLink.js");
const { reconcileEditedPhone } = await import("../src/lib/messageEdits.js");
const { restoreClientFromTrash } = await import("../src/lib/restoreClient.js");
const { createClientForCall } = await import("../src/lib/telephony/qualifyIncoming.js");
const { isTraineeAgent } = await import("../src/lib/trainee/eligibility.js");
const { invalidateTrainingScopeCache } = await import("../src/lib/trainee/trainingScope.js");
const { createLeadFromChannel } = await import("../src/services/leads/intake.js");

const RUN = `${Date.now()}`.slice(-5);
const realNow = Date.now.bind(Date);
let shift = 0;
let next = 0;
let directorId = "";
let agentId = "";
let token = "";
let districtId = "";
const clientIds: string[] = [];
const conversationIds: string[] = [];
const freshPhone = () => `+99287${String(next++).padStart(2, "0")}${RUN}`;
const auth = <T extends { set(name: string, value: string): T }>(r: T) => r.set("Authorization", `Bearer ${token}`);

async function makeClient(data: Record<string, unknown> = {}) {
  const c = await prisma.client.create({ data: { fullName: `Одно соединение ${RUN}-${next}`, phone: freshPhone(), source: "PHONE_CALL", kind: "SELLER", assignedAgentId: directorId, acceptedAt: new Date(), ...data } });
  clientIds.push(c.id);
  return c;
}
const propertyData = (ownerContact: string) => ({ title: `Одно соединение ${RUN}`, type: "APARTMENT", areaSqm: 50, price: 40000, currency: "TJS", districtId, address: "Одинокая, 1", condition: "GOOD", rooms: 2, floor: 3, totalFloors: 9, windowCount: 3, intakeAgentId: agentId, ownerContact });

beforeAll(async () => {
  vi.spyOn(Date, "now").mockImplementation(() => realNow() + shift);
  directorId = (await prisma.agent.create({ data: { fullName: `Директор соединения ${RUN}`, phone: `+9928798${RUN}`, role: "DIRECTOR", passwordHash: "x" } })).id;
  agentId = (await prisma.agent.create({ data: { fullName: `Агент соединения ${RUN}`, phone: `+9928797${RUN}`, role: "AGENT", passwordHash: "x" } })).id;
  token = signAccessToken({ sub: directorId, role: "DIRECTOR" });
  districtId = (await prisma.district.create({ data: { name: `Район соединения ${RUN}` } })).id;
});
afterAll(async () => {
  vi.restoreAllMocks();
  await prisma.botConversation.deleteMany({ where: { id: { in: conversationIds } } });
  await prisma.property.deleteMany({ where: { districtId } });
  await prisma.interaction.deleteMany({ where: { OR: [{ clientId: { in: clientIds } }, { agentId: { in: [directorId, agentId] } }] } });
  await prisma.auditLog.deleteMany({ where: { agentId: directorId } });
  await prisma.client.deleteMany({ where: { OR: [{ id: { in: clientIds } }, { assignedAgentId: { in: [directorId, agentId] } }] } });
  await prisma.district.deleteMany({ where: { id: districtId } });
  await prisma.agent.deleteMany({ where: { id: { in: [directorId, agentId] } } });
});

/** Каждый вызов двери — с нужным возрастом кеша учебного режима: свежий кеш скрыл бы второе соединение. */
describe.each([["кеша учебного режима нет", null], ["кеш чуть устарел", 6_000], ["кеш давно устарел", 60_000]] as const)("%s", (_name, age) => {
  beforeEach(async () => {
    invalidateTrainingScopeCache();
    await prisma.client.count({ where: { phone: "нет" } });
  });
  /** Состарить кеш прямо перед дверью: подготовка теста сама его освежает. */
  const aged = () => { if (age === null) invalidateTrainingScopeCache(); else shift += age; };

  it("заявка из канала и карточка по звонку", async () => {
    const [byLead, byCall] = [freshPhone(), freshPhone()];
    aged();
    clientIds.push((await createLeadFromChannel({ fullName: "Заявка", phone: byLead, source: "WEBSITE", kind: "OTHER" })).clientId);
    aged();
    const card = await createClientForCall(byCall);
    expect(card?.created).toBe(true);
    clientIds.push(card!.id);
  });

  it("дописать запасной номер, номер WhatsApp, номер из сообщения и из правки сообщения", async () => {
    const c = await makeClient({ assignedAt: new Date(realNow() - 60_000) });
    const chat = await prisma.botConversation.create({ data: { channel: "INSTAGRAM", subscriberId: `one-${RUN}-${next}`, clientId: c.id, messages: [] } });
    conversationIds.push(chat.id);
    const [extra, wa, said, edited] = [freshPhone(), freshPhone(), freshPhone(), freshPhone()];
    aged();
    expect(await appendFreeExtraPhones(c.id, [extra])).toEqual([extra]);
    aged();
    expect(await fillWhatsAppPhone(c.id, wa)).toBe(true);
    aged();
    expect(await captureExplicitClientPhoneOutcome({ kind: "CONVERSATION", id: chat.id, clientId: c.id, at: new Date(realNow() + 1000), text: `Мой номер ${said}` })).toBe("saved");
    aged();
    expect(await reconcileEditedPhone({ clientId: c.id, conversationId: chat.id, telegram: false, at: new Date(), oldText: null, newText: `Мой номер ${edited}`, ownPhone: edited })).toBe("added");
  });

  it("форма клиента: создать и поправить", async () => {
    aged();
    const created = await auth(request(app).post("/api/v1/clients")).send({ fullName: "Форма", phone: freshPhone(), source: "WALK_IN", kind: "BUYER" });
    expect(created.status, JSON.stringify(created.body)).toBe(201);
    clientIds.push(created.body.id);
    aged();
    const patched = await auth(request(app).patch(`/api/v1/clients/${created.body.id}`)).send({ phone: freshPhone(), desiredPlaces: [{ lat: 38.5, lng: 68.7, radiusM: 1000, label: "Место" }] });
    expect(patched.status, JSON.stringify(patched.body)).toBe(200);
  });

  it("форма объекта: новый собственник и правка его номера", async () => {
    aged();
    const created = await auth(request(app).post("/api/v1/properties")).send(propertyData(freshPhone()));
    expect(created.status, JSON.stringify(created.body)).toBe(201);
    aged();
    const patched = await auth(request(app).patch(`/api/v1/properties/${created.body.id}`)).send({ ownerContact: freshPhone() });
    expect(patched.status, JSON.stringify(patched.body)).toBe(200);
  });

  it("вернуть из Корзины, объединить, привязать чат WhatsApp", async () => {
    const trashed = await makeClient({ deletedAt: new Date() });
    aged();
    expect(await restoreClientFromTrash(trashed.id, directorId)).toMatchObject({ ok: true });
    const [main, dup] = [await makeClient(), await makeClient()];
    aged();
    await mergeClients(main.id, dup.id, directorId, "тест");
    expect((await prisma.client.findUniqueOrThrow({ where: { id: main.id } })).extraPhones).toEqual([dup.phone]);
    const wa = freshPhone();
    const chat = await prisma.botConversation.create({ data: { channel: "WHATSAPP", subscriberId: wa.slice(1), messages: [] } });
    conversationIds.push(chat.id);
    aged();
    await linkConversationClient(chat.id, { clientId: main.id, confirmSamePerson: true }, directorId);
    expect((await findPhoneOwners([wa])).map((o) => o.id)).toEqual([main.id]);
  });

  it("общие помощники внутри чужой транзакции читают её соединением", async () => {
    const c = await makeClient();
    aged();
    const seen = await prisma.$transaction(async (tx) => {
      await tx.client.update({ where: { id: c.id }, data: { phone: freshPhone(), assignedAgentId: directorId } });
      return [await isTraineeAgent(directorId), (await findPhoneOwners([c.phone])).length];
    });
    // Поиск видит запись самой транзакции: прежнего номера у карточки уже нет.
    expect(seen).toEqual([false, 0]);
  });
});
