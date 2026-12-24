import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { randomInt } from "node:crypto";

/**
 * СТАЖЁР ЧЕРЕЗ ШАБНАМ И ШАГ «АКАДЕМИЯ» (24.12.2026, владелец: «добавляем человека, говорим, что это стажёр, — лиды ему
 * не идут, СМС со ссылкой на бота, потом Академия (это бот), потом группа Royal Home»; живой случай: стажёра завели
 * обычным агентом и отметили через 4 минуты; «добавь сотрудника <номер> в Академию» — «не нашла такого номера»).
 *
 *  - заведение стажёра: флаг в той же записи (REST и Шабнам — одна дверь), только агент, только директор/админ;
 *  - поиск сотрудника по номеру в любой записи (+992, 0, 00992, +992 0…, хвост из 7 цифр);
 *  - цепочка: после подключения Шабнам — личная ссылка Академии (поддельная Академия на этом компьютере), сразу за
 *    ней группа; Академия недоступна или без ключа — общая ссылка; заблокирован — без ссылки; повтор не дублирует;
 *    рубильник выключен — шага нет;
 *  (стажёр вне очереди станции — tests/agent-incoming-queue.test.ts; Somon — tests/somon-process-pending.test.ts.)
 */

const BOT = "RoyalTestBot";
const BOT_ID = 555_000_333;
const dms: { chatId: string; html: string }[] = [];
let linkNo = 0;
/** Telegram не принимает сообщение со ссылкой в Академию (бот остановлен, сеть). */
let failAcademyDm = false;

process.env.CRM_PUBLIC_URL = "https://crm.test.tj";

vi.mock("../src/telegram/api.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../src/telegram/api.js")>()),
  getBotId: vi.fn(async () => BOT_ID),
  getBotUsername: vi.fn(async () => BOT),
  isTelegramEnabled: vi.fn(() => true),
  removeKeyboard: vi.fn(async () => undefined),
  sendHtmlMessage: vi.fn(async (chatId: string, html: string) => {
    if (failAcademyDm && html.includes("royalhomeacademy_bot")) throw new Error("Forbidden: bot was blocked by the user");
    dms.push({ chatId, html });
    return { message_id: randomInt(1, 1e6) };
  }),
  telegramCall: vi.fn(async (method: string, body: Record<string, unknown>) => {
    if (method === "getChatMember") {
      if (Number(body.user_id) === BOT_ID) return { status: "administrator", can_invite_users: true, can_restrict_members: true };
      return { status: "left" };
    }
    if (method === "createChatInviteLink") {
      linkNo += 1;
      return { invite_link: `https://t.me/+rh${randomInt(1e6, 9e6)}x${linkNo}` };
    }
    return true;
  }),
}));
vi.mock("../src/push.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../src/push.js")>()),
  sendPushToAgents: vi.fn(async () => undefined),
  sendPushToAgent: vi.fn(async () => undefined),
}));

const { prisma } = await import("../src/db.js");
const chain = await import("../src/lib/newcomerChain.js");
const { findStaffByPhone, looksLikeStaffPhone } = await import("../src/lib/agentNameLookup.js");
const { staffNationalNumber, normalizeStaffPhone, staffPhoneLookupForms } = await import("@royal-home/shared");
const { createStaffMember } = await import("../src/lib/staffAdmin.js");
const { deleteAgentsWithTraces } = await import("./helpers/cleanupAgents.js");
const { createStaffTool, TRAINEE_CREATE_REFUSAL, TRAINEE_UNCLEAR_REFUSAL } = await import("../src/ai/assistant/tools/staffWriteTools.js");
const { asksForTrainee } = await import("../src/lib/trainee/traineeWords.js");

const KEY = "a".repeat(40);
const ROYAL = `-100${randomInt(4_000_000_000, 4_999_999_999)}`;
const ids: string[] = [];
const nine = () => `93${randomInt(1_000_000, 9_999_999)}`;
const tgId = () => String(randomInt(100_000_000, 999_999_999));
let prev: Record<string, unknown> | null = null;

