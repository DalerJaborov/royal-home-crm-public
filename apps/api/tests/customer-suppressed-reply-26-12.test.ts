import { describe, expect, it, vi } from "vitest";

const { prisma } = await import("../src/db.js");
const { lastReplySuppressed } = await import("../src/lib/customerSuppressedReply.js");
const findFirst = vi.spyOn(prisma.customerOutboxPart, "findFirst") as unknown as ReturnType<typeof vi.fn>;

describe("ответ снят новым сообщением, а новый ход молчит — клиента видит сторож", () => {
  it.each([[{ status: "SUPPRESSED" }, true], [{ status: "ACCEPTED" }, false], [null, false]])("%j → %s", async (row, expected) => {
    findFirst.mockResolvedValueOnce(row);
    expect(await lastReplySuppressed("c1", new Date("2026-12-26T00:00:00Z"))).toBe(expected);
    expect(findFirst.mock.lastCall![0].where).toMatchObject({ conversationId: "c1", createdAt: { gte: new Date("2026-12-25T23:50:00Z") } });
  });
  it("сбой чтения не роняет ход", async () => {
    findFirst.mockRejectedValueOnce(new Error("db"));
    expect(await lastReplySuppressed("c1")).toBe(false);
  });
});
