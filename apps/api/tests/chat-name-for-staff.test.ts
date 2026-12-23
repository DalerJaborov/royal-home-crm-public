import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { chatNameForStaff } from "../src/lib/clientOrigin.js";

/**
 * НИК КАНАЛА СОТРУДНИКАМ НЕ ПОКАЗЫВАЕМ (владелец 17.08.2026; ревью 24.12.2026). С 24.12 имя пишется и в чаты ядра
 * (lib/chatPeerName.ts), у Instagram без имени профиля — «@ник». Уведомления, сводки и Шабнам, которые раньше у ядра
 * получали пустое `BotConversation.name` и писали «диалог Instagram», начали бы показывать ник. Одна дверь —
 * `chatNameForStaff`: настоящее имя или null (дальше прежний запасной текст). Примеры обезличены.
 */
describe("chatNameForStaff", () => {
  it("имя проходит, ник и подпись канала — нет", () => {
    expect(chatNameForStaff("Мадина")).toBe("Мадина");
    expect(chatNameForStaff("  Фарход ")).toBe("Фарход");
    expect(chatNameForStaff("@some.nick")).toBeNull();
    expect(chatNameForStaff("Клиент из Instagram")).toBeNull();
    expect(chatNameForStaff("")).toBeNull();
    expect(chatNameForStaff(null)).toBeNull();
  });

  it("все места, где имя чата уходит сотруднику текстом, идут через дверь", () => {
    const src = (f: string) => readFileSync(join(__dirname, "..", "src", f), "utf8");
    const sites: Array<[string, number]> = [
      ["lib/phoneLeadWatchdog.ts", 2],
      ["lib/clientWaitingAlert.ts", 2],
      ["lib/customerHeldMessage.ts", 1],
      ["routes/dashboardMissionControl.ts", 1],
      ["lib/botConversationExplain.ts", 1],
    ];
    for (const [file, n] of sites) {
      const text = src(file);
      // Сырое имя чата в текст сотруднику: `row.name?.trim()`, `chat.name?.trim()`, `s.name ?` и т.п.
      expect(text, file).not.toMatch(/\b(row|chat|s)\.name\?\.trim\(\)|\bs\.name \?|safe\(row\.name\)/);
      expect((text.match(/chatNameForStaff\(/g) ?? []).length, file).toBeGreaterThanOrEqual(n);
    }
  });
});