/** Поддельная Академия: та же дверь, что у настоящей (POST /api/service/invite, ключ в заголовке). */
type AcademyMode = "ok" | "blocked" | "down" | "bad-link" | "other-bot";
let academyMode: AcademyMode = "ok";
const academyCalls: { key: string | undefined; body: { crmRef?: string; name?: string } }[] = [];
let academy: Server;
async function startAcademy(): Promise<string> {
  academy = createServer((req: IncomingMessage, res: ServerResponse) => {
    let raw = "";
    req.on("data", (c) => (raw += c));
    req.on("end", () => {
      const body = JSON.parse(raw || "{}") as { crmRef?: string; name?: string };
      academyCalls.push({ key: req.headers["x-academy-service-key"] as string | undefined, body });
      const send = (status: number, payload: unknown) => {
        res.writeHead(status, { "Content-Type": "application/json" });
        res.end(JSON.stringify(payload));
      };
      if (req.headers["x-academy-service-key"] !== KEY) return send(401, { error: "auth" });
      if (academyMode === "down") return send(500, { error: "internal" });
      if (academyMode === "blocked") return send(409, { error: "blocked", message: "blocked" });
      if (academyMode === "bad-link") return send(200, { result: "created", link: "https://evil.example/x" });
      if (academyMode === "other-bot") return send(200, { result: "created", link: "https://t.me/some_other_bot?start=code12345" });
      send(200, { result: "created", link: `https://t.me/royalhomeacademy_bot?start=code${String(body.crmRef).slice(-8)}` });
    });
  });
  await new Promise<void>((r) => academy.listen(0, "127.0.0.1", () => r()));
  return `http://127.0.0.1:${(academy.address() as { port: number }).port}`;
}

async function makeAgent(extra: Record<string, unknown> = {}) {
  const a = await prisma.agent.create({ data: { fullName: `Новичок ${randomInt(1, 1e6)}`, phone: `+992${nine()}`, role: "AGENT", ...extra } });
  ids.push(a.id);
  return a;
}
/** Новичок, уже подключивший Шабнам: цепочка сразу идёт к Академии и группам. */
async function linkedNewcomer() {
  const tg = tgId();
  const a = await makeAgent({ telegramChatId: tg, telegramUserId: tg });
  return { a, tg };
}

beforeAll(async () => {
  prev = await prisma.settings.findUnique({ where: { id: "singleton" }, select: { newcomerGroupChatIds: true, welcomeChainEnabled: true, newcomerAcademyStepEnabled: true } });
  const data = { newcomerGroupChatIds: [ROYAL], welcomeChainEnabled: true, newcomerAcademyStepEnabled: true };
  await prisma.settings.upsert({ where: { id: "singleton" }, create: { id: "singleton", ...data }, update: data });
  process.env.ACADEMY_SERVICE_URL = await startAcademy();
  process.env.ACADEMY_SERVICE_KEY = KEY;
});

afterAll(async () => {
  delete process.env.ACADEMY_SERVICE_URL;
  delete process.env.ACADEMY_SERVICE_KEY;
  await new Promise<void>((r) => academy.close(() => r()));
  if (prev) await prisma.settings.update({ where: { id: "singleton" }, data: prev as never });
  await prisma.newcomerOnboarding.deleteMany({ where: { agentId: { in: ids } } });
  await prisma.telegramGroupInvite.deleteMany({ where: { agentId: { in: ids } } });
  await prisma.smsMessage.deleteMany({ where: { agentId: { in: ids } } });
  await deleteAgentsWithTraces(ids);
});

beforeEach(() => {
  dms.length = 0;
  academyCalls.length = 0;
  academyMode = "ok";
  failAcademyDm = false;
  process.env.ACADEMY_SERVICE_URL = process.env.ACADEMY_SERVICE_URL ?? "";
  process.env.ACADEMY_SERVICE_KEY = KEY;
});

