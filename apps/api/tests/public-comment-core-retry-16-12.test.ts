import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";
import { prisma } from "../src/db.js";

/**
 * Комментарии ядра (прод 16.12.2026):
 *  - временный отказ поставщика (Gemini 429/5xx/таймаут, `turn_unavailable`) — ещё один проход в ТОМ ЖЕ сроке хода,
 *    а не FAILED сразу (личные в той же беде повторяются);
 *  - сбой полосы ядра в comments.ts глушился `catch {}` — комментарий шесть раз вставал в WORKING, а журнал ни разу не
 *    сказал почему. Теперь в журнале безопасный код причины.
 */

const { logSystemError, lane, draft } = vi.hoisted(() => ({
  logSystemError: vi.fn(async () => {}),
  lane: { value: "legacy" as "legacy" | "managed" | "moved" },
  draft: vi.fn(),
}));
vi.mock("../src/lib/systemError.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../src/lib/systemError.js")>()),
  logSystemError,
}));
vi.mock("../src/lib/customerPublicAgentTurn.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../src/lib/customerPublicAgentTurn.js")>()),
  publicAgentCommentLane: async () => lane.value,
  prepareCustomerPublicAgentDraft: draft,
}));

const { requeueUnsentPublicAgentPlan, PUBLIC_TRANSIENT_MAX_ATTEMPTS } = await import("../src/lib/customerPublicAgentFailure.js");
const { handleComment } = await import("../src/messengers/comments.js");
const { customerCoreFailureTransient } = await import("../src/ai/customerAgentCore.js");

const runId = Date.now().toString(36);

async function managedRow(suffix: string, over: { status?: string; attempts?: number } = {}) {
  await prisma.instagramComment.deleteMany({ where: { commentId: `pr-${runId}-${suffix}` } });
  return prisma.instagramComment.create({ data: {
    commentId: `pr-${runId}-${suffix}`, mediaId: `pr-media-${runId}`, authorId: `pr-author-${runId}-${suffix}`, text: "Нархаш чанд?",
    replyDueAt: new Date(), status: over.status ?? "WORKING", attempts: over.attempts ?? 1,
    // Только признак «строка ядра»: сам origin эта проверка не расшифровывает.
    publicOriginVersion: 1, publicOriginCiphertext: "synthetic-origin", publicOriginCapturedAt: new Date(),
  } });
}

afterAll(async () => {
  await prisma.instagramComment.deleteMany({ where: { commentId: { startsWith: `pr-${runId}` } } });
});
beforeEach(() => { logSystemError.mockClear(); draft.mockReset(); lane.value = "legacy"; });

describe("временный отказ поставщика — повтор в том же сроке (turn_unavailable)", () => {
  it("одна дверь решает, что повторять: 429/5xx/таймаут — да, 402 и отказы ядра — нет", () => {
    expect(customerCoreFailureTransient("provider_http_429")).toBe(true);
    expect(customerCoreFailureTransient("provider_http_503")).toBe(true);
    expect(customerCoreFailureTransient("provider_deadline")).toBe(true);
    expect(customerCoreFailureTransient("provider_http_402")).toBe(false);
    expect(customerCoreFailureTransient("tool_limit")).toBe(false);
  });

  it("строка в работе со сроком впереди возвращается в очередь, причина видна в note", async () => {
    const row = await managedRow("requeue");
    expect(await requeueUnsentPublicAgentPlan({ table: "meta", id: row.id }, "turn_unavailable", Date.now() + 90_000)).toBe(true);
    const saved = await prisma.instagramComment.findUniqueOrThrow({ where: { id: row.id } });
    expect(saved.status).toBe("PENDING");
    expect(saved.note).toBe("managed_core:retry:turn_unavailable");
    expect(saved.replyDueAt.getTime()).toBeLessThanOrEqual(Date.now());
  });

  it("срок почти вышел, попытки кончились или строка уже не в работе — не повторяем", async () => {
    const late = await managedRow("late");
    expect(await requeueUnsentPublicAgentPlan({ table: "meta", id: late.id }, "turn_unavailable", Date.now() + 20_000)).toBe(false);
    const tired = await managedRow("tired", { attempts: PUBLIC_TRANSIENT_MAX_ATTEMPTS });
    expect(await requeueUnsentPublicAgentPlan({ table: "meta", id: tired.id }, "turn_unavailable", Date.now() + 90_000)).toBe(false);
    const done = await managedRow("done", { status: "REPLIED" });
    expect(await requeueUnsentPublicAgentPlan({ table: "meta", id: done.id }, "turn_unavailable", Date.now() + 90_000)).toBe(false);
    expect(await requeueUnsentPublicAgentPlan({ table: "meta", id: late.id }, "turn_unavailable", undefined)).toBe(false);
    for (const id of [late.id, tired.id]) expect((await prisma.instagramComment.findUniqueOrThrow({ where: { id } })).status).toBe("WORKING");
  });
});

describe("сбой полосы ядра — причина в журнале, а не немой catch", () => {
  it("исключение из ядра пишет безопасный код причины и канал", async () => {
    lane.value = "managed";
    draft.mockRejectedValue(new Error("public_source_locked"));
    const row = await managedRow("silent-catch", { status: "WORKING" });
    expect(await handleComment({ ...row, channel: "INSTAGRAM" } as never)).toBe("skipped");
    const messages = logSystemError.mock.calls.map((call) => String((call as unknown[])[1]));
    expect(messages.some((m) => m.includes("причина: public_source_locked") && m.includes("INSTAGRAM"))).toBe(true);
  });

  it("текст клиента и чужие сообщения ошибки в журнал не попадают", async () => {
    lane.value = "managed";
    draft.mockRejectedValue(new Error("Нархаш чанд? token=secret-value"));
    const row = await managedRow("unsafe-message", { status: "WORKING" });
    await handleComment({ ...row, channel: "INSTAGRAM" } as never);
    const messages = logSystemError.mock.calls.map((call) => String((call as unknown[])[1]));
    expect(messages.some((m) => m.includes("причина: Error"))).toBe(true);
    expect(messages.join("\n")).not.toContain("secret-value");
  });
});
