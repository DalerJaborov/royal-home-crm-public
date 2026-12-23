import { readdirSync, readFileSync, statSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { BOT_QUIET_REASONS } from "@royal-home/shared";

/**
 * СТОРОЖ: БОТ МОЛЧИТ ТОЛЬКО ЧЕРЕЗ ОДНУ ДВЕРЬ (23.12.2026, охота на ошибки 22.12, пункт 1).
 *
 * Было ~40 голых `shouldReply: false` в messengers/conversation.ts и соседях: молчание без причины, и повтор «зависших»
 * не мог отличить «бот решил молчать» от «бот сломался» — и отвечал там, где бот сам промолчал. Теперь молчание
 * собирает только messengers/quietTurn.ts (quietTurn / quietFields) с кодом причины из BOT_QUIET_REASONS
 * (packages/shared/src/botTurnTrace.ts). Новый голый `shouldReply: false` в коде сервера — красный тест.
 */
const SRC = path.resolve(__dirname, "../src");
const DOOR = path.join(SRC, "messengers", "quietTurn.ts");

function tsFiles(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const full = path.join(dir, name);
    if (statSync(full).isDirectory()) return name === "generated" ? [] : tsFiles(full);
    return full.endsWith(".ts") ? [full] : [];
  });
}
/** Код без комментариев (номера строк сохраняются): строки `//` и блоки `/* ... *\/` не считаются. */
function codeOnly(text: string): string {
  return text.replace(/\/\*[\s\S]*?\*\//g, (block) => block.replace(/[^\n]/g, "")).replace(/(^|[^:"'`\\])\/\/.*$/gm, "$1");
}

describe("одна дверь молчания бота", () => {
  it("в коде сервера нет голого shouldReply: false вне messengers/quietTurn.ts", () => {
    const offenders = tsFiles(SRC).filter((file) => file !== DOOR)
      .flatMap((file) => codeOnly(readFileSync(file, "utf8")).split("\n")
        .map((line, index) => ({ line, index }))
        .filter(({ line }) => /shouldReply\s*:\s*false\b/.test(line))
        .map(({ index }) => `${path.relative(SRC, file)}:${index + 1}`));
    expect(offenders, "молчание бота — только quietTurn(причина) / quietFields(причина) из messengers/quietTurn.ts").toEqual([]);
  });

  it("каждая причина молчания — либо «решение» (повтор не отвечает), либо «ожидание» (повтор может ответить)", () => {
    for (const [reason, kind] of Object.entries(BOT_QUIET_REASONS)) expect([reason, kind]).toEqual([reason, expect.stringMatching(/^(decision|wait)$/)]);
    // Решения, которые чинили 23.12: без них повтор снова ответит там, где бот промолчал.
    for (const reason of ["silent_input", "ack_only", "repeat_thanks", "reply_attempted"] as const) expect(BOT_QUIET_REASONS[reason]).toBe("decision");
  });
});
