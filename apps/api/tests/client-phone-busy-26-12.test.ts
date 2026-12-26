import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import pg from "pg";
import request from "supertest";

/**
 * ЗАНЯТАЯ БАЗА НЕ ТЕРЯЕТ ЗАЯВКУ (26.12.2026). Карточка заводится транзакцией под замком номера, а срок транзакции по
 * умолчанию — 2 секунды на соединение и 5 на всё. Занятый пул или объединение карточек, которое держит строку клиента,
 * обрывали её: ни карточки, ни номера. Теперь срок длиннее и есть повтор (lib/clientPhones.ts, withClientPhones).
 */
// Пул как на работе: ждать соединения до 20 секунд (docker-compose.prod.yml), мест — десять.
const dbUrl = new URL(process.env.DATABASE_URL ?? "");
dbUrl.searchParams.set("connection_limit", "10");
dbUrl.searchParams.set("pool_timeout", "20");
const outsideUrl = process.env.DATABASE_URL;
process.env.DATABASE_URL = dbUrl.toString();

let beforeCreate: (() => Promise<void>) | null = null;
vi.mock("../src/lib/staffPhoneGuard.js", async (importOriginal) => {
  const real = await importOriginal<typeof import("../src/lib/staffPhoneGuard.js")>();
  // Проверка «номер сотрудника» — последнее чтение перед созданием карточки: здесь тест и занимает соединения.
  return { ...real, findStaffPhone: async (...args: Parameters<typeof real.findStaffPhone>) => {
    const found = await real.findStaffPhone(...args);
    await beforeCreate?.();
    return found;
  } };
});

const { app } = await import("../src/app.js");
const { prisma } = await import("../src/db.js");
const { signAccessToken } = await import("../src/auth/jwt.js");
const { appendFreeExtraPhones, findPhoneOwners, withClientPhones } = await import("../src/lib/clientPhones.js");
const { createClientForCall, qualifyIncomingCall } = await import("../src/lib/telephony/qualifyIncoming.js");
const { rememberWhatsAppPhone } = await import("../src/lib/whatsappPhone.js");
const { createLeadFromChannel } = await import("../src/services/leads/intake.js");
const { holdRows, waitBlocked } = await import("./helpers/heldRows.js");

const RUN = `${Date.now()}`.slice(-5);
let directorId = "";
let token = "";
let districtId = "";
const clientIds: string[] = [];
const callIds: string[] = [];
let next = 0;
const freshPhone = () => `+99291${String(next++).padStart(2, "0")}${RUN}`;
const later = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

async function makeClient(data: Record<string, unknown> = {}) {
  const c = await prisma.client.create({ data: { fullName: `Занятая база ${RUN}-${clientIds.length}`, phone: freshPhone(), source: "PHONE_CALL", kind: "BUYER", assignedAgentId: directorId, acceptedAt: new Date(), ...data } });
  clientIds.push(c.id);
  return c;
}
const auth = <T extends { set(name: string, value: string): T }>(r: T) => r.set("Authorization", `Bearer ${token}`);
const lead = (phone: string) => createLeadFromChannel({ fullName: `Заявка ${RUN}`, phone, source: "WEBSITE", kind: "OTHER" }).then((r) => r.clientId);
const call = (phone: string) => createClientForCall(phone).then((r) => r?.id ?? null);

/** Все соединения процесса (у pg по умолчанию десять) заняты на `sec` секунд. */
async function occupyPool(sec: number) {
  beforeCreate = null;
  const busy = Array.from({ length: 10 }, () => prisma.$queryRaw`SELECT 1 FROM pg_sleep(${sec}::float8)`);
  await later(200);
  return Promise.all(busy);
}

