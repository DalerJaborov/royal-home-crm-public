import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { chatAvatar } from "../chatName";

/**
 * КРУЖОК ЧАТА — ОДНО ПРАВИЛО НА СПИСОК, ШАПКУ И СВЕДЕНИЯ (24.12.2026): в списке «2к», а в шапке того же чата «И2» / «П3»,
 * у безымянных «I2» (из «Instagram, 24 дек») и «+» (из номера). Есть имя — буквы имени; есть подпись интереса — её метка;
 * иначе — нейтральный значок человека.
 */
describe("chatAvatar", () => {
  it("имя — буквы имени", () => {
    expect(chatAvatar({ name: "Мадина Каримова", unnamed: false })).toEqual({ label: undefined, icon: false });
  });
  it("безымянный с интересом — метка, как в списке", () => {
    expect(chatAvatar({ name: "Продаёт 3к · Варзоб", unnamed: true, interest: { badge: "3к" } })).toEqual({ label: "3к", icon: false });
  });
  it("безымянный без метки (номер, «Instagram, 24 дек») — значок человека, а не обрывки букв", () => {
    expect(chatAvatar({ name: "Instagram, 24 дек", unnamed: true, interest: null })).toEqual({ label: undefined, icon: true });
    expect(chatAvatar({ name: "+992900111222", unnamed: true })).toEqual({ label: undefined, icon: true });
    expect(chatAvatar({ name: "", unnamed: false })).toEqual({ label: undefined, icon: true });
  });
  it("сторож: список, шапка и сведения берут кружок из chatAvatar", () => {
    const root = join(__dirname, "..", "..");
    for (const file of ["components/look/chats/RoyalDialogRow.tsx", "components/look/chats/RoyalContactSheet.tsx", "pages/Messages.tsx"]) {
      const text = readFileSync(join(root, file), "utf8");
      const avatars = text.match(/<RhAvatar\b[^>]*>/g) ?? [];
      expect(avatars.length, file).toBeGreaterThan(0);
      for (const tag of avatars) expect(tag, file).toMatch(/\{\.\.\.chatAvatar\(/);
    }
  });
});
