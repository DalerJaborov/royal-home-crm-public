import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";

/**
 * СТОРОЖ «ЖИЗНЬ ШАБНАМ ПИШЕТ ТОЛЬКО ЧЕРЕЗ ДВЕРЬ» (29.11.2026, владелец: «не трогает клиентов, не пишет в чужие
 * группы»). Модуль lib/shabnamLife/* отправляет в группу только через lib/shabnamRoles/groupDoor.ts (группа команды
 * из Настроек, телефоны режутся), директору — только через telegram/staffNotice.ts. Прямые send*, каналы клиентов
 * (messengers, WhatsApp, Instagram) — запрещены. Проверен нарочной поломкой: импорт sendHtmlMessage из
 * telegram/api.js в wake.ts делает тест красным.
 */
const DIR = path.resolve(__dirname, "../src/lib/shabnamLife");
const FORBIDDEN = [
  /from\s+["'][^"']*telegram\/api\.js["']/u,
  /from\s+["'][^"']*messengers\//u,
  /from\s+["'][^"']*(?:whatsapp|instagram|facebook|meta)[^"']*["']/iu,
  /\bsend(?:Html)?Message\s*\(/u,
  /\bsendPhoto\w*\s*\(/u,
];

export function violations(source: string): string[] {
  return FORBIDDEN.filter((re) => re.test(source)).map((re) => re.source);
}

describe("жизнь Шабнам: одна дверь отправки", () => {
  const files = readdirSync(DIR).filter((f) => f.endsWith(".ts"));
  it("модуль существует", () => {
    expect(files.length).toBeGreaterThan(0);
  });
  for (const file of files) {
    it(`${file}: нет прямых отправок и клиентских каналов`, () => {
      expect(violations(readFileSync(path.join(DIR, file), "utf8"))).toEqual([]);
    });
  }
  it("сторож видит поломку", () => {
    expect(violations('import { sendHtmlMessage } from "../../telegram/api.js";\nawait sendHtmlMessage(id, "x");')).not.toEqual([]);
    expect(violations('import { x } from "../../messengers/conversation.js";')).not.toEqual([]);
  });
});