beforeAll(async () => {
  directorId = (await prisma.agent.create({ data: { fullName: `Директор базы ${RUN}`, phone: `+9929198${RUN}`, role: "DIRECTOR", passwordHash: "x" } })).id;
  token = signAccessToken({ sub: directorId, role: "DIRECTOR" });
  districtId = (await prisma.district.create({ data: { name: `Район занятой базы ${RUN}` } })).id;
});
afterAll(async () => {
  await prisma.incomingCall.deleteMany({ where: { id: { in: callIds } } });
  await prisma.property.deleteMany({ where: { districtId } });
  await prisma.interaction.deleteMany({ where: { clientId: { in: clientIds } } });
  await prisma.client.deleteMany({ where: { id: { in: clientIds } } });
  await prisma.district.deleteMany({ where: { id: districtId } });
  await prisma.agent.deleteMany({ where: { id: directorId } });
});

describe.each([["заявка", lead], ["звонок", call]] as const)("%s при занятой базе: карточка ровно одна", (_name, create) => {
  it("все соединения заняты около четырёх секунд", async () => {
    const phone = freshPhone();
    let busy: Promise<unknown> = Promise.resolve();
    beforeCreate = async () => { busy = occupyPool(4.3); await later(250); };
    const id = await create(phone);
    beforeCreate = null;
    await busy;
    if (id) clientIds.push(id);
    expect((await findPhoneOwners([phone])).map((o) => o.id)).toEqual([id]);
  });

  it("этот номер в ту же минуту пишут карточке, которую девять секунд держит объединение", async () => {
    const phone = freshPhone();
    const other = (await makeClient()).id;
    const held = await holdRows("Client", [other]);
    const append = appendFreeExtraPhones(other, [phone]).catch(() => []);
    await waitBlocked(1);
    const pending = create(phone).catch((err: unknown) => err);
    await waitBlocked(2);
    await later(9000);
    // Той карточки больше нет — номер остался ничей, и заявка обязана завести свою.
    await held.release((tx) => tx.client.update({ where: { id: other }, data: { deletedAt: new Date() } }));
    expect(await append).toEqual([]);
    const id = await pending;
    if (typeof id === "string") clientIds.push(id);
    expect((await findPhoneOwners([phone])).map((o) => o.id)).toEqual([id]);
  });
});

describe("общий затор", () => {
  it("двенадцать обращений с одним номером ждут занятую карточку: все проходят, карточка одна, чужая заявка не страдает", async () => {
    const phone = freshPhone();
    const other = (await makeClient()).id;
    // Строку держит чужой процесс: все десять соединений этого остаются под заявки, как на работе.
    const outside = new pg.Client({ connectionString: outsideUrl });
    await outside.connect();
    await outside.query("BEGIN");
    await outside.query('SELECT "id" FROM "Client" WHERE "id" = $1 FOR UPDATE', [other]);
    const append = appendFreeExtraPhones(other, [phone]).catch(() => []);
    await later(300);
    const same = Array.from({ length: 12 }, (_, i) => (i % 2 ? call : lead)(phone).catch((err: unknown) => String(err)));
    await later(1500);
    let strangerDone = 0;
    const stranger = lead(freshPhone()).catch((err: unknown) => String(err)).finally(() => { strangerDone = Date.now(); });
    await later(7500);
    await outside.query('UPDATE "Client" SET "deletedAt" = now() WHERE "id" = $1', [other]);
    await outside.query("COMMIT");
    const released = Date.now();
    await outside.end();
    const ids = await Promise.all(same);
    const strangerId = await stranger;
    clientIds.push(...[...ids, strangerId].filter((id): id is string => typeof id === "string"));
    expect(await append).toEqual([]);
    expect([...new Set(ids)]).toEqual((await findPhoneOwners([phone])).map((o) => o.id));
    expect(await prisma.client.count({ where: { phone } })).toBe(1);
    expect(strangerId).toMatch(/^[0-9a-f-]{36}$/);
    // Дольше самой блокировки ждать нечего: раньше пул стоял ещё 20 секунд.
    expect(strangerDone - released).toBeLessThan(4000);
    expect(Date.now() - released).toBeLessThan(8000);
  });
});

