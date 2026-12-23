import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { lazyLookSectionsIn } from "../lazyLookLayers";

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

  it("слитый отступ группы не наезжает: в новом виде у `.ry-cont` свой ноль, а старое правило не сливает пузырь с подписью канала", () => {
    // Старое правило телефона (theme-2026-mobile-chat.css) тянет пузырь вверх на `3px − var(--s3)`, считая, что лента
    // даёт gap 12 px; в новом виде gap 2 px — пузыри наезжали на 7 px (кадр 24.12.2026).
    const royal = rulesFor(css("theme-look-royal-chats.css"), /\.bub\.ry-cont\s*$/).join(";");
    expect(royal).toMatch(/margin-top:\s*0/);
    const legacy = css("theme-2026-mobile-chat.css");
    const merge = [...legacy.matchAll(/([^{}]+)\{([^{}]*)\}/g)].filter((m) => /margin-top:\s*calc\(3px/.test(m[2])).map((m) => m[1]);
    expect(merge.length).toBeGreaterThan(0);
    for (const sel of merge.join(",").split(",")) expect(sel).toMatch(/:not\(:has\(> \[data-message-channel\]:not\(\.sr-only\)\)\)/);
  });

  it("телефон: нижняя строка списка скруглена, как карточка (белые углы торчали из-под скругления)", () => {
    // Список на телефоне — обычная страница (overflow: visible), карточка своих детей не обрезает.
    const last = rulesFor(css("theme-look-royal-chats.css"), /section\[aria-label="Диалоги"\]\s+\.ry-chat-item:last-child\s*$/).join(";");
    expect(last).toMatch(/border-bottom-left-radius:\s*var\(--rh-r-lg\)/);
    expect(last).toMatch(/border-bottom-right-radius:\s*var\(--rh-r-lg\)/);
  });

  it("значок канала лежит над кнопкой микрофона", () => {
    const mic = zIndex(rulesFor(css("components/voiceRecorder.css"), /^\s*\.vr-mic\s*$/).join(";"));
    const badge = zIndex(rulesFor(css("theme-look-royal-chats.css"), /\.ry-send-wrap\s*>\s*\.ry-chat-ch\s*$/).join(";"));
    expect(mic).toBeGreaterThan(0);
    expect(badge).toBeGreaterThan(mic);
  });

  it("стартовые файлы стилей не упоминают ленивые слои нового вида (иначе падает сборка сайта)", () => {
    for (const file of ["theme-2026-mobile-shell.css", "theme-2026-clean-messages.css", "theme-2026-mobile-chat.css", "theme-2026-clean.css", "theme-look-royal.css"]) {
      expect(lazyLookSectionsIn(css(file).replace(/\/\*[\s\S]*?\*\//g, "")), file).toEqual([]);
    }
  });
});
