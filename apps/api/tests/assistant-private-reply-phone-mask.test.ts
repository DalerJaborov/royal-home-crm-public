/**
 * РЕВЬЮ 3, п.4 (30.11.2026): в личке у ответа Шабнам не было финальной проверки номера — номер словами
 * («девять три пять…») и любой номер, который модель повторила, уходил как есть. Теперь sendAssistantReply
 * в личке маскирует номер по праву получателя (оба права — собственника и клиента — видят как есть).
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import bcrypt from "bcrypt";

const sent = vi.hoisted(() => [] as string[]);
vi.mock("../src/telegram/api.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../src/telegram/api.js")>()),
  sendMessage: vi.fn(async (_c: string, text: string) => { sent.push(text); return { message_id: 1 }; }),
  sendHtmlMessage: vi.fn(async (_c: string, html: string) => { sent.push(html); return { message_id: 1 }; }),
  sendMessageWithButtons: vi.fn(async (_c: string, text: string) => { sent.push(text); return { message_id: 1 }; }),
}));

const { prisma } = await import("../src/db.js");
const { sendAssistantReply } = await import("../src/telegram/assistantDelivery.js");

const runId = String(Date.now()).slice(-7);
const ids: string[] = [];
const chats = { AGENT: "", DIRECTOR: "" };

beforeAll(async () => {
  for (const [i, role] of (["AGENT", "DIRECTOR"] as const).entries()) {
    const chat = String(870_000_000 + Number(runId) + i);
    const a = await prisma.agent.create({ data: {
      fullName: `Личка маска ${role} ${runId}`, phone: `+99296${i}${runId}`, role,
      passwordHash: await bcrypt.hash("testpass123", 4), telegramChatId: chat, telegramUserId: chat,
    } });
    ids.push(a.id);
    chats[role] = chat;
  }
});
afterAll(async () => { await prisma.agent.deleteMany({ where: { id: { in: ids } } }); });
beforeEach(() => { sent.length = 0; });

const ctx = { scope: "private" as const, mode: "text" as const, written: [] as string[] };

describe("личка: номер в ответе Шабнам — по праву получателя", () => {
  it("агент без права: номер цифрами и словами закрыт", async () => {
    await sendAssistantReply(chats.AGENT, "Собственник просил звонить 93 555 12 34, или запишите: девять три пять пять пять один два три четыре.", ctx);
    const out = sent.join("\n");
    expect(out).not.toMatch(/93 555|555 12 34/u);
    expect(out).not.toMatch(/пять пять пять/u);
  });

  it("неизвестный чат (не сотрудник) — тоже закрыт", async () => {
    await sendAssistantReply("999000111222", "тел 935551234", ctx);
    expect(sent.join("\n")).not.toContain("935551234");
  });

  it("директор (оба права) — номер виден", async () => {
    await sendAssistantReply(chats.DIRECTOR, "Собственник: 93 555 12 34", ctx);
    expect(sent.join("\n")).toContain("93 555 12 34");
  });

  it("обычный ответ без номера не трогается", async () => {
    await sendAssistantReply(chats.AGENT, "3 комнаты, 9 этаж из 16, дом 2019 года, цена 650 000 сом.", ctx);
    expect(sent.join("\n")).toContain("9 этаж из 16, дом 2019 года");
  });
});