describe("дверь номера", () => {
  it("срок вышел один раз — работа повторяется с начала; чужая ошибка не повторяется", async () => {
    let runs = 0;
    const timeout = Object.assign(new Error("Transaction already closed"), { code: "P2028" });
    expect(await withClientPhones([freshPhone()], async () => { if (++runs === 1) throw timeout; return runs; })).toBe(2);
    runs = 0;
    await expect(withClientPhones([freshPhone()], async () => { runs += 1; throw timeout; })).rejects.toThrow("already closed");
    expect(runs).toBe(2);
    runs = 0;
    // Оба вида отказа пула: нет свободного места; место есть, но соединение не открылось за срок.
    for (const text of ["timeout exceeded when trying to connect", "Connection terminated due to connection timeout"]) {
      runs = 0;
      expect(await withClientPhones([], async () => { if (++runs === 1) throw new Error(text); return runs; })).toBe(2);
    }
    runs = 0;
    await expect(withClientPhones([], async () => { runs += 1; throw new Error("своя ошибка"); })).rejects.toThrow("своя ошибка");
    expect(runs).toBe(1);
  });
});

describe("разбор звонка с запасного номера давнего клиента", () => {
  async function qualify(phone: string) {
    const row = await prisma.incomingCall.create({ data: { channelId: `busy-${RUN}-${callIds.length}`, phone, answered: true } });
    callIds.push(row.id);
    return qualifyIncomingCall({ callId: row.id, operatorId: null, data: { kind: "BUYER", requirementsNotes: "одна фраза", budgetMax: 10, desiredRooms: 3 } });
  }
  const card = (id: string) => prisma.client.findUniqueOrThrow({ where: { id }, select: { requirementsNotes: true, budgetMin: true, budgetMax: true, desiredRooms: true, assignedAgentId: true, fullName: true } });

  it("заметки, бюджет и ответственный остаются, пустое заполняется, сказанное видно в хронологии", async () => {
    const extra = freshPhone();
    const old = await makeClient({ extraPhones: [extra], requirementsNotes: "Давние заметки агента", budgetMax: 90000 });
    expect(await qualify(extra)).toMatchObject({ clientId: old.id });
    expect(await card(old.id)).toMatchObject({ requirementsNotes: "Давние заметки агента", desiredRooms: 3, assignedAgentId: directorId, fullName: old.fullName });
    expect(Number((await card(old.id)).budgetMax)).toBe(90000);
    const [note] = await prisma.interaction.findMany({ where: { clientId: old.id, notes: { contains: "одна фраза" } } });
    // Бюджет не записан — он виден в хронологии; комнаты легли в пустое поле, и повторять их незачем.
    expect(note.notes).toContain("в карточке оставлено прежнее: бюджет до 10 сомони");
    expect(note.notes).not.toContain("комнат");
  });

  it("район, комнаты и тип, отличные от карточки, тоже видны в хронологии", async () => {
    const extra = freshPhone();
    const other = await prisma.district.create({ data: { name: `Другой район ${RUN}` } });
    const old = await makeClient({ extraPhones: [extra], desiredDistrictId: districtId, desiredRooms: 5, desiredType: "HOUSE", budgetMax: 10 });
    const row = await prisma.incomingCall.create({ data: { channelId: `busy-${RUN}-other`, phone: extra, answered: true } });
    callIds.push(row.id);
    await qualifyIncomingCall({ callId: row.id, operatorId: null, data: { kind: "BUYER", budgetMax: 10, desiredDistrictId: other.id, desiredRooms: 3, desiredType: "APARTMENT" } });
    expect(await prisma.client.findUnique({ where: { id: old.id } })).toMatchObject({ desiredDistrictId: districtId, desiredRooms: 5, desiredType: "HOUSE" });
    const note = await prisma.interaction.findFirst({ where: { clientId: old.id, notes: { contains: "оставлено прежнее" } } });
    // Бюджет совпал с карточкой — его в строке нет.
    expect(note?.notes).toContain(`оставлено прежнее: район Другой район ${RUN}, комнат 3, тип квартира`);
    await prisma.district.delete({ where: { id: other.id } });
  });

  it("у новой карточки всё из разговора записывается", async () => {
    const result = await qualify(freshPhone());
    const id = "clientId" in result ? result.clientId : "";
    clientIds.push(id);
    expect(await card(id)).toMatchObject({ requirementsNotes: "одна фраза", desiredRooms: 3 });
  });
});

