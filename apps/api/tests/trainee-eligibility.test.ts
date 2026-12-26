/**
 * Режим «Стажёр» (29.11.2026): одна дверь «может ли сотрудник получать реальных клиентов»
 * и сеть записи/чтения в db.ts (lib/trainee/trainingScope.ts). База нужна.
 */
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { prisma } from "../src/db.js";
import { runAsActor } from "../src/lib/requestActor.js";
import { acceptingLeadsWhere } from "../src/services/leads/selection.js";
import { checkManualAssignTarget } from "../src/lib/manualAssignTarget.js";
import { canReceiveRealClients, isTraineeAgent } from "../src/lib/trainee/eligibility.js";
import { invalidateTrainingScopeCache, isTrainingPhone, trainingPhone } from "../src/lib/trainee/trainingScope.js";
import { buildContactFooter } from "../src/lib/reelsCaptionTemplate.js";

const runId = String(Date.now()).slice(-6);
let traineeId = "";
let agentId = "";
const clientIds: string[] = [];

beforeAll(async () => {
  const trainee = await prisma.agent.create({
    data: { fullName: "Стажёр Тест", phone: `+992930${runId}`, role: "AGENT", passwordHash: "x", isTrainee: true, traineeSince: new Date() },
  });
  const agent = await prisma.agent.create({ data: { fullName: "Агент Тест", phone: `+992931${runId}`, role: "AGENT", passwordHash: "x" } });
  traineeId = trainee.id;
  agentId = agent.id;
  invalidateTrainingScopeCache();
}, 120_000);

afterAll(async () => {
  await prisma.client.deleteMany({ where: { id: { in: clientIds } } });
  await prisma.agent.deleteMany({ where: { id: { in: [traineeId, agentId] } } });
  invalidateTrainingScopeCache();
});

describe("одна дверь", () => {
  it("canReceiveRealClients и isTraineeAgent", async () => {
    expect(canReceiveRealClients({ isActive: true, isTrainee: true })).toBe(false);
    expect(canReceiveRealClients({ isActive: true, isTrainee: false })).toBe(true);
    expect(canReceiveRealClients({ isActive: false, isTrainee: false })).toBe(false);
    expect(await isTraineeAgent(traineeId)).toBe(true);
    expect(await isTraineeAgent(agentId)).toBe(false);
  });

  it("очередь лидов стажёра не видит", async () => {
    const ids = (await prisma.agent.findMany({ where: { ...acceptingLeadsWhere(), id: { in: [traineeId, agentId] } }, select: { id: true } })).map((a) => a.id);
    expect(ids).not.toContain(traineeId);
  });

  it("ручная передача стажёру — отказ с понятным текстом", async () => {
    const res = await checkManualAssignTarget(traineeId);
    expect(res.ok).toBe(false);
    if (!res.ok) expect(res.error).toMatch(/стажёр/i);
  });

  it("номер стажёра в подписи поста не появляется", () => {
    const footer = buildContactFooter({ fullName: "Стажёр Тест", phone: `+992930${runId}`, isTrainee: true } as never);
    expect(footer).not.toContain(`930${runId}`);
  });
});