describe("номер сотрудника в любой записи", () => {
  it("staffNationalNumber: +992, 992, 0, девять цифр, 00992, +992 0…; чужое и обрывок — нет", () => {
    const n = "931234567";
    for (const raw of [`+992 ${n}`, `992${n}`, `0${n}`, n, `00992 ${n}`, `00 992 93 123 45 67`, `+992 0${n}`, `9920${n}`]) {
      expect(staffNationalNumber(raw), raw).toBe(n);
      expect(normalizeStaffPhone(raw), raw).toBe(`+992${n}`);
      expect(staffPhoneLookupForms(raw), raw).toContain(`+992${n}`);
    }
    expect(staffNationalNumber("+7 916 123 45 67")).toBeNull();
    expect(staffNationalNumber("1234567")).toBeNull();
    expect(staffPhoneLookupForms(`+992${n}`)).toContain(`00992${n}`); // так ложился номер с «00» до 24.12.2026
  });

  it("findStaffByPhone: полный номер в любой записи, хвост из 7 цифр, несколько — список, имя — не номер", async () => {
    const n = nine();
    const a = await makeAgent({ phone: `+992${n}` });
    const legacy = await makeAgent({ phone: `00992${nine()}` }); // записан до правки как «иностранный»
    for (const raw of [`00${"992"}${n}`, `0${n}`, n, `+992 ${n.slice(0, 2)} ${n.slice(2, 5)} ${n.slice(5)}`, `+9920${n}`]) {
      expect(await findStaffByPhone(raw), raw).toEqual({ kind: "one", agent: { id: a.id, fullName: a.fullName } });
    }
    expect(await findStaffByPhone(n.slice(2))).toMatchObject({ kind: "one", agent: { id: a.id } }); // последние 7 цифр
    const legacyNine = legacy.phone.slice(5);
    expect(await findStaffByPhone(`+992${legacyNine}`)).toMatchObject({ kind: "one", agent: { id: legacy.id } });
    expect(looksLikeStaffPhone("Саида")).toBe(false);
    expect(looksLikeStaffPhone("12345")).toBe(false);
    expect(await findStaffByPhone("99999999999999")).toEqual({ kind: "none" });
    // уволенный «удалён, история сохранена» не находится никогда
    const gone = await makeAgent({ phone: `+992${nine()}-deleted:${Date.now()}`, isActive: false });
    expect(await findStaffByPhone(gone.phone.slice(4, 13), { includeInactive: true })).toEqual({ kind: "none" });
  });
});