describe("номер WhatsApp", () => {
  it("пока номер записывают другой карточке, автоматика ждёт и вторым хозяином не делает", async () => {
    const [a, b] = [(await makeClient()).id, (await makeClient()).id];
    const phone = freshPhone();
    const held = await holdRows("Client", [a]);
    const edited = auth(request(app).patch(`/api/v1/clients/${a}`)).send({ extraPhones: [phone] }).then((r) => r.status);
    await waitBlocked(1);
    const remembered = rememberWhatsAppPhone(b, phone);
    await waitBlocked(2, 1500);
    await held.release();
    expect(await edited).toBe(200);
    await remembered;
    expect((await findPhoneOwners([phone])).map((o) => o.id)).toEqual([a]);
  });

  it("повторная заявка дописывает номер WhatsApp в пустое поле, а чужой — нет", async () => {
    const own = freshPhone();
    const first = await makeClient();
    const taken = (await makeClient({ extraPhones: [freshPhone()] })).extraPhones[0];
    const again = (whatsappPhone: string) => createLeadFromChannel({ fullName: "Повтор", phone: first.phone, whatsappPhone, source: "WHATSAPP", kind: "BUYER" });
    await again(taken);
    expect((await prisma.client.findUniqueOrThrow({ where: { id: first.id } })).whatsappPhone).toBeNull();
    await again(own);
    expect((await prisma.client.findUniqueOrThrow({ where: { id: first.id } })).whatsappPhone).toBe(own);
  });
});

describe("правка карточки", () => {
  it("места поиска: пока список сокращают, прежний длинный вернуть нельзя", async () => {
    const place = (n: number) => ({ lat: 38.5 + n / 100, lng: 68.7 + n / 100, radiusM: 1000, label: `Место ${n}` });
    const six = [1, 2, 3, 4, 5, 6].map(place);
    const { id } = await makeClient({ desiredPlaces: { create: six } });
    const held = await holdRows("Client", [id]);
    const long = auth(request(app).patch(`/api/v1/clients/${id}`)).send({ desiredPlaces: six }).then((r) => r.status);
    await waitBlocked(1);
    await held.release((tx) => tx.clientDesiredPlace.deleteMany({ where: { clientId: id, label: { in: ["Место 1", "Место 2"] } } }));
    expect(await long).toBe(400);
    expect(await prisma.clientDesiredPlace.count({ where: { clientId: id } })).toBe(4);
  });

  it("номер продавца правят и в объекте, и в карточке: записи не запирают друг друга", async () => {
    const seller = await makeClient({ kind: "SELLER" });
    const property = await prisma.property.create({ data: { title: `Объект базы ${RUN}`, type: "APARTMENT", areaSqm: 50, price: 40000, currency: "TJS", districtId, address: "Занятая, 1",
      condition: "GOOD", status: "EDITING", intakeAgentId: directorId, createdById: directorId, ownerContact: seller.phone, sellerClientId: seller.id } });
    const held = await holdRows("Client", [seller.id]);
    const fromCard = auth(request(app).patch(`/api/v1/clients/${seller.id}`)).send({ phone: freshPhone() }).then((r) => r.status);
    await waitBlocked(1);
    const fromProperty = auth(request(app).patch(`/api/v1/properties/${property.id}`)).send({ ownerContact: freshPhone(), price: 41000 }).then((r) => r.status);
    await waitBlocked(2);
    await held.release();
    const released = Date.now();
    expect(await Promise.all([fromCard, fromProperty])).toEqual([200, 200]);
    // Взаимную блокировку Postgres разбирает только через секунду (deadlock_timeout).
    expect(Date.now() - released).toBeLessThan(1000);
  });
});
