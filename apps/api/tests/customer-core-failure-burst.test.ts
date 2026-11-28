import { describe, expect, it, vi } from "vitest";
import { CORE_FAILURE_THRESHOLD, CUSTOMER_CORE_FAILURE_REASONS, coreFailureAlertBody, runCustomerCoreFailureBurstTick,
  type CoreFailureBurstDeps, type CoreFailureSnapshot } from "../src/lib/customerCoreFailureBurst.js";
import { CUSTOMER_TURN_INTENDED_SILENCE } from "../src/lib/customerIntendedSilence.js";

// «БОТ СБОИТ» (Б5, 29.11.2026). Прод 26.11: 45 сообщений за 3 ч 14 мин удержаны `current_artifact_revision_mismatch`,
// и руководство не узнало. Сторож считает технические сбои хода за 10 минут: три и больше — одна тревога.

function deps(snapshot: CoreFailureSnapshot, over: Partial<CoreFailureBurstDeps> = {}) {
  const calls = { alert: vi.fn(async () => true), log: vi.fn(async () => {}) };
  let slots = 0;
  const d: CoreFailureBurstDeps = {
    switchOn: async () => true,
    snapshot: async () => snapshot,
    silenceIncidentOpen: async () => false,
    // Как настоящая отметка: первый вызов в слоте — true, второй — false.
    claimAlertSlot: async () => ++slots === 1,
    alert: calls.alert,
    log: calls.log,
    ...over,
  };
  return { d, calls };
}

const burst = (count: number): CoreFailureSnapshot => ({ count, people: count, reasons: ["current_artifact_revision_mismatch"] });

describe("сторож «бот сбоит»", () => {
  it("ниже порога — тихо: ни журнала, ни тревоги", async () => {
    const { d, calls } = deps(burst(CORE_FAILURE_THRESHOLD - 1));
    expect(await runCustomerCoreFailureBurstTick(d)).toBe("quiet");
    expect(calls.log).not.toHaveBeenCalled();
    expect(calls.alert).not.toHaveBeenCalled();
  });

  it("порог достигнут — ровно одна тревога руководству; следующий тик того же часа второй не шлёт", async () => {
    const { d, calls } = deps(burst(CORE_FAILURE_THRESHOLD));
    expect(await runCustomerCoreFailureBurstTick(d)).toBe("alerted");
    expect(await runCustomerCoreFailureBurstTick(d)).toBe("already");
    expect(calls.alert).toHaveBeenCalledTimes(1);
    expect(calls.log).toHaveBeenCalledTimes(2); // журнал сам гасит повтор по dedupKey
  });

  it("открыт эпизод «бот замолчал» — второй пуш о том же не шлём, только журнал", async () => {
    const { d, calls } = deps(burst(10), { silenceIncidentOpen: async () => true });
    expect(await runCustomerCoreFailureBurstTick(d)).toBe("logged");
    expect(calls.alert).not.toHaveBeenCalled();
    expect(calls.log).toHaveBeenCalledTimes(1);
  });

  it("рубильник выключен — ничего, даже подсчёта", async () => {
    const snapshot = vi.fn(async () => burst(50));
    const { d, calls } = deps(burst(50), { switchOn: async () => false, snapshot });
    expect(await runCustomerCoreFailureBurstTick(d)).toBe("off");
    expect(snapshot).not.toHaveBeenCalled();
    expect(calls.alert).not.toHaveBeenCalled();
  });

  it("сбой самого сторожа не бросает", async () => {
    const { d } = deps(burst(5), { snapshot: async () => { throw new Error("db down"); } });
    await expect(runCustomerCoreFailureBurstTick(d)).resolves.toBe("quiet");
  });

  it("в списке сбоев нет намеренного молчания и паузы у человека: иначе тревога врала бы", () => {
    for (const reason of CUSTOMER_CORE_FAILURE_REASONS) expect(CUSTOMER_TURN_INTENDED_SILENCE).not.toContain(reason);
    expect(CUSTOMER_CORE_FAILURE_REASONS).not.toContain("original_context_changed");
    expect(CUSTOMER_CORE_FAILURE_REASONS).toEqual(expect.arrayContaining(
      ["current_artifact_revision_mismatch", "customer_core_unavailable", "original_final_stale", "own_phone_identity_unavailable"]));
  });

  it("текст руководству — простыми словами, без служебных кодов", () => {
    const body = coreFailureAlertBody(4, 3);
    expect(body).toContain("4 сообщения от 3 клиентов");
    expect(body).not.toMatch(/[a-z]+_[a-z_]+/u);
  });
});