describe("заведение стажёра — одна дверь для CRM и Шабнам", () => {
  let director: { id: string };
  let manager: { id: string };
  beforeAll(async () => {
    director = await makeAgent({ role: "DIRECTOR", fullName: `Директор ${randomInt(1, 1e6)}` });
    manager = await makeAgent({ role: "HEAD_OF_SALES", fullName: `РОП ${randomInt(1, 1e6)}` });
    // заведение запускает цепочку новичка в фоне: здесь она не нужна (СМС)
    await prisma.settings.update({ where: { id: "singleton" }, data: { welcomeChainEnabled: false } });
  });
  afterAll(async () => {
    await prisma.settings.update({ where: { id: "singleton" }, data: { welcomeChainEnabled: true } });
  });
  const actor = (a: { id: string }, role: string) => ({ id: a.id, role, can: () => true });

  it("стажёр: флаг и дата в той же записи; ответ говорит «стажёр»", async () => {
    const n = nine();
    const out = await createStaffMember(actor(director, "DIRECTOR"), { fullName: "Стажёр Первый", phone: `00992${n}`, role: "AGENT", isTrainee: true });
    expect(out.ok).toBe(true);
    const body = (out as { body: { id: string; isTrainee: boolean; phone: string } }).body;
    ids.push(body.id);
    expect(body.isTrainee).toBe(true);
    expect(body.phone).toBe(`+992${n}`); // «00» — тот же номер, что +992
    const row = await prisma.agent.findUniqueOrThrow({ where: { id: body.id }, select: { isTrainee: true, traineeSince: true } });
    expect(row.isTrainee).toBe(true);
    expect(row.traineeSince).not.toBeNull();
    // повтор с другой записью номера — «уже существует»
    const dup = await createStaffMember(actor(director, "DIRECTOR"), { fullName: "Стажёр Первый", phone: `0${n}`, role: "AGENT", isTrainee: true });
    expect(dup).toMatchObject({ ok: false, status: 409 });
  });

  it("стажёр — только агент; ставит директор или администратор; без флага — обычный агент", async () => {
    const notAgent = await createStaffMember(actor(director, "DIRECTOR"), { fullName: "Не агент", phone: `+992${nine()}`, role: "MANAGER", isTrainee: true });
    expect(notAgent).toMatchObject({ ok: false, status: 400 });
    const byRop = await createStaffMember(actor(manager, "HEAD_OF_SALES"), { fullName: "От РОПа", phone: `+992${nine()}`, role: "AGENT", isTrainee: true });
    expect(byRop).toMatchObject({ ok: false, status: 403 });
    const plain = await createStaffMember(actor(director, "DIRECTOR"), { fullName: "Обычный Агент", phone: `+992${nine()}`, role: "AGENT" });
    expect(plain.ok).toBe(true);
    const id = (plain as { body: { id: string } }).body.id;
    ids.push(id);
    expect((await prisma.agent.findUniqueOrThrow({ where: { id }, select: { isTrainee: true } })).isTrainee).toBe(false);
  });

  it("PATCH не умеет ставить «стажёр» (флаг меняет только дверь setTraineeStatus)", async () => {
    const { agentUpdateSchema } = await import("@royal-home/shared");
    expect("isTrainee" in agentUpdateSchema.shape).toBe(false);
  });
});

