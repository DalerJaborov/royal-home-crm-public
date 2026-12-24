import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { prisma } from "../src/db.js";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { rememberChatPeerName, rememberCorePeerNameForConversation, resetChatPeerNameAttempts, scheduleCorePeerName } from "../src/lib/chatPeerName.js";

/**
 * ИМЯ СОБЕСЕДНИКА ДЛЯ ЧАТОВ ЯДРА (владелец 24.12.2026: «почему чаты приходят без имени»). Имя писал только старый путь
 * вебхука; ядро его не писало, и у WhatsApp с 09.11, у Instagram с конца октября новые чаты оставались без имени.
 * Одна дверь `rememberChatPeerName`: WhatsApp — имя из самого вебхука, Instagram/Facebook — запрос профиля, один раз
 * на чат; пишется только `name` и только в пустое поле (исправленное человеком не перетирается); свой аккаунт не пишется;
 * ошибка никогда не бросается. Имена обезличены.
 */
const runId = Date.now();
const ids: string[] = [];
async function conv(channel: string, subscriberId: string, name: string | null = null) {
  const row = await prisma.botConversation.create({ data: { channel, subscriberId, name, messages: [] } as never });
  ids.push(row.id);
  return row;
}
const nameOf = async (id: string) => (await prisma.botConversation.findUnique({ where: { id }, select: { name: true } }))?.name;

beforeAll(() => resetChatPeerNameAttempts());
afterAll(async () => {
  await prisma.customerInquiry.deleteMany({ where: { conversationId: { in: ids } } }).catch(() => undefined);
  await prisma.botConversation.deleteMany({ where: { id: { in: ids } } });
});

describe("rememberChatPeerName", () => {
  it("WhatsApp: имя из вебхука, очищенное (значки и цифры прочь), без запроса профиля", async () => {
    const c = await conv("WHATSAPP", `99290${String(runId).slice(-7)}`);
    const fetchProfile = vi.fn();
    await rememberChatPeerName({ conversationId: c.id, channel: "WHATSAPP", subscriberId: c.subscriberId, webhookName: "мадина ✨" }, { fetchProfile });
    expect(await nameOf(c.id)).toBe("Мадина");
    expect(fetchProfile).not.toHaveBeenCalled();
  });

  it("Instagram: имя профиля, иначе @ник; запрос один раз на чат, даже если Meta отказала", async () => {
    const a = await conv("INSTAGRAM", `ig-a-${runId}`);
    await rememberChatPeerName({ conversationId: a.id, channel: "INSTAGRAM", subscriberId: a.subscriberId }, { fetchProfile: async () => ({ name: "Фарход", username: "farhod_x" }) });
    expect(await nameOf(a.id)).toBe("Фарход");
    const b = await conv("INSTAGRAM", `ig-b-${runId}`);
    await rememberChatPeerName({ conversationId: b.id, channel: "INSTAGRAM", subscriberId: b.subscriberId }, { fetchProfile: async () => ({ username: "some.nick" }) });
    expect(await nameOf(b.id)).toBe("@some.nick");
    const c = await conv("INSTAGRAM", `ig-c-${runId}`);
    const refuse = vi.fn(async () => { throw new Error("user cannot be found"); });
    await expect(rememberChatPeerName({ conversationId: c.id, channel: "INSTAGRAM", subscriberId: c.subscriberId }, { fetchProfile: refuse })).resolves.toBeUndefined();
    await rememberChatPeerName({ conversationId: c.id, channel: "INSTAGRAM", subscriberId: c.subscriberId }, { fetchProfile: refuse });
    expect(refuse).toHaveBeenCalledTimes(1);
    expect(await nameOf(c.id)).toBeNull();
  });

  it("имя, которое уже стоит (исправил человек), не перетирается; свой аккаунт не пишется", async () => {
    const named = await conv("WHATSAPP", `named-${runId}`, "Исправлено вручную");
    await rememberChatPeerName({ conversationId: named.id, channel: "WHATSAPP", subscriberId: named.subscriberId, webhookName: "Другое Имя" }, {});
    expect(await nameOf(named.id)).toBe("Исправлено вручную");
    const own = await conv("INSTAGRAM", `own-${runId}`);
    await rememberChatPeerName({ conversationId: own.id, channel: "INSTAGRAM", subscriberId: own.subscriberId },
      { fetchProfile: async () => ({ name: "Роял Хоум" }), isOwnAccount: async () => true });
    expect(await nameOf(own.id)).toBeNull();
  });

  it("сбой базы не бросается: ход клиента не падает из-за имени", async () => {
    await expect(rememberChatPeerName({ conversationId: "не-uuid", channel: "WHATSAPP", subscriberId: "x", webhookName: "Имя" }, {})).resolves.toBeUndefined();
  });
});