describe("дверь записи и чтения", () => {
  it("реальная карточка на стажёра не записывается (create и update)", async () => {
    const c = await prisma.client.create({
      data: { fullName: "Живой клиент", phone: `+992932${runId}`, source: "WEBSITE", assignedAgentId: traineeId },
    });
    clientIds.push(c.id);
    expect(c.assignedAgentId).toBeNull();
    expect(c.isTraining).toBe(false);
    const u = await prisma.client.update({ where: { id: c.id }, data: { assignedAgentId: traineeId } });
    expect(u.assignedAgentId).toBeNull();
    const ok = await prisma.client.update({ where: { id: c.id }, data: { assignedAgentId: agentId } });
    expect(ok.assignedAgentId).toBe(agentId);
  });

  it("стажёр с живым номером получает отказ; учебная карточка (+000) — его", async () => {
    await expect(runAsActor(traineeId, async () =>
      await prisma.client.create({ data: { fullName: "Живой от стажёра", phone: `+992933${runId}`, source: "WEBSITE" } }),
    )).rejects.toThrow(/Стажёр не заводит настоящих клиентов/);
    expect(await prisma.client.count({ where: { phone: `+992933${runId}` } })).toBe(0);
    const c = await runAsActor(traineeId, async () =>
      await prisma.client.create({ data: { fullName: "Учебный", phone: trainingPhone(), source: "WEBSITE" } }),
    );
    clientIds.push(c.id);
    expect(c.isTraining).toBe(true);
    expect(c.assignedAgentId).toBe(traineeId);
    expect(isTrainingPhone(c.phone)).toBe(true);
  });

  it("отчёты не видят учебную, стажёр и ссылка по id — видят", async () => {
    invalidateTrainingScopeCache();
    const training = clientIds[1];
    const systemCount = await prisma.client.count({ where: { id: { in: clientIds } } });
    expect(systemCount).toBe(1);
    const asTrainee = await runAsActor(traineeId, async () => await prisma.client.count({ where: { id: { in: clientIds } } }));
    expect(asTrainee).toBe(2);
    expect(await prisma.client.findFirst({ where: { id: training } })).not.toBeNull();
    expect(await prisma.client.count({ where: { id: { in: clientIds }, isTraining: true } })).toBe(1);
    const grouped = await prisma.client.groupBy({ by: ["isTraining"], where: { id: { in: clientIds } }, _count: true });
    expect(grouped.map((g) => g.isTraining)).toEqual([false]);
  });

  it("updateMany на стажёра трогает только учебные", async () => {
    const res = await prisma.client.updateMany({ where: { id: { in: clientIds } }, data: { assignedAgentId: traineeId } });
    expect(res.count).toBe(1);
    const real = await prisma.client.findUnique({ where: { id: clientIds[0] } });
    expect(real?.assignedAgentId).toBe(agentId);
  });
});

/**
 * Внутри открытой транзакции кеш учебного режима не обновляют вторым соединением (26.12.2026): это запирало пул. Защита
 * при этом та же: стажёра, назначенного другим процессом (сброс кеша сюда не дошёл), узнают в срок.
 */
describe("учебный режим внутри транзакции", () => {
  let shift = 0;
  const realNow = Date.now.bind(Date);
  const fresh: string[] = [];
  beforeAll(() => { vi.spyOn(Date, "now").mockImplementation(() => realNow() + shift); });
  afterAll(async () => {
    vi.restoreAllMocks();
    invalidateTrainingScopeCache();
    await prisma.agent.deleteMany({ where: { id: { in: fresh } } });
  });
  /** Кеш прогрет, потом «в другом процессе» появился стажёр, и прошло `age` мс. */
  async function appointedElsewhere(age: number): Promise<string> {
    invalidateTrainingScopeCache();
    await prisma.client.count({ where: { phone: "нет" } });
    const a = await prisma.agent.create({ data: { fullName: "Свежий стажёр", phone: `+99293${fresh.length}4${runId.slice(-5)}`, role: "AGENT", passwordHash: "x", isTrainee: true } });
    fresh.push(a.id);
    shift += age;
    return a.id;
  }
  const assignInTx = (agent: string) => prisma.$transaction(async (tx) => {
    const c = await tx.client.create({ data: { fullName: "Живой клиент", phone: `+99293${clientIds.length % 10}5${String(realNow()).slice(-5)}`, source: "PHONE_CALL", assignedAgentId: agent } });
    clientIds.push(c.id);
    return c.assignedAgentId;
  });

  it("процесс давно не читал настройки: новый стажёр живого клиента не получает сразу", async () => {
    expect(await assignInTx(await appointedElsewhere(60_000))).toBeNull();
  });

  it("кеша нет: читает сама транзакция", async () => {
    const trainee = await appointedElsewhere(0);
    invalidateTrainingScopeCache();
    expect(await assignInTx(trainee)).toBeNull();
  });

  it("кеш чуть устарел: обновляется в фоне, следующая запись уже знает стажёра", async () => {
    const trainee = await appointedElsewhere(6_000);
    await assignInTx(agentId);
    await vi.waitFor(async () => expect(await assignInTx(trainee)).toBeNull());
  });

  it("выпустили и сбросили кеш: живой клиент снова записывается; сброс не перебивает чтение, начатое до него", async () => {
    const graduate = await appointedElsewhere(60_000);
    const before = prisma.client.count({ where: { phone: "нет" } });
    await prisma.agent.update({ where: { id: graduate }, data: { isTrainee: false } });
    invalidateTrainingScopeCache();
    await before;
    expect(await assignInTx(graduate)).toBe(graduate);
  });

  it("учебная карточка стажёра из транзакции остаётся учебной и в той же транзакции реальному агенту не уходит", async () => {
    invalidateTrainingScopeCache();
    const card = await runAsActor(traineeId, () => prisma.$transaction(async (tx) => {
      const c = await tx.client.create({ data: { fullName: "Учебная в транзакции", phone: trainingPhone(), source: "WALK_IN" } });
      clientIds.push(c.id);
      return tx.client.update({ where: { id: c.id }, data: { assignedAgentId: agentId } });
    }));
    expect(card).toMatchObject({ isTraining: true, assignedAgentId: traineeId });
    // В отчётах и счётчиках её нет.
    expect(await prisma.client.count({ where: { fullName: "Учебная в транзакции" } })).toBe(0);
  });
});