describe("шаг «Академия» в цепочке новичка", () => {
  it("личная ссылка Академии, сразу за ней группа; в Академию ушли только id и имя", async () => {
    const { a, tg } = await linkedNewcomer();
    expect(await chain.startNewcomerChain(a.id)).toBe("linked");
    expect(academyCalls).toHaveLength(1);
    expect(academyCalls[0]!.key).toBe(KEY);
    expect(academyCalls[0]!.body).toEqual({ crmRef: a.id, name: a.fullName });
    const mine = dms.filter((d) => d.chatId === tg);
    expect(mine[0]!.html).toContain("Академия");
    expect(mine[0]!.html).toContain("https://t.me/royalhomeacademy_bot?start=code");
    const invite = await prisma.telegramGroupInvite.findFirstOrThrow({ where: { agentId: a.id, chatId: ROYAL, status: "pending" } });
    expect(mine[1]!.html).toContain("Следующий шаг");
    expect(mine[1]!.html).toContain(invite.inviteLink);
    expect(mine[1]!.html).not.toContain("Здравствуйте"); // приветствие одно — в сообщении про Академию
    const row = await prisma.newcomerOnboarding.findUniqueOrThrow({ where: { agentId: a.id } });
    expect(row.academySentAt).not.toBeNull();
    expect(row.status).toBe("in_groups");
  });

  it("повтор «пришли ссылки ещё раз» Академию второй раз не шлёт; напоминание — тоже", async () => {
    const { a } = await linkedNewcomer();
    await chain.startNewcomerChain(a.id);
    academyCalls.length = 0;
    await chain.resendNewcomerLinks(a.id);
    await prisma.newcomerOnboarding.update({ where: { agentId: a.id }, data: { stepAt: new Date(Date.now() - 2 * 24 * 3600_000) } });
    await chain.nudgeNewcomers();
    expect(academyCalls).toHaveLength(0);
  });

  it("Академия не отвечает или прислала чужую ссылку — общая ссылка «Подать заявку», цепочка идёт дальше", async () => {
    for (const mode of ["down", "bad-link", "other-bot"] as const) {
      academyMode = mode;
      dms.length = 0;
      const { a, tg } = await linkedNewcomer();
      await chain.startNewcomerChain(a.id);
      const mine = dms.filter((d) => d.chatId === tg);
      expect(mine[0]!.html, mode).toContain("https://t.me/royalhomeacademy_bot?startapp=home");
      expect(mine[0]!.html, mode).toContain("Дархост фиристодан");
      expect(mine[0]!.html, mode).not.toContain("evil.example");
      expect(mine[0]!.html, mode).not.toContain("some_other_bot");
      expect(await prisma.telegramGroupInvite.count({ where: { agentId: a.id, chatId: ROYAL } }), mode).toBe(1);
    }
  });

  it("без ключа связи — общая ссылка, в Академию не ходим", async () => {
    delete process.env.ACADEMY_SERVICE_KEY;
    const { a, tg } = await linkedNewcomer();
    await chain.startNewcomerChain(a.id);
    expect(academyCalls).toHaveLength(0);
    expect(dms.find((d) => d.chatId === tg)!.html).toContain("startapp=home");
  });

  it("заблокирован в Академии — ссылки в Академию нет, группа есть, причина записана", async () => {
    academyMode = "blocked";
    const { a, tg } = await linkedNewcomer();
    await chain.startNewcomerChain(a.id);
    const mine = dms.filter((d) => d.chatId === tg);
    expect(mine.some((d) => d.html.includes("royalhomeacademy_bot"))).toBe(false);
    expect(mine[0]!.html).toContain("Здравствуйте"); // первое сообщение — приветствие и группа
    expect(await prisma.telegramGroupInvite.count({ where: { agentId: a.id, chatId: ROYAL } })).toBe(1);
    const row = await prisma.newcomerOnboarding.findUniqueOrThrow({ where: { agentId: a.id } });
    expect(row.academyError).toBe(chain.ACADEMY_BLOCKED_REASON);
    // Решение Академии: напоминание через сутки в Академию не ходит.
    academyCalls.length = 0;
    await prisma.newcomerOnboarding.update({ where: { agentId: a.id }, data: { stepAt: new Date(Date.now() - 2 * 24 * 3600_000) } });
    await chain.nudgeNewcomers();
    expect(academyCalls.filter((c) => c.body.crmRef === a.id)).toHaveLength(0);
    expect((await prisma.agent.findUniqueOrThrow({ where: { id: a.id } })).academyInvitedAt).toBeNull();
  });

  it("ссылка в Академию не дошла в Telegram: причина видна директору, группа выдана, повтор — на напоминании", async () => {
    failAcademyDm = true;
    const { a, tg } = await linkedNewcomer();
    await chain.startNewcomerChain(a.id);
    let row = await prisma.newcomerOnboarding.findUniqueOrThrow({ where: { agentId: a.id } });
    expect(row.academySentAt).toBeNull();
    expect(row.academyError).toContain("не дошла");
    expect(row.status).toBe("in_groups"); // группа не ждёт Академию
    expect(row.lastError).toBeNull(); // шаг групп свою ошибку чистит, причина Академии живёт отдельно
    const listed = (await chain.listNewcomers()).find((r) => r.agentId === a.id);
    expect(listed?.academyProblem).toContain("не дошла");
    // Telegram снова принимает — напоминание через сутки повторяет и Академию.
    failAcademyDm = false;
    dms.length = 0;
    await prisma.newcomerOnboarding.update({ where: { agentId: a.id }, data: { stepAt: new Date(Date.now() - 2 * 24 * 3600_000) } });
    await chain.nudgeNewcomers();
    const again = dms.filter((d) => d.chatId === tg);
    expect(again.some((d) => d.html.includes("royalhomeacademy_bot?start="))).toBe(true);
    expect(again.find((d) => d.html.includes("royalhomeacademy_bot"))!.html).not.toContain("Здравствуйте"); // не первое сообщение
    row = await prisma.newcomerOnboarding.findUniqueOrThrow({ where: { agentId: a.id } });
    expect(row.academySentAt).not.toBeNull();
    expect(row.academyError).toBeNull();
    expect((await prisma.agent.findUniqueOrThrow({ where: { id: a.id } })).academyInvitedAt).not.toBeNull();
  });

  it("цепочка закончилась, а Академия не дошла — новичок остаётся в списке «кто не подключился»", async () => {
    await prisma.settings.update({ where: { id: "singleton" }, data: { newcomerGroupChatIds: [] } });
    try {
      failAcademyDm = true;
      const { a } = await linkedNewcomer();
      await chain.startNewcomerChain(a.id);
      expect((await prisma.newcomerOnboarding.findUniqueOrThrow({ where: { agentId: a.id } })).status).toBe("done");
      expect((await chain.listNewcomers()).find((r) => r.agentId === a.id)?.academyProblem).toContain("не дошла");
    } finally {
      await prisma.settings.update({ where: { id: "singleton" }, data: { newcomerGroupChatIds: [ROYAL] } });
    }
  });

  it("рубильник «Новичку: ссылка в Академию» выключен — шага нет", async () => {
    await prisma.settings.update({ where: { id: "singleton" }, data: { newcomerAcademyStepEnabled: false } });
    try {
      const { a, tg } = await linkedNewcomer();
      await chain.startNewcomerChain(a.id);
      expect(academyCalls).toHaveLength(0);
      expect(dms.filter((d) => d.chatId === tg).some((d) => d.html.includes("Академия"))).toBe(false);
    } finally {
      await prisma.settings.update({ where: { id: "singleton" }, data: { newcomerAcademyStepEnabled: true } });
    }
  });

  it("директор: «пришли N ссылку в Академию» — подключён: в личку; не подключён: ссылка директору", async () => {
    const { a, tg } = await linkedNewcomer();
    expect(await chain.sendAcademyInvite(a.id)).toEqual({ kind: "telegram", personal: true });
    expect(dms.some((d) => d.chatId === tg && d.html.includes("royalhomeacademy_bot?start="))).toBe(true);
    const offline = await makeAgent();
    const out = await chain.sendAcademyInvite(offline.id);
    expect(out).toMatchObject({ kind: "link", personal: true });
    expect((out as { link: string }).link).toMatch(/^https:\/\/t\.me\/royalhomeacademy_bot\?start=/);
    academyMode = "blocked";
    expect(await chain.sendAcademyInvite(a.id)).toEqual({ kind: "blocked" });
    const owner = await makeAgent({ role: "ADMIN", isOwner: true });
    expect(await chain.sendAcademyInvite(owner.id)).toEqual({ kind: "not_eligible" });
  });
});

