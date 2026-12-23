import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { prisma } from "../src/db.js";
import { rememberChatPeerName, resetChatPeerNameAttempts } from "../src/lib/chatPeerName.js";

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