describe("ревью 29.11: живые номера, пакетное создание, Шабнам от имени сотрудника", () => {
  const extra: string[] = [];
  afterAll(async () => {
    await prisma.client.deleteMany({ where: { id: { in: extra } } });
  });

  it("живой номер на учебную карточку не ставится ни в одно из трёх полей: отказ, а не тихая подмена", async () => {
    for (const data of [{ whatsappPhone: `+992938${runId}` }, { extraPhones: [`+992939${runId}`] }]) {
      await expect(runAsActor(traineeId, async () =>
        await prisma.client.create({ data: { fullName: "Учебный 2", phone: trainingPhone(), source: "WEBSITE", ...data } }),
      )).rejects.toThrow(/РОП/);
    }
    const c = await runAsActor(traineeId, async () =>
      await prisma.client.create({ data: { fullName: "Учебный 2", phone: trainingPhone(), source: "WEBSITE" } }),
    );
    extra.push(c.id);
    expect(c.isTraining).toBe(true);
    for (const data of [{ phone: `+992937${runId}` }, { whatsappPhone: `+992938${runId}` }, { extraPhones: { set: [`+992939${runId}`] } }]) {
      await expect(runAsActor(traineeId, async () => await prisma.client.update({ where: { id: c.id }, data }))).rejects.toThrow(/РОП/);
    }
    const u = await prisma.client.update({ where: { id: c.id }, data: { whatsappPhone: null } });
    expect(isTrainingPhone(u.phone)).toBe(true);
    // Отметку учебной не снять и не поставить правкой.
    const flip = await prisma.client.update({ where: { id: c.id }, data: { isTraining: false } });
    expect(flip.isTraining).toBe(true);
  });

  it("учебная карточка с местами на карте и районом не падает (вложенный create рядом с голым id)", async () => {
    const district = await prisma.district.create({ data: { name: `Тестовый район ${runId}` } });
    try {
      const c = await runAsActor(traineeId, async () =>
        await prisma.client.create({
          data: {
            fullName: "Учебный с местами", phone: trainingPhone(), source: "WEBSITE", desiredDistrictId: district.id,
            desiredPlaces: { create: [{ lat: 38.56, lng: 68.78, radiusM: 500 }] },
          },
        }),
      );
      extra.push(c.id);
      expect(c.assignedAgentId).toBe(traineeId);
      expect(c.desiredDistrictId).toBe(district.id);
    } finally {
      await prisma.client.deleteMany({ where: { desiredDistrictId: district.id } });
      await prisma.district.delete({ where: { id: district.id } });
    }
  });

  it("POST /clients от стажёра — 403 с понятным текстом", async () => {
    const { default: request } = await import("supertest");
    const { app } = await import("../src/app.js");
    const { signAccessToken } = await import("../src/auth/jwt.js");
    const token = signAccessToken({ sub: traineeId, role: "AGENT" } as never);
    const res = await request(app).post("/api/v1/clients").set("Authorization", `Bearer ${token}`)
      .send({ fullName: "Живой клиент", phone: `+992943${runId}`, kind: "BUYER", source: "PHONE_CALL" });
    expect(res.status).toBe(403);
    expect(res.body.error).toMatch(/Стажёр не заводит настоящих клиентов/);
    expect(await prisma.client.count({ where: { phone: `+992943${runId}` } })).toBe(0);
  }, 120_000);

  it("поиск по номеру не находит учебную карточку, даже если живой номер туда попал в обход двери", async () => {
    const { findPhoneOwners } = await import("../src/lib/clientPhones.js");
    const { findClientByPhoneDigits } = await import("../src/lib/whatsappPhone.js");
    const id = extra[0];
    await prisma.$executeRaw`UPDATE "Client" SET "extraPhones" = ARRAY[${`+992940${runId}`}] WHERE id = ${id}`;
    expect((await findPhoneOwners([`+992940${runId}`], { includeDeleted: true })).map((r) => r.id)).not.toContain(id);
    expect(await findClientByPhoneDigits(`+992940${runId}`)).toBeNull();
  });

  it("createMany и createManyAndReturn не кладут реальную карточку на стажёра", async () => {
    await prisma.client.createMany({ data: [{ fullName: "Пакет 1", phone: `+992941${runId}`, source: "WEBSITE", assignedAgentId: traineeId }] });
    const fromTrainee = await runAsActor(traineeId, async () =>
      await prisma.client.createManyAndReturn({ data: [{ fullName: "Пакет 2", phone: `+992942${runId}`, source: "WEBSITE", assignedAgentId: traineeId, isTraining: true }] }),
    );
    const rows = await prisma.client.findMany({ where: { phone: { in: [`+992941${runId}`, `+992942${runId}`] } }, select: { id: true, assignedAgentId: true, isTraining: true, phone: true } });
    extra.push(...rows.map((r) => r.id));
    expect(rows).toHaveLength(2);
    for (const r of rows) {
      expect(r.assignedAgentId).toBeNull();
      expect(r.isTraining).toBe(false);
    }
    expect(fromTrainee[0].phone).toBe(`+992942${runId}`);
  });

  it("вложенная запись clients через сотрудника стажёру не проходит", async () => {
    const real = (await prisma.client.findUnique({ where: { phone: `+992941${runId}` }, select: { id: true } }))!.id;
    await prisma.agent.update({ where: { id: traineeId }, data: { clients: { connect: [{ id: real }] } } });
    expect((await prisma.client.findUnique({ where: { id: real } }))?.assignedAgentId).toBeNull();
  });

  it("инструменты Шабнам выполняются от имени сотрудника", async () => {
    const { runAssistantToolPlugin } = await import("../src/ai/assistant/tools/run.js");
    const { currentActorId } = await import("../src/lib/requestActor.js");
    const seen = await runAssistantToolPlugin(
      { name: "probe_actor", level: "A", description: "x", statusPhrase: "x", run: async () => currentActorId() } as never,
      {},
      { id: traineeId, role: "AGENT", surface: "telegram-private", permissions: new Set() } as never,
      {} as never,
    );
    expect(seen).toBe(traineeId);
  });

  it("действующего агента с живыми клиентами стажёром не сделать", async () => {
    const { setTraineeStatus } = await import("../src/lib/trainee/progress.js");
    const res = await setTraineeStatus(agentId, true, null);
    expect(res.ok).toBe(false);
    if (!res.ok) expect(res.error).toMatch(/живых клиент/);
  });
});
