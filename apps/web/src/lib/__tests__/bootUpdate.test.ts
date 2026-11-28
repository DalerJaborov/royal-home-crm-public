import { describe, expect, it, vi } from "vitest";
import {
  BOOT_UPDATE_CHECK_MS,
  BOOT_UPDATE_WAIT_MS,
  bootProgressAt,
  runBootUpdate,
  type BootUpdateDeps,
} from "../bootUpdate";

type Reg = { waiting: object | null; update: () => Promise<void> };

function makeDeps(over: Partial<BootUpdateDeps> & { reg?: Reg | null; server?: string | null } = {}) {
  let t = 0;
  const calls: string[] = [];
  const reg = over.reg === undefined ? ({ waiting: null, update: async () => {} } as Reg) : over.reg;
  const deps: BootUpdateDeps = {
    currentVersion: "v1",
    online: () => true,
    hasController: () => true,
    fetchServerVersion: vi.fn(async () => (over.server === undefined ? "v2" : over.server)),
    getRegistration: async () => (reg as unknown as ServiceWorkerRegistration) ?? undefined,
    ui: {
      show: () => void calls.push("show"),
      progress: (f) => void calls.push(`p${Math.round(f * 100)}`),
      hide: () => void calls.push("hide"),
    },
    now: () => t,
    sleep: async (ms) => {
      t += ms;
    },
    apply: vi.fn(async () => "applying" as const),
    ...over,
  };
  return { deps, calls, reg };
}

describe("runBootUpdate: обновление на экране запуска", () => {
  it("нет сети — открываемся из кэша, ничего не ждём и не показываем", async () => {
    const { deps, calls } = makeDeps({ online: () => false });
    expect(await runBootUpdate(deps)).toBe("offline");
    expect(deps.fetchServerVersion).not.toHaveBeenCalled();
    expect(calls).toEqual([]);
  });

  it("воркера ещё нет (первая установка) — проверять нечего", async () => {
    const { deps } = makeDeps({ hasController: () => false });
    expect(await runBootUpdate(deps)).toBe("no-worker");
    expect(deps.fetchServerVersion).not.toHaveBeenCalled();
  });

  it("проверка версии идёт с потолком, а не бесконечно", async () => {
    const { deps } = makeDeps();
    await runBootUpdate(deps);
    expect(deps.fetchServerVersion).toHaveBeenCalledWith(BOOT_UPDATE_CHECK_MS);
    expect(BOOT_UPDATE_CHECK_MS).toBeLessThanOrEqual(3_000);
  });

  it("сервер не ответил (медленная связь) — открываемся как есть, заставка без «обновления»", async () => {
    const { deps, calls } = makeDeps({ server: null });
    expect(await runBootUpdate(deps)).toBe("unreachable");
    expect(calls).toEqual([]);
    expect(deps.apply).not.toHaveBeenCalled();
  });

  it("версия совпала — открываемся сразу", async () => {
    const { deps, calls } = makeDeps({ server: "v1" });
    expect(await runBootUpdate(deps)).toBe("current");
    expect(calls).toEqual([]);
  });

  it("новая версия: шкала, ждём воркера, применяем ДО интерфейса", async () => {
    const reg: Reg = { waiting: null, update: async () => {} };
    // воркер «скачался» после третьего тика ожидания
    let polls = 0;
    reg.update = async () => {};
    const { deps, calls } = makeDeps({
      reg,
      sleep: async () => {
        if (++polls === 3) reg.waiting = {};
      },
    });
    expect(await runBootUpdate(deps)).toBe("applying");
    expect(calls[0]).toBe("show");
    expect(calls).toContain("p100");
    expect(deps.apply).toHaveBeenCalledWith(reg, "v2");
  });

  it("воркер уже ждёт — применяем без ожидания", async () => {
    const { deps } = makeDeps({ reg: { waiting: {}, update: async () => {} } });
    expect(await runBootUpdate(deps)).toBe("applying");
  });

  it("новая сборка не успела за потолок — убираем шкалу и открываемся как есть", async () => {
    const { deps, calls } = makeDeps();
    expect(await runBootUpdate(deps)).toBe("timeout");
    expect(calls[0]).toBe("show");
    expect(calls.at(-1)).toBe("hide");
    expect(deps.apply).not.toHaveBeenCalled();
    expect(BOOT_UPDATE_WAIT_MS).toBeLessThanOrEqual(30_000);
  });

  it("защита от петли не пускает — открываемся как есть и шкалу убираем", async () => {
    const { deps, calls } = makeDeps({
      reg: { waiting: {}, update: async () => {} },
      apply: vi.fn(async () => "gave-up" as const),
    });
    expect(await runBootUpdate(deps)).toBe("gave-up");
    expect(calls.at(-1)).toBe("hide");
  });

  it("регистрации воркера нет — не зависаем", async () => {
    const { deps, calls } = makeDeps({ reg: null });
    expect(await runBootUpdate(deps)).toBe("no-worker");
    expect(calls.at(-1)).toBe("hide");
  });

  it("update() повис — потолок всё равно срабатывает", async () => {
    const reg: Reg = { waiting: null, update: () => new Promise(() => {}) };
    const { deps } = makeDeps({ reg });
    expect(await runBootUpdate(deps)).toBe("timeout");
  });
});

describe("bootProgressAt", () => {
  it("растёт плавно и не доходит до 100 % сама", () => {
    expect(bootProgressAt(0)).toBe(0);
    expect(bootProgressAt(3_000)).toBeGreaterThan(0.2);
    expect(bootProgressAt(3_000)).toBeLessThan(bootProgressAt(10_000));
    expect(bootProgressAt(10 * 60_000)).toBeLessThan(0.91);
  });
});
