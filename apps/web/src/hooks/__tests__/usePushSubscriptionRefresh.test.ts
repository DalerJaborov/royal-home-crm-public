import { describe, expect, it, vi } from "vitest";
import { markPushRefreshDue, pushRefreshDue, refreshPushSubscription, type PushRefreshDeps } from "../usePushSubscriptionRefresh";

describe("освежение подписки на уведомления", () => {
  const now = 10 * 24 * 3600 * 1000;
  it("не чаще раза в сутки", () => {
    expect(pushRefreshDue(now, { getItem: () => String(now - 3600_000) })).toBe(false);
    expect(pushRefreshDue(now, { getItem: () => String(now - 25 * 3600_000) })).toBe(true);
  });
  it("нет метки или хранилище недоступно — освежаем", () => {
    expect(pushRefreshDue(now, { getItem: () => null })).toBe(true);
    expect(pushRefreshDue(now, null)).toBe(true);
    expect(pushRefreshDue(now, { getItem: () => { throw new Error("denied"); } })).toBe(true);
  });
});

/**
 * Полный сброс обновления (снять service worker) уносит push-подписку вместе с
 * воркером. Разрешение в браузере остаётся — значит, подписаться заново молча
 * обязаны мы, иначе сотрудник тихо перестаёт получать уведомления (21.11.2026).
 */
describe("пропавшая подписка при выданном разрешении", () => {
  const fakeSub = { toJSON: () => ({ endpoint: "https://push.example/1", keys: { p256dh: "k", auth: "a" } }) } as unknown as PushSubscription;
  function deps(over: Partial<PushRefreshDeps> & { existing?: PushSubscription | null } = {}) {
    const subscribe = vi.fn(async () => fakeSub);
    const base: PushRefreshDeps = {
      pushManager: { getSubscription: vi.fn(async () => over.existing ?? null), subscribe } as unknown as PushRefreshDeps["pushManager"],
      permission: "granted",
      due: false,
      loadConfig: vi.fn(async () => ({ enabled: true, publicKey: "BEl62iUYgUivxIkv69yViEuiBIa-Ib9-SkvMeAtA3LFgDzkrxZJjSgSnfckjBJuBkr3qBUYIHBQFLXYp5Nksh8U" })),
      register: vi.fn(async () => {}),
    };
    return { ...base, ...over, subscribe };
  }

  it("разрешение есть, подписки нет — подписываемся заново и регистрируем на сервере, даже если сутки не прошли", async () => {
    const d = deps();
    expect(await refreshPushSubscription(d)).toBe("resubscribed");
    expect(d.subscribe).toHaveBeenCalledWith(expect.objectContaining({ userVisibleOnly: true }));
    expect(d.register).toHaveBeenCalledWith(fakeSub);
  });

  it("разрешение не дано или отозвано — не подписываем и не спрашиваем", async () => {
    for (const permission of ["default", "denied", undefined] as const) {
      const d = deps({ permission });
      expect(await refreshPushSubscription(d)).toBe("skipped");
      expect(d.subscribe).not.toHaveBeenCalled();
      expect(d.loadConfig).not.toHaveBeenCalled();
    }
  });

  it("уведомления выключены на сервере — не подписываем", async () => {
    const d = deps({ loadConfig: vi.fn(async () => ({ enabled: false, publicKey: null })) });
    expect(await refreshPushSubscription(d)).toBe("skipped");
    expect(d.subscribe).not.toHaveBeenCalled();
  });

  it("подписка есть — освежаем раз в сутки, как раньше", async () => {
    const fresh = deps({ existing: fakeSub, due: false });
    expect(await refreshPushSubscription(fresh)).toBe("skipped");
    expect(fresh.register).not.toHaveBeenCalled();
    const due = deps({ existing: fakeSub, due: true });
    expect(await refreshPushSubscription(due)).toBe("refreshed");
    expect(due.register).toHaveBeenCalledWith(fakeSub);
    expect(due.subscribe).not.toHaveBeenCalled();
  });
});

/** Вход на устройстве (новый сеанс): подписку перепривязать сразу, а не через сутки (23.12.2026). */
describe("вход снимает суточную метку", () => {
  it("после входа освежение положено сразу, даже если сегодня уже освежали", () => {
    const now = 10 * 24 * 3600 * 1000;
    const store = new Map<string, string>();
    const storage = {
      getItem: (k: string) => store.get(k) ?? null,
      setItem: (k: string, v: string) => void store.set(k, v),
      removeItem: (k: string) => void store.delete(k),
    };
    storage.setItem("rh:push-refreshed-at-v2", String(now - 3600_000));
    expect(pushRefreshDue(now, storage)).toBe(false);
    markPushRefreshDue(storage);
    expect(pushRefreshDue(now, storage)).toBe(true);
  });
  it("старая метка до привязки к сеансу не мешает первой регистрации", () => {
    const now = 10 * 24 * 3600 * 1000;
    expect(pushRefreshDue(now, { getItem: (k: string) => (k === "rh:push-refreshed-at" ? String(now - 60_000) : null) })).toBe(true);
  });
  it("хранилище недоступно — без исключения", () => {
    expect(() => markPushRefreshDue({ removeItem: () => { throw new Error("denied"); } })).not.toThrow();
    expect(() => markPushRefreshDue(null)).not.toThrow();
  });
});
