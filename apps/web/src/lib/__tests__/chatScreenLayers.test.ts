import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

/**
 * ЭКРАН ПЕРЕПИСКИ: СЛОИ (владелец 24.12.2026, BRIEF-N N1.1–N1.2).
 *  1) «К последним сообщениям» стояла отдельной полосой между лентой и строкой ввода: лента прыгала по высоте,
 *     когда кнопка появлялась. Кнопка должна плавать над лентой: обёртка без высоты и без перехвата касаний.
 *  2) Значок канала на круглой кнопке уходил ПОД микрофон: у `.vr-mic` z-index 6, у значка — ничего.
 */
const SRC = join(__dirname, "..", "..");
const css = (file: string) => readFileSync(join(SRC, file), "utf8").replace(/\/\*[\s\S]*?\*\//g, "");
const rulesFor = (text: string, selector: RegExp): string[] =>
  [...text.matchAll(/([^{}]+)\{([^{}]*)\}/g)].filter((m) => selector.test(m[1])).map((m) => m[2]);
const zIndex = (body: string) => Number(/z-index:\s*(\d+)/.exec(body)?.[1] ?? NaN);

describe("экран переписки: слои", () => {
  it("«К последним сообщениям» плавает над лентой и не меняет её высоту", () => {
    const text = css("theme-2026-clean-messages.css");
    const wrap = rulesFor(text, /\.clean-jump-latest\s*$/).join(";");
    expect(wrap).toMatch(/height:\s*0/);
    expect(wrap).toMatch(/pointer-events:\s*none/);
    const button = rulesFor(text, /\.clean-jump-latest\s*>\s*(button|\.pill)\s*$/).join(";");
    expect(button).toMatch(/position:\s*absolute/);
    expect(button).toMatch(/pointer-events:\s*auto/);
    // Старое правило оболочки с отступами полосы не должно возвращать ей высоту.
    expect(css("theme-2026-clean.css")).not.toMatch(/\.clean-jump-latest\s*\{[^}]*padding/);
  });

  it("значок канала лежит над кнопкой микрофона", () => {
    const mic = zIndex(rulesFor(css("components/voiceRecorder.css"), /^\s*\.vr-mic\s*$/).join(";"));
    const badge = zIndex(rulesFor(css("theme-look-royal-chats.css"), /\.ry-send-wrap\s*>\s*\.ry-chat-ch\s*$/).join(";"));
    expect(mic).toBeGreaterThan(0);
    expect(badge).toBeGreaterThan(mic);
  });
});
