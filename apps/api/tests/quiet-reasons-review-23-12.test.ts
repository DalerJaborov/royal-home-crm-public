import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { createCustomerMessengerFixture, type CustomerMessengerFixture } from "./helpers/customerMessengerFixture.js";
import { drainBackgroundTasks } from "../src/lib/shutdownState.js";

/**
 * РЕВЬЮ 23.12.2026, В1: МОЛЧАНИЕ ОПЕРАТОРА — НЕ ВСЕГДА «РЕШЕНИЕ».
 * Отметка quietDecision снимает реплику с повтора навсегда. Так можно только с решением по содержанию. Бот уступил
 * сотруднику (yielded), модель понимания упала (запасной разбор) или тишина «по содержанию» после заявки — это
 * «ожидание»: повтор работает как в main (после окна сотрудника бот отвечает). Выключенный бот, выключенный канал и
 * дневной лимит ИИ — тоже «ожидание»: условие меняется, и прежде повтор отвечал.
 */
const { callAi } = vi.hoisted(() => ({ callAi: vi.fn() }));
vi.mock("../src/ai/client.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../src/ai/client.js")>()),
  callAiText: callAi,
}));

const { prisma } = await import("../src/db.js");
const { processMessengerTurn } = await import("../src/messengers/conversation.js");
const { findStuckConversations } = await import("../src/lib/stuckConversations.js");
const { operatorQuietReason } = await import("../src/messengers/quietTurn.js");
const { BOT_QUIET_REASONS } = await import("@royal-home/shared");
const { acceptLead } = await import("../src/messengers/conversation.js");
const { withBotTurnTrace } = await import("../src/lib/botTurnTrace.js");

const runId = Date.now().toString(36);
let whatsapp: CustomerMessengerFixture;
let before: Record<string, unknown> | null = null;
const ago = (m: number) => new Date(Date.now() - m * 60_000);

beforeAll(async () => {
  whatsapp = await createCustomerMessengerFixture("WHATSAPP");
  before = await prisma.settings.upsert({ where: { id: "singleton" }, update: {}, create: { id: "singleton" }, select: {
    botReplyDelaySec: true, botReplyMaxWaitSec: true, workHoursStart: true, workHoursEnd: true, botLeadOnlyMode: true,
    botPauseOnStaffReplyEnabled: true, botStaffQuietMinutes: true } });
});
beforeEach(async () => {
  callAi.mockReset();
  callAi.mockResolvedValue(null);
  await prisma.settings.update({ where: { id: "singleton" }, data: { botReplyDelaySec: 1, botReplyMaxWaitSec: 3,
    workHoursStart: "00:00", workHoursEnd: "24:00", botLeadOnlyMode: true, botPauseOnStaffReplyEnabled: true, botStaffQuietMinutes: 180 } });
});
afterAll(async () => {
  await drainBackgroundTasks(2000);
  if (before) await prisma.settings.update({ where: { id: "singleton" }, data: before });
  await whatsapp.cleanupConversations(); await whatsapp.dispose(); await prisma.$disconnect();
});

describe("род причин молчания", () => {
  it("вид молчания оператора: уступил сотруднику, упала модель понимания, тишина по содержанию — «ожидание»", () => {
    const model = { source: "model" as const }, fallback = { source: "fallback" as const };
    expect(operatorQuietReason({ yielded: true, understanding: model })).toBe("operator_yields");
    expect(operatorQuietReason({ degraded: true, understanding: model })).toBe("operator_fallback");
    expect(operatorQuietReason({ understanding: fallback })).toBe("operator_fallback");
    expect(operatorQuietReason({ contentSilence: true, understanding: model })).toBe("operator_content_silence");
    expect(operatorQuietReason({ understanding: model })).toBe("operator_silent");
    for (const reason of ["operator_yields", "operator_fallback", "operator_content_silence", "bot_off", "channel_off", "ai_budget"] as const) {
      expect([reason, BOT_QUIET_REASONS[reason]]).toEqual([reason, "wait"]);
    }
  });

  it("сотрудник писал недавно, бот уступил: реплика без отметки и остаётся «зависшей» — после окна повтор ответит, как в main", async () => {
    const peer = `99290${String(Date.now()).slice(-7)}`;
    const conv = await whatsapp.ensureConversation(peer);
    await prisma.botConversation.update({ where: { id: conv.id }, data: { messages: [
      { role: "user", content: "Салом", at: ago(30).toISOString() },
      { role: "assistant", content: "Салом, ман мутахассис ҳастам.", at: ago(10).toISOString(), by: { kind: "agent", agentId: "a1" } },
    ] as never } });
    const result = await processMessengerTurn({ ...whatsapp.turnInput(peer), text: "Нархи хона чанд аст?" });
    expect(result.shouldReply).toBe(false);
    expect(result.quiet).toBe("operator_yields");
    const row = await prisma.botConversation.findUniqueOrThrow({ where: { id: conv.id }, select: { messages: true } });
    const last = (row.messages as Array<{ role: string; quietDecision?: string }>).at(-1)!;
    expect(last.role).toBe("user");
    expect(last.quietDecision).toBeUndefined();
    await prisma.botConversation.update({ where: { id: conv.id }, data: { lastMessageAt: ago(31) } });
    expect((await findStuckConversations()).map((r) => r.id)).toContain(conv.id);
  });

  it("приём заявки оператором по истории (fromHistory): в журнал хода не пишется ложное «без ответа» — ход ещё может ответить (М2)", async () => {
    const conversation = await whatsapp.ensureConversation(`99299${runId.slice(-4)}03`);
    const rows: Array<{ outcome: string; outcomeReason?: string | null }> = [];
    const result = await withBotTurnTrace({ channel: "WHATSAPP", source: "webhook" }, () => acceptLead(conversation.id, "WHATSAPP", null,
      "+992 90 123 45 67", { stage: "chatting" }, [], { silent: true, fromHistory: true }),
      { enabled: true, secret: "fictional-db-trace-key-only-for-tests-0000", text: false, write: (row) => { rows.push(row as never); } });
    expect(result).toMatchObject({ shouldReply: false, quiet: "lead_silent" });
    expect({ outcome: rows.at(-1)?.outcome, reason: rows.at(-1)?.outcomeReason ?? null }).toEqual({ outcome: "completed", reason: null });
  });
});
