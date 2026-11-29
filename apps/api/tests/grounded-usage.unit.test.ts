import { beforeEach, describe, expect, it, vi } from "vitest";

const queryRaw = vi.fn();
vi.mock("../src/db.js", async (importOriginal) => ({ ...(await importOriginal<typeof import("../src/db.js")>()), prisma: { $queryRaw: queryRaw, $disconnect: vi.fn() } }));
const logSystemError = vi.fn(async () => {});
vi.mock("../src/lib/systemError.js", async (importOriginal) => ({ ...(await importOriginal<typeof import("../src/lib/systemError.js")>()), logSystemError }));

const { noteGroundedQueries, groundedDayQuotaReached, GROUNDED_DAY_QUERY_STOP } = await import("../src/ai/assistant/groundedUsage.js");

/** Первый вызов bump — сутки, второй — месяц. */
function counts(day: number, month: number) {
  queryRaw.mockReset().mockResolvedValueOnce([{ count: day }]).mockResolvedValueOnce([{ count: month }]);
}
beforeEach(() => logSystemError.mockClear());

describe("месячный счётчик поисков Google", () => {
  it("обычный запрос тревоги не даёт", async () => {
    counts(5, 100);
    await noteGroundedQueries(3);
    expect(logSystemError).not.toHaveBeenCalled();
  });
  it("переход через 4 000 — одна тревога; следующий запрос выше — уже нет", async () => {
    counts(10, 4001);
    await noteGroundedQueries(3);
    expect(logSystemError).toHaveBeenCalledTimes(1);
    expect(String(logSystemError.mock.calls[0]![1])).toContain("4001");
    counts(11, 4004);
    await noteGroundedQueries(3);
    expect(logSystemError).toHaveBeenCalledTimes(1);
  });
  it("переход через 5 000 — тревога про конец бесплатного", async () => {
    counts(10, 5001);
    await noteGroundedQueries(3);
    expect(String(logSystemError.mock.calls[0]![1])).toContain("кончились");
  });
  it("сбой базы не бросает, пишется в журнал", async () => {
    queryRaw.mockReset().mockRejectedValue(new Error("db"));
    await expect(noteGroundedQueries(2)).resolves.toBeUndefined();
    expect(logSystemError).toHaveBeenCalledTimes(1);
  });
  it("суточный потолок: останов с запасом от 1 500 Google, сбой базы не блокирует", async () => {
    queryRaw.mockReset().mockResolvedValueOnce([{ count: GROUNDED_DAY_QUERY_STOP }]);
    expect(await groundedDayQuotaReached()).toBe(true);
    queryRaw.mockReset().mockResolvedValueOnce([{ count: GROUNDED_DAY_QUERY_STOP - 1 }]);
    expect(await groundedDayQuotaReached()).toBe(false);
    queryRaw.mockReset().mockRejectedValue(new Error("db"));
    expect(await groundedDayQuotaReached()).toBe(false);
  });
});
