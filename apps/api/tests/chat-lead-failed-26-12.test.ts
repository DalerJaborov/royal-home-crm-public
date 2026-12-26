import { afterAll, beforeAll, expect, it, vi } from "vitest";
import request from "supertest";

/**
 * ПРИЁМ ЗАЯВКИ СОРВАЛСЯ — НОМЕР ОСТАЁТСЯ В ПЕРЕПИСКЕ (26.12.2026). Клиент получал «не получилось, позвоните нам», а его
 * реплика с номером не попадала никуда: ни в чат, ни в журнал. Сторож лидов ищет номера в переписке и не находил его.
 */
vi.mock("../src/leads.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../src/leads.js")>()),
  createLeadFromChannel: vi.fn(async () => { throw new Error("база занята"); }),
}));
vi.mock("../src/ai/client.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../src/ai/client.js")>()),
  callAiText: vi.fn(async () => ({ reply: ["Здравствуйте"], ready: false, confident: true, topic: "other", openQuestion: "", clientAnsweredOpenQuestion: false })),
}));

const { app } = await import("../src/app.js");
const { prisma } = await import("../src/db.js");
const { processMessengerTurn } = await import("../src/messengers/conversation.js");
const { drainBackgroundTasks } = await import("../src/lib/shutdownState.js");
const { createCustomerMessengerFixture } = await import("./helpers/customerMessengerFixture.js");

const PEER = `lead-failed-${Date.now().toString(36)}`;
let instagram: Awaited<ReturnType<typeof createCustomerMessengerFixture>>;
beforeAll(async () => { instagram = await createCustomerMessengerFixture("INSTAGRAM"); });
afterAll(async () => { delete process.env.WEBSITE_LEAD_API_KEY; await drainBackgroundTasks(2000); await instagram.dispose(); });

it("слова клиента с номером сохранены, сотрудникам — запись в журнале", async () => {
  const result = await processMessengerTurn({ ...instagram.turnInput(PEER), text: "Хочу купить квартиру, мой номер 918001133" });
  expect(result.accepted).toBe(false);
  const chat = await prisma.botConversation.findFirstOrThrow({ where: { channel: "INSTAGRAM", subscriberId: PEER }, select: { id: true, clientId: true, messages: true } });
  expect(chat.clientId).toBeNull();
  const said = (chat.messages as { role: string; content: string }[]).filter((m) => m.role === "user").map((m) => m.content).join("\n");
  expect(said).toContain("918001133");
  await vi.waitFor(async () => {
    const row = await prisma.errorLog.findFirst({ where: { dedupKey: "chat-lead-failed", message: { contains: chat.id } } });
    expect(row?.message).toContain("Номер сохранён в переписке");
    expect(row?.message).not.toContain("918001133");
  });
});

it("заявка с сайта: сайт получает отказ и пришлёт её снова, в журнале видно, что случилось", async () => {
  process.env.WEBSITE_LEAD_API_KEY = PEER;
  const phone = `+99288${String(Date.now()).slice(-7)}`;
  const send = () => request(app).post("/api/v1/webhooks/website-lead").set("X-Api-Key", PEER).send({ fullName: "Заявка при занятой базе", phone });
  const since = new Date();
  // Повтор не считается дублем: оба раза честный отказ, а не «принято».
  expect([(await send()).status, (await send()).status]).toEqual([500, 500]);
  await vi.waitFor(async () => {
    const row = await prisma.errorLog.findFirst({ where: { dedupKey: "website-lead-failed", createdAt: { gte: since } } });
    expect(row?.message).toContain("сохранена на сайте");
    expect(row?.message).not.toContain(phone.slice(-9));
  });
});
