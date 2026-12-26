import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { prisma } from "../src/db.js";
import { applyClientMessageEdit } from "../src/lib/messageEdits.js";

/**
 * ДВЕ ПРАВКИ ОДНОГО СООБЩЕНИЯ РАЗОМ (26.12.2026): клиент исправил номер A → B → C. Обе правки прочитали «A», первая
 * поставила в карточку B, вторая не нашла в карточке A и положила C запасным: агент звонил на B. Номера вымышленные.
 */
const runId = Date.now();
const tail = String(runId).slice(-5);
const number = (n: number) => `+99200${tail}${n}${n}`;
let agentId = "";
const clientIds: string[] = [];
const conversationIds: string[] = [];

beforeAll(async () => {
  agentId = (await prisma.agent.create({ data: { fullName: "Агент двух правок", phone: `+99293${String(runId).slice(-7)}`, role: "AGENT", passwordHash: "x" } })).id;
});
afterEach(() => { vi.restoreAllMocks(); });
afterAll(async () => {
  await prisma.messageEditEvent.deleteMany({ where: { senderId: { startsWith: `order-${runId}` } } });
  await prisma.botConversation.deleteMany({ where: { id: { in: conversationIds } } });
  await prisma.notification.deleteMany({ where: { agentId } });
  await prisma.interaction.deleteMany({ where: { clientId: { in: clientIds } } });
  await prisma.client.deleteMany({ where: { id: { in: clientIds } } });
  await prisma.agent.deleteMany({ where: { id: agentId } });
});

/** Первые чтения реплики обеими правками — до записи любой из них; под очередью второго чтения нет, ждём не дольше 0,4 с. */
function meetAtFirstRead() {
  const original = prisma.$queryRawUnsafe.bind(prisma);
  let seen = 0;
  let open: () => void = () => {};
  const both = new Promise<void>((resolve) => { open = resolve; });
  vi.spyOn(prisma, "$queryRawUnsafe").mockImplementation((async (sql: string, ...args: unknown[]) => {
    const rows = await original(sql, ...args);
    if (sql.includes("WITH ORDINALITY")) {
      if (++seen >= 2) open();
      await Promise.race([both, new Promise((resolve) => setTimeout(resolve, 400))]);
    }
    return rows;
  }) as never);
}

describe("правки одного сообщения идут по очереди", () => {
  it.each([[[1, 2]], [[2, 1]]])("пришли разом в порядке %j — в карточке и в переписке последний номер", async (order) => {
    const [a, b, c] = [number(order[0]! * 2 - 1), number(order[0]! * 2), number(order[0]! + 5)];
    const clientId = (await prisma.client.create({ data: { fullName: `Клиент двух правок ${order.join("")}`, phone: a, source: "INSTAGRAM",
      assignedAgentId: agentId, acceptedAt: new Date() } })).id;
    clientIds.push(clientId);
    const senderId = `order-${runId}-${order.join("")}`;
    const mid = `mid-${senderId}`;
    const sentAt = Date.now() - 20 * 60_000;
    conversationIds.push((await prisma.botConversation.create({ data: { channel: "INSTAGRAM", subscriberId: senderId, clientId, lastMessageAt: new Date(),
      messages: [{ role: "user", content: `мой номер ${a}`, at: new Date(sentAt).toISOString(), mid }] as never } })).id);

    meetAtFirstRead();
    const edit = (version: number) => applyClientMessageEdit({ channel: "INSTAGRAM", senderId, mid, version,
      text: `мой номер ${version === 1 ? b : c}`, at: new Date(sentAt + version * 60_000) });
    const outcomes = await Promise.all(order.map(edit));

    expect(outcomes[order.indexOf(2)]).toBe("applied");
    const client = await prisma.client.findUniqueOrThrow({ where: { id: clientId } });
    expect(client.phone).toBe(c);
    const row = await prisma.botConversation.findFirstOrThrow({ where: { subscriberId: senderId } });
    expect((row.messages as Array<{ content: string; editVersion: number }>)[0]).toMatchObject({ content: `мой номер ${c}`, editVersion: 2 });
  });
});
