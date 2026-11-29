import { afterAll, beforeAll, describe, expect, it } from "vitest";
import bcrypt from "bcrypt";
import { prisma } from "../src/db.js";
import { isBeforeHandover, isHandoverDormant } from "../src/lib/handoverQuiet.js";
import { isUnanswered } from "../src/lib/agentUnansweredAlarm.js";
import { canAutoTransfer, type OwnershipSnapshot } from "../src/services/leads/ownershipPolicy.js";
import { findStalledSellers } from "../src/lib/sellerWorkStalledAlarm.js";
import { isWorkStalled } from "../src/lib/clientWorkStalled.js";
import { HANDOVER_ASSIGN_REASON } from "../src/lib/leadReason.js";

/**
 * ПЕРЕДАЧА ДЕЛ БЕЗ ТАЙМЕРОВ ЗВОНКА (владелец 29.11.2026, director-control этап 5).
 * Клиент уволенного у получателя — старый клиент: ни «клиент написал — не
 * ответили», ни «работа стоит», ни автопередача по старым событиям прежнего
 * агента. Новое событие после передачи — обычные правила.
 */

const DAY = 86_400_000;
const NOW = new Date("2026-09-01T07:00:00Z"); // вторник, рабочий день
const handedAt = new Date(NOW.getTime() - 10 * DAY);
const oldMsg = new Date(handedAt.getTime() - 3 * DAY);

describe("handoverQuiet — чистое правило", () => {
  it("событие до передачи — не повод; после — повод; обычное назначение не затронуто", () => {
    const h = { assignReason: HANDOVER_ASSIGN_REASON, assignedAt: handedAt };
    expect(isBeforeHandover(h, oldMsg)).toBe(true);
    expect(isBeforeHandover(h, null)).toBe(true);
    expect(isBeforeHandover(h, new Date(handedAt.getTime() + 1000))).toBe(false);
    expect(isBeforeHandover({ assignReason: "supervisor_assigned", assignedAt: handedAt }, oldMsg)).toBe(false);
    expect(isHandoverDormant(h, oldMsg, null)).toBe(true);
    expect(isHandoverDormant(h, oldMsg, new Date(handedAt.getTime() + DAY))).toBe(false);
  });

  it("«клиент написал — не ответили»: старое сообщение после передачи дел не будит получателя", () => {
    const base = { lastClientMessageAt: oldMsg, lastAgentAttemptAt: null, assignedAt: handedAt, agentWhere: "present" as const, now: NOW };
    expect(isUnanswered(base).unanswered).toBe(true); // обычная передача — как было
    expect(isUnanswered({ ...base, assignReason: HANDOVER_ASSIGN_REASON }).unanswered).toBe(false);
    // Клиент написал уже получателю — обычный срок.
    const fresh = new Date(handedAt.getTime() + DAY);
    expect(isUnanswered({ ...base, lastClientMessageAt: fresh, assignReason: HANDOVER_ASSIGN_REASON }).unanswered).toBe(true);
  });

  it("автопередача: принятого передачей дел клиента автоматика не переносит, даже без контакта", () => {
    const snap: OwnershipSnapshot = {
      id: "c1", assignedAgentId: "a2", acceptedAt: handedAt, firstContactAt: null, lastAgentAttemptAt: null,
      contactAttempts: 0, ownPropertyLead: false, kind: "BUYER", status: "NEW", workStatus: "ACTIVE", deletedAt: null,
    };
    expect(canAutoTransfer(snap, { mechanism: "test", toAgentId: "a3" }).allowed).toBe(true);
    const v = canAutoTransfer({ ...snap, assignReason: HANDOVER_ASSIGN_REASON }, { mechanism: "test", toAgentId: "a3" });
    expect(v.allowed).toBe(false);
  });
});

describe("handoverQuiet — тревоги «работа стоит» на базе", () => {
  const runId = Date.now();
  let agentId = "";
  const clientIds: string[] = [];

  beforeAll(async () => {
    const agent = await prisma.agent.create({
      data: {
        fullName: `Получатель дел ${runId}`,
        phone: `+99293${String(runId).slice(-7)}`,
        passwordHash: await bcrypt.hash("testpass123", 4),
        role: "AGENT",
      },
    });
    agentId = agent.id;
  });

  afterAll(async () => {
    await prisma.interaction.deleteMany({ where: { clientId: { in: clientIds } } });
    await prisma.client.deleteMany({ where: { id: { in: clientIds } } });
    await prisma.agent.deleteMany({ where: { id: agentId } });
  });

  async function seller(n: number, data: { assignReason: string | null; lastClientMessageAt?: Date | null }) {
    const c = await prisma.client.create({
      data: {
        fullName: `Переданный продавец ${n}-${runId}`,
        phone: `+99291${n}${String(runId).slice(-6)}`,
        kind: "SELLER",
        status: "CONTACTED",
        workStatus: "ACTIVE",
        source: "PHONE_CALL",
        assignedAgentId: agentId,
        assignedAt: handedAt,
        acceptedAt: handedAt,
        assignReason: data.assignReason,
        lastClientMessageAt: data.lastClientMessageAt ?? null,
      },
    });
    clientIds.push(c.id);
    return c.id;
  }

  it("тихий переданный продавец не попадает в «работа стоит»; обычный и ожививший — попадают", async () => {
    const dormant = await seller(1, { assignReason: HANDOVER_ASSIGN_REASON, lastClientMessageAt: oldMsg });
    const ordinary = await seller(2, { assignReason: "supervisor_assigned" });
    const woke = await seller(3, { assignReason: HANDOVER_ASSIGN_REASON, lastClientMessageAt: new Date(handedAt.getTime() + DAY) });

    const ids = new Set((await findStalledSellers(NOW)).map((s) => s.id));
    expect(ids.has(dormant)).toBe(false);
    expect(ids.has(ordinary)).toBe(true);
    expect(ids.has(woke)).toBe(true);

    expect((await isWorkStalled(dormant, NOW))?.stalled).toBe(false);
    expect((await isWorkStalled(ordinary, NOW))?.stalled).toBe(true);
  });
});
