import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

/**
 * ТИХИЕ ЧАСЫ ГРУППЫ: НОЧЬЮ НИ ОТКРЫТКА, НИ МОДЕЛЬ (ревью 22.12.2026). Дверь группы ночью не пускает, но поздравления
 * и «жизнь» до неё рисовали открытку и звали модель впустую. Повод не сгорает: утром уходит ровно один раз.
 * Telegram, рисование открытки и модель подменены.
 */
const sent = vi.hoisted(() => ({ html: [] as string[] }));
vi.mock("../src/telegram/api.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../src/telegram/api.js")>()),
  sendHtmlMessage: async (_chat: string, html: string) => { sent.html.push(html); return { message_id: 100 + sent.html.length }; },
  sendPhotoBuffer: async (_chat: string, _img: Buffer, caption?: string) => { sent.html.push(caption ?? ""); return { message_id: 100 + sent.html.length }; },
  sendStickerById: async () => ({}),
}));
const render = vi.hoisted(() => ({ names: [] as string[] }));
vi.mock("../src/lib/shabnamRoles/celebrateCard.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../src/lib/shabnamRoles/celebrateCard.js")>()),
  renderCelebrationCard: vi.fn(async (input: { name: string }) => { render.names.push(input.name); return Buffer.from("png"); }),
}));
vi.mock("../src/ai/geminiClient.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../src/ai/geminiClient.js")>()),
  callGemini: vi.fn(),
}));

const { prisma } = await import("../src/db.js");
const { createTestAgent } = await import("./helpers/ownAgent.js");
const { deleteAgentsWithTraces } = await import("./helpers/cleanupAgents.js");
const { runCelebrations } = await import("../src/lib/shabnamRoles/celebrate.js");
const { runLifeTick } = await import("../src/lib/shabnamLife/wake.js");
const gemini = await import("../src/ai/geminiClient.js");

const runId = Date.now();
const chatId = `-100${String(runId).slice(-10)}`;
let agentId = "";
let agentName = "";
let dealId = "";
let propertyId = "";
let clientId = "";
let districtId = "";
let saved: Record<string, unknown> | null = null;

const CLOSED = new Date("2026-12-21T16:35:00Z"); // 21:35 по Душанбе — уже после тихих часов
const EVENING = new Date("2026-12-21T16:50:00Z"); // 21:50
const NIGHT = new Date("2026-12-21T21:00:00Z"); // 02:00
const MORNING = new Date("2026-12-22T03:30:00Z"); // 08:30

beforeAll(async () => {
  agentName = `Поздравление тихие ${runId}`;
  agentId = await createTestAgent(agentName);
  districtId = (await prisma.district.create({ data: { name: `Тест-район-тихие-${runId}` } })).id;
  clientId = (await prisma.client.create({ data: { fullName: `Покупатель тихие ${runId}`, phone: `+992${Math.floor(Math.random() * 900_000_000) + 100_000_000}`, source: "PHONE_CALL", kind: "BUYER", assignedAgentId: agentId, acceptedAt: new Date() } })).id;
  propertyId = (await prisma.property.create({ data: { title: `Объект тихие ${runId}`, type: "APARTMENT", areaSqm: 60, price: 50000, currency: "TJS", districtId, address: "Тестовая, 1", condition: "GOOD", assignedAgentId: agentId } })).id;
  dealId = (await prisma.deal.create({ data: { clientId, propertyId, agentId, stage: "COMPLETED", closedAt: CLOSED } })).id;
  saved = await prisma.settings.upsert({ where: { id: "singleton" }, update: {}, create: { id: "singleton" }, select: { shabnamTeamGroupChatId: true, shabnamLifeEnabled: true } });
  await prisma.settings.update({ where: { id: "singleton" }, data: { shabnamTeamGroupChatId: chatId, shabnamLifeEnabled: true } });
  await prisma.assistantTelegramGroup.create({ data: { chatId, registeredByAgentId: agentId, contextEnabledAt: new Date(0) } });
});

afterAll(async () => {
  await prisma.settings.update({ where: { id: "singleton" }, data: saved as never });
  await prisma.shabnamGroupPost.deleteMany({ where: { dedupKey: `deal:${dealId}` } });
  await prisma.shabnamImpulse.deleteMany({ where: { chatId } });
  await prisma.assistantTelegramGroup.deleteMany({ where: { chatId } });
  await prisma.deal.deleteMany({ where: { id: dealId } });
  await prisma.property.deleteMany({ where: { id: propertyId } });
  await prisma.client.deleteMany({ where: { id: clientId } });
  await prisma.district.deleteMany({ where: { id: districtId } });
  await deleteAgentsWithTraces([agentId]);
  await prisma.$disconnect();
});

describe("поздравление со сделкой в тихие часы", () => {
  it("вечером после 21:30 и ночью открытка не рисуется, пост не заводится; утром уходит ровно один раз", async () => {
    const mine = () => render.names.filter((n) => n === agentName).length;
    expect(await runCelebrations(EVENING, () => 0.9)).toBe(0);
    expect(await runCelebrations(NIGHT, () => 0.9)).toBe(0);
    expect(mine()).toBe(0);
    expect(await prisma.shabnamGroupPost.count({ where: { dedupKey: `deal:${dealId}` } })).toBe(0);
    await runCelebrations(MORNING, () => 0.9);
    expect(mine()).toBe(1);
    expect(await prisma.shabnamGroupPost.count({ where: { dedupKey: `deal:${dealId}` } })).toBe(1);
    // Следующий тик того же утра второй открытки не рисует и второго поста не шлёт.
    await runCelebrations(new Date(MORNING.getTime() + 15 * 60_000), () => 0.9);
    expect(mine()).toBe(1);
    expect(await prisma.shabnamGroupPost.count({ where: { dedupKey: `deal:${dealId}` } })).toBe(1);
  }, 60_000);
});

describe("«жизнь» в тихие часы двери группы (07:00–08:00 и 21:30–23:00)", () => {
  it("модели не предлагают слова: только реакция; ответ «сказать» становится мыслью на потом, в группу ничего", async () => {
    const callGemini = vi.mocked(gemini.callGemini);
    for (const at of [new Date("2026-12-22T02:30:00Z") /* 07:30 */, new Date("2026-12-22T17:30:00Z") /* 22:30 */]) {
      callGemini.mockReset();
      await prisma.shabnamImpulse.deleteMany({ where: { chatId } });
      await prisma.shabnamGroupPost.deleteMany({ where: { chatId } });
      callGemini.mockResolvedValue({ action: "say", form: "text", text: "Доброе утро, друзья!", topic: "тест", mood: "бодрая", why: "проверка" } as never);
      const before = sent.html.length;
      const out = await runLifeTick(at, () => 0);
      const call = callGemini.mock.calls[0]?.[0] as { schema?: { properties?: { form?: { enum?: string[] } } } } | undefined;
      // Реакций на сообщения в ленте нет, но форма «реакция» — единственная, которую модели разрешено выбрать.
      if (call) expect(call.schema?.properties?.form?.enum).toEqual(["reaction"]);
      expect(out.kind, JSON.stringify(out)).toBe("note");
      expect(sent.html.length).toBe(before);
    }
  });
});