describe("ядро: имя пишется, когда чат уже есть (ревью 24.12.2026)", () => {
  const src = (f: string) => readFileSync(join(__dirname, "..", "src", f), "utf8");

  it("первое сообщение нового чата WhatsApp получает имя из подсказки вебхука; привязка не меняется", async () => {
    const peer = `99291${String(runId).slice(-7)}`;
    const c = await conv("WHATSAPP", peer);
    const all = async () => {
      const row = await prisma.botConversation.findUnique({ where: { id: c.id } });
      const { name: _n, updatedAt: _u, ...rest } = row as Record<string, unknown>;
      return JSON.stringify(rest, (_k, v) => (typeof v === "bigint" ? String(v) : v));
    };
    const before = await all();
    await rememberCorePeerNameForConversation({ conversationId: c.id, channel: "WHATSAPP", subscriberId: peer, accountId: null, webhookName: "гулнора" });
    expect(await nameOf(c.id)).toBe("Гулнора");
    // clientId, contactProfileId, accountId и всё прочее в строке чата — как было.
    expect(await all()).toBe(before);
    // bindingRevision живёт в CustomerInquiry: дверь эту таблицу не трогает вовсе и пишет одно поле.
    const door = src("lib/chatPeerName.ts").replace(/\/\*[\s\S]*?\*\/|\/\/.*$/gm, "");
    // Досье чата дверь только ЧИТАЕТ (фото к нему, поток N2), привязку не пишет.
    expect(door).not.toMatch(/customerInquiry|clientId\s*:|contactProfileId\s*:(?!\s*true\b)/);
    expect([...door.matchAll(/\.update(Many)?\(/g)]).toHaveLength(1);
    expect(door).toMatch(/updateMany\(\{ where: \{ id: input\.conversationId, OR: \[\{ name: null \}, \{ name: "" \}\] \}, data: \{ name \} \}\)/);
  });

  it("ошибка не бросается и не ждёт сети: без подсказки и без профиля имя просто не пишется", async () => {
    const c = await conv("WHATSAPP", `nohint-${runId}`);
    await expect(rememberCorePeerNameForConversation({ conversationId: c.id, channel: "WHATSAPP", subscriberId: c.subscriberId, accountId: null })).resolves.toBeUndefined();
    expect(await nameOf(c.id)).toBeNull();
    await expect(rememberCorePeerNameForConversation({ conversationId: "нет-такого", channel: "INSTAGRAM", subscriberId: "x", accountId: null },
      { fetchProfile: async () => { throw new Error("сеть"); } })).resolves.toBeUndefined();
  });

  it("вебхук не ищет аккаунт и не пишет базу ради имени; воркер ядра зовёт дверь после FINAL, в отрыве", () => {
    const hook = src("routes/webhooks.ts");
    const fn = /function rememberCorePeerName[\s\S]*?\n}\n/.exec(hook)?.[0] ?? "";
    expect(fn).toBe("");
    expect(hook).not.toMatch(/chatPeerName/);
    // api и worker — разные процессы: имя WhatsApp идёт через сохранённый конверт, не через память.
    expect(src("lib/chatPeerName.ts")).not.toMatch(/const hints|notePeerNameHint/);
    expect(src("lib/customerIngressNormalize.ts")).toMatch(/message\.name \? \{ displayName: message\.name \}/);
    const worker = src("lib/customerDmCoreContext.ts");
    expect(worker).toMatch(/scheduleCorePeerName\([\s\S]{0,260}webhookName: payload\.payload\.displayName/);
    expect(worker.indexOf("scheduleCorePeerName(")).toBeGreaterThan(worker.indexOf("recoverAndFinalizeCustomerInboxInput(parsed.data)"));
  });

  it("Instagram: имя и фото — ОДНИМ запросом профиля; фото идёт к досье чата ключом его аккаунта (N2)", async () => {
    const { identitiesForMessengerChannel, resolveContactProfile } = await import("../src/lib/contactProfiles.js");
    const peer = `ig-photo-${runId}`;
    const profile = await resolveContactProfile({ identities: identitiesForMessengerChannel("INSTAGRAM", peer) });
    const c = await conv("INSTAGRAM", peer);
    await prisma.botConversation.update({ where: { id: c.id }, data: { contactProfileId: profile!.profileId } });
    try {
      const fetchProfile = vi.fn(async () => ({ username: "synthetic_photo", profilePic: "https://cdn.synthetic.invalid/p.jpg" }));
      const ensureAvatar = vi.fn(async (input: { remoteUrl?: () => Promise<string | null | undefined> }) => input.remoteUrl?.());
      await rememberCorePeerNameForConversation({ conversationId: c.id, channel: "INSTAGRAM", subscriberId: peer, accountId: "acc-synthetic" },
        { fetchProfile, ensureAvatar });
      expect(await nameOf(c.id)).toBe("@synthetic_photo");
      expect(ensureAvatar).toHaveBeenCalledTimes(1);
      expect(ensureAvatar.mock.calls[0]![0]).toMatchObject({ profileId: profile!.profileId, channel: "INSTAGRAM", accountId: "acc-synthetic" });
      expect(await ensureAvatar.mock.results[0]!.value).toBe("https://cdn.synthetic.invalid/p.jpg");
      expect(fetchProfile).toHaveBeenCalledTimes(1);
      // Чат без досье — фото не к чему прикреплять: дверь фото не зовётся.
      const bare = await conv("INSTAGRAM", `ig-bare-${runId}`);
      const none = vi.fn(async () => undefined);
      await rememberCorePeerNameForConversation({ conversationId: bare.id, channel: "INSTAGRAM", subscriberId: bare.subscriberId, accountId: null },
        { fetchProfile: async () => undefined, ensureAvatar: none });
      expect(none).not.toHaveBeenCalled();
    } finally {
      await prisma.botConversation.update({ where: { id: c.id }, data: { contactProfileId: null } });
      await prisma.contactIdentity.deleteMany({ where: { profileId: profile!.profileId } });
      await prisma.contactProfile.delete({ where: { id: profile!.profileId } });
    }
  });

  it("запуск из хода: в чужих тестах молчит, а включённый пишет имя из конверта в пустое поле", async () => {
    const c = await conv("WHATSAPP", `sched-${runId}`);
    const input = { conversationId: c.id, channel: "WHATSAPP", subscriberId: c.subscriberId, accountId: null, webhookName: "гулнора" };
    scheduleCorePeerName(input);
    await new Promise((r) => setTimeout(r, 150));
    expect(await nameOf(c.id)).toBeNull();
    process.env.CONTACT_AVATAR_IN_TESTS = "1";
    try {
      scheduleCorePeerName(input);
      await expect.poll(() => nameOf(c.id), { timeout: 5000 }).toBe("Гулнора");
    } finally { delete process.env.CONTACT_AVATAR_IN_TESTS; }
  });
});
