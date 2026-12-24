import { beforeEach, describe, expect, it, vi } from "vitest";

/**
 * НОВАЯ ЗАЯВКА ЯДРА СОВПАЛА ПО НОМЕРУ С ДРУГОЙ КАРТОЧКОЙ (ревью дозвона 24.12.2026, п.11). Ядро чужую карточку не
 * возвращает и не переназначает (номер в чате мог назвать кто угодно), но исход больше не молчаливый: сотрудник узнаёт.
 */
const bridge = vi.fn();
const logged = vi.fn(async (..._args: unknown[]) => {});
vi.mock("../src/lib/customerNewLeadBridge.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../src/lib/customerNewLeadBridge.js")>()),
  createCustomerLeadAfterContactAction: (...args: unknown[]) => bridge(...args) }));
vi.mock("../src/lib/systemError.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../src/lib/systemError.js")>()), logSystemError: (...args: unknown[]) => logged(...args) }));

const notice = vi.fn(async (..._args: unknown[]) => ({ conversationId: "conversation-synthetic-1", outcome: "sent" as const }));
vi.mock("../src/lib/trashReturn.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../src/lib/trashReturn.js")>()), noticeOtherChatPhoneMatch: (...args: unknown[]) => notice(...args) }));

const { customerContactIntakeJob } = await import("../src/jobs/customerContactIntake.js");
const actionId = "4f1d2c3b-1a2b-4c3d-8e9f-0a1b2c3d4e5f";

describe("customer-contact-intake: совпадение номера", () => {
  beforeEach(() => { bridge.mockReset(); logged.mockClear(); notice.mockClear(); });

  it("phone_collision — видимый сигнал с номером действия, без номера клиента", async () => {
    bridge.mockResolvedValue({ status: "needs_review", reason: "phone_collision" });
    await customerContactIntakeJob.run({ version: 1, actionId }, {} as never);
    expect(logged).toHaveBeenCalledTimes(1);
    const [, text, opts] = logged.mock.calls[0]!;
    expect(String(text)).toMatch(/уже есть у другой карточки/u);
    expect(String(text)).not.toMatch(/\d{6,}/u);
    expect(opts).toEqual({ dedupKey: `customer-contact-intake-collision:${actionId}` });
    // Поток P2 (24.12.2026): человек узнаёт (дверь lib/trashReturn.ts), а в строке журнала — id переписки.
    expect(notice).toHaveBeenCalledWith(actionId);
    expect(String(text)).toContain("conversation-synthetic-1");
  });

  it("заявка создана или чат уже связан с карточкой — сигнала нет", async () => {
    bridge.mockResolvedValue({ status: "created", receipt: {} });
    await customerContactIntakeJob.run({ version: 1, actionId }, {} as never);
    bridge.mockResolvedValue({ status: "needs_review", reason: "native_already_linked" });
    await customerContactIntakeJob.run({ version: 1, actionId }, {} as never);
    expect(logged).not.toHaveBeenCalled();
    expect(notice).not.toHaveBeenCalled();
  });
});
