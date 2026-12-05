import { afterEach, describe, expect, it, vi } from "vitest";

/**
 * «ЭФФЕКТ СТЕКЛА» ПО УМОЛЧАНИЮ (06.12.2026, пачка B): шапка и боковое меню — матовое стекло
 * (theme-look-royal-glass.css), а на слабом железе размытие экрана на каждом кадре прокрутки даёт
 * рывки. Умолчание выключено при ≤ 4 ядрах, при просьбе ОС о меньшей прозрачности и — новое —
 * при navigator.deviceMemory ≤ 4 ГБ. Поле есть только в Chromium: нет поля — не судим.
 */
vi.setConfig({ testTimeout: 30_000 }); // каждый случай заново грузит стор и его зависимости
vi.mock("../../lib/api", () => ({ api: () => Promise.resolve(undefined) }));
const values = new Map<string, string>();
const storage = { getItem: (key: string) => values.get(key) ?? null, setItem: (key: string, value: string) => values.set(key, value), removeItem: (key: string) => values.delete(key) };
vi.stubGlobal("localStorage", storage);

async function defaultGlass(nav: Record<string, unknown>): Promise<boolean> {
  vi.resetModules();
  values.clear();
  vi.stubGlobal("navigator", { hardwareConcurrency: 8, ...nav });
  vi.stubGlobal("window", { localStorage: storage });
  const { useUiPrefs } = await import("../uiPrefs");
  return useUiPrefs.getState().glass;
}

describe("uiPrefs: умолчание «Эффекта стекла»", () => {
  afterEach(() => { vi.unstubAllGlobals(); vi.stubGlobal("localStorage", storage); });

  it("сильное устройство (8 ядер, 8 ГБ) — стекло включено", async () => {
    expect(await defaultGlass({ deviceMemory: 8 })).toBe(true);
  });
  it("мало памяти (4 ГБ и меньше) — выключено", async () => {
    expect(await defaultGlass({ deviceMemory: 4 })).toBe(false);
    expect(await defaultGlass({ deviceMemory: 2 })).toBe(false);
  });
  it("поля deviceMemory нет (Safari, Firefox) — не судим, остаётся включённым", async () => {
    expect(await defaultGlass({})).toBe(true);
  });
  it("мало ядер — выключено, как и прежде", async () => {
    expect(await defaultGlass({ hardwareConcurrency: 4, deviceMemory: 8 })).toBe(false);
  });
});
