import { describe, expect, it } from "vitest";
import { readScreenTail } from "../keyboardInset";

/**
 * ХВОСТ ЭКРАНА iPhone (владелец 24.12.2026, кадр: серая полоса ~62 px под строкой ввода переписки).
 * В приложении с экрана «Домой» (standalone, viewport-fit=cover) iOS отдаёт visualViewport и innerHeight на высоту
 * строки состояния короче экрана (WebKit bug 313800): низ страницы не доходит до низа экрана, и там виден фон body.
 */
const iphone = { ios: true, standalone: true, portrait: true, keyboardOpen: false, scale: 1, screenHeight: 956, vvTop: 0, vvHeight: 894 };

describe("readScreenTail", () => {
  it("iPhone с экрана «Домой»: 956 − 894 = 62", () => {
    expect(readScreenTail(iphone)).toBe(62);
  });
  it("клавиатура открыта, вкладка Safari, Android, поворот, щипок — 0", () => {
    expect(readScreenTail({ ...iphone, keyboardOpen: true })).toBe(0);
    expect(readScreenTail({ ...iphone, standalone: false })).toBe(0);
    expect(readScreenTail({ ...iphone, ios: false })).toBe(0);
    expect(readScreenTail({ ...iphone, portrait: false })).toBe(0);
    expect(readScreenTail({ ...iphone, scale: 1.5 })).toBe(0);
  });
  it("вне 2…100 px — не хвост (дрожание или другое устройство)", () => {
    expect(readScreenTail({ ...iphone, vvHeight: 955 })).toBe(0);
    expect(readScreenTail({ ...iphone, vvHeight: 800 })).toBe(0);
    expect(readScreenTail({ ...iphone, vvHeight: 954 })).toBe(2);
  });
});

describe("покраска фона под слоем — только при найденном хвосте (ревью 24.12.2026)", () => {
  it("каждое правило `html:has(...)` п. 9 ограничено признаком data-screen-tail", async () => {
    const { readFileSync } = await import("node:fs");
    const { join } = await import("node:path");
    const css = readFileSync(join(__dirname, "..", "..", "theme-2026-mobile-shell.css"), "utf8").replace(/\/\*[\s\S]*?\*\//g, "");
    const selectors = [...css.matchAll(/([^{}]+)\{[^{}]*\}/g)].flatMap((m) => m[1].split(",")).map((s) => s.trim()).filter((s) => /^html[^\s]*:has\(/.test(s));
    expect(selectors.length).toBeGreaterThan(0);
    for (const sel of selectors) expect(sel).toMatch(/^html[^\s:]*\[data-screen-tail\]/);
  });
});