/**
 * ЭТАЛОННЫЕ СЦЕНАРИИ «ДОБАВЬ СТАЖЁРА» (24.12.2026): слова руководителя (русский, таджикский, опечатки и голосовой
 * набор) × что передала модель → что делает сервер. Модель здесь не участвует: проверяется защита, которая не даёт
 * модели завести стажёра обычным агентом, и строка «Стажёр: …» на карточке. Живой прогон модели — отдельно.
 */
describe("эталон: «добавь стажёра» через Шабнам", () => {
  type Executor = { parseArgs: (raw: unknown) => unknown; buildPreview: (args: unknown, snap: unknown, actor: unknown) => Promise<{ becomes: Record<string, string>; title: string }> };
  const exec = createStaffTool.executor as unknown as Executor;
  let director: { id: string };
  let rop: { id: string };
  beforeAll(async () => {
    director = await makeAgent({ role: "DIRECTOR", fullName: `Директор эталона ${randomInt(1, 1e6)}` });
    rop = await makeAgent({ role: "HEAD_OF_SALES", fullName: `РОП эталона ${randomInt(1, 1e6)}`, permissions: { granted: ["agents.manage"] } });
  });
  const preview = (who: { id: string }, sourceText: string, args: Record<string, unknown>) =>
    exec.buildPreview(
      exec.parseArgs({ fullName: "Новый Сотрудник", phone: `+992${nine()}`, role: "AGENT", ...args }),
      { phoneTaken: false },
      { agentId: who.id, channel: "telegram", telegramPrivate: true, can: () => true, sourceText },
    );

  type Case = { id: string; text: string; args: Record<string, unknown>; who?: "rop"; expect: "trainee" | "agent" | "not-agent" | "unclear" | "leader-only" | "role" };
  const cases: Case[] = [
    { id: "ru-01", text: "Добавь сотрудника, стажёр Саида 931234567", args: { trainee: true }, expect: "trainee" },
    { id: "ru-02", text: "Добавь сотрудника, стажёр Саида 931234567", args: {}, expect: "unclear" },
    { id: "ru-03", text: "добавь стажера Али, номер 00992931234567", args: {}, expect: "unclear" },
    { id: "ru-04", text: "новичок на обучении, заведи его в CRM", args: {}, expect: "unclear" },
    { id: "ru-05", text: "Добавь агента Али, не стажёр, сразу в работу", args: {}, expect: "agent" },
    { id: "ru-06", text: "Добавь сотрудника Карим, агент", args: {}, expect: "agent" },
    { id: "ru-07", text: "Добавь менеджера Нигина", args: { role: "MANAGER" }, expect: "not-agent" },
    { id: "ru-08", text: "добавь стажёра, но менеджером", args: { role: "MANAGER", trainee: true }, expect: "role" },
    { id: "typo-01", text: "добавь нового сотрудника стою дер Карим", args: {}, expect: "unclear" },
    { id: "typo-02", text: "добавь новый стажор Карим", args: { trainee: true }, expect: "trainee" },
    { id: "typo-03", text: "Шабнам добав сотрудник стаждер", args: {}, expect: "unclear" },
    { id: "tg-01", text: "Корманди нав илова кун, коромӯз, Фарид", args: {}, expect: "unclear" },
    { id: "tg-02", text: "Корманди нав илова кун, коромӯз, Фарид", args: { trainee: true }, expect: "trainee" },
    { id: "tg-03", text: "таҷрибаомӯз илова кун", args: { trainee: true }, expect: "trainee" },
    { id: "tg-04", text: "Агенти нав илова кун, коромӯз нест", args: {}, expect: "agent" },
    { id: "rop-01", text: "добавь стажёра Али", args: { trainee: true }, who: "rop", expect: "leader-only" },
    { id: "rop-02", text: "добавь стажёра Али", args: {}, who: "rop", expect: "leader-only" },
    { id: "rop-03", text: "добавь агента Али", args: {}, who: "rop", expect: "agent" },
    // Ревью #645: ложные срабатывания, явный ответ после уточнения, новые слова.
    { id: "neg-01", text: "стажёр не нужен, добавь Али агентом", args: {}, expect: "agent" },
    { id: "neg-02", text: "Добавь Али, стажёром не делай", args: {}, expect: "agent" },
    { id: "neg-03", text: "Добавь Али, он раньше был учеником", args: {}, expect: "agent" },
    { id: "neg-04", text: "Добавь агента Фарид Шогирдов", args: {}, expect: "agent" },
    { id: "neg-05", text: "Добавь агента Сергей Учеников", args: {}, expect: "agent" },
    { id: "neg-06", text: "Добавь агента Фарид Шогирдов", args: {}, who: "rop", expect: "agent" },
    { id: "neg-07", text: "стажёр? нет, обычного агента Али", args: {}, expect: "unclear" },
    { id: "neg-08", text: "у Али есть интернет, добавь агентом", args: {}, expect: "agent" },
    // Модель не может сама решить «обычный» в ходе, где назван стажёр.
    { id: "loop-01", text: "Добавь сотрудника, стажёр Саида 931234567", args: { trainee: false }, expect: "unclear" },
    // Ответ на уточнение стажёра не называет — проходит, круга нет.
    { id: "loop-02", text: "обычный агент", args: { trainee: false }, expect: "agent" },
    { id: "loop-03", text: "нет, обычным, сразу на заявки", args: { trainee: false }, expect: "agent" },
    { id: "loop-04", text: "нет, не стажёр", args: { trainee: false }, expect: "agent" },
    { id: "loop-05", text: "да, стажёр", args: { trainee: true }, expect: "trainee" },
    { id: "mix-01", text: "добавь стажёра Али, через месяц выпустим обычным агентом", args: {}, expect: "unclear" },
    { id: "mix-02", text: "добавь стажёра Али, потом сразу агентом", args: {}, expect: "unclear" },
    { id: "mix-03", text: "добавь стажёра Али и обычным агентом Вали", args: { trainee: false }, expect: "unclear" },
    { id: "mix-04", text: "Стажёров двое, добавь первым Али", args: {}, expect: "unclear" },
    { id: "new-01", text: "добавь практиканта Али", args: {}, expect: "unclear" },
    { id: "new-02", text: "добавь интерна Али", args: {}, expect: "unclear" },
    { id: "new-03", text: "add trainee Ali", args: {}, expect: "unclear" },
    { id: "new-04", text: "он у нас на стажировке, добавь", args: {}, expect: "unclear" },
    { id: "new-05", text: "добавь стажёра, не обычным агентом", args: {}, expect: "unclear" },
    { id: "tg-05", text: "шогирди нав илова кун, Фарид", args: {}, expect: "unclear" },
  ];

  it.each(cases)("$id: $text → $expect", async (c) => {
    const attempt = preview(c.who === "rop" ? rop : director, c.text, c.args);
    if (c.expect === "trainee") {
      const p = await attempt;
      expect(p.title).toContain("Новый стажёр");
      expect(p.becomes.Стажёр).toBe("да, заявки не получает");
    } else if (c.expect === "agent") {
      expect((await attempt).becomes.Стажёр).toBe("нет, сразу получает заявки клиентов");
    } else if (c.expect === "not-agent") {
      expect((await attempt).becomes.Стажёр).toMatch(/^нет \(стажёром бывает только агент/);
    } else if (c.expect === "unclear") {
      await expect(attempt).rejects.toMatchObject({ code: "TRAINEE_UNCLEAR", message: TRAINEE_UNCLEAR_REFUSAL });
    } else if (c.expect === "leader-only") {
      await expect(attempt).rejects.toMatchObject({ status: 403, message: TRAINEE_CREATE_REFUSAL });
    } else {
      await expect(attempt).rejects.toMatchObject({ status: 400 });
    }
  });

  it("распознавание: «стаж работы» и пустые слова — не стажёр", () => {
    expect(asksForTrainee("у него стаж работы 5 лет")).toBe(false);
    expect(asksForTrainee("")).toBe(false);
    expect(asksForTrainee(undefined)).toBe(false);
    expect(TRAINEE_CREATE_REFUSAL).toContain("Обычным агентом его не заводи");
  });
});

describe("Шабнам: «пришли N ссылку в Академию» — ссылка прямо на карточке", () => {
  it("не подключён к Шабнам: ссылка в итоге карточки дословно; подключён — строка «ушла в личку»", async () => {
    const { sendAcademyInviteExecutor } = await import("../src/ai/assistant/tools/newcomerTools.js");
    const { resultCardNote } = await import("../src/telegram/assistantBot.js");
    const director = await makeAgent({ role: "DIRECTOR", fullName: `Директор ссылки ${randomInt(1, 1e6)}` });
    const actor = { agentId: director.id, channel: "telegram" as const, telegramPrivate: true, can: () => true };
    const offline = await makeAgent();
    const out = await sendAcademyInviteExecutor.execute({ agentId: offline.id }, actor as never, {} as never);
    const note = resultCardNote(out.result);
    expect(note).toMatch(/https:\/\/t\.me\/royalhomeacademy_bot\?start=/);
    expect((await prisma.agent.findUniqueOrThrow({ where: { id: offline.id } })).academyInvitedAt).not.toBeNull();
    const { a } = await linkedNewcomer();
    const sent = await sendAcademyInviteExecutor.execute({ agentId: a.id }, actor as never, {} as never);
    expect(resultCardNote(sent.result)).toContain("ушла ему в личку");
  });
});
