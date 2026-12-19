import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

/**
 * СТОРОЖ ИСКЛЮЧЕНИЙ ИЗ ДНЕВНОГО ПРЕДЕЛА РАСХОДОВ НА ИИ (19.12.2026).
 *
 * callAiText (ai/client.ts) отказывает вызову, когда дневной предел исчерпан, —
 * кроме вызовов с `customerCritical: true`: живой ответ клиенту и приём его
 * заявки. Список держится закрытым В ОБЕ СТОРОНЫ:
 *  - каждый вызов callAiText в файлах ниже несёт пометку — иначе при исчерпанном
 *    пределе бот замолчит клиенту или заявка потеряется;
 *  - пометки нет больше нигде — иначе любая фоновая задача тихо выйдет из-под
 *    предела, и он перестанет защищать месячный бюджет.
 * Новый вызов на пути клиента — дописать сюда файл с причиной, а не ставить
 * пометку молча.
 *
 * Клиентский агент (lib/customer*, ai/customerAgent*) callAiText не зовёт вовсе:
 * его модель идёт через callGeminiTools с providerOperation и своим дневным
 * бюджетом (ai/providerBudget.ts). Позвать оттуда callAiText без providerOperation
 * значит отдать живой ответ под общий предел — третья проверка ниже.
 */

const SRC = path.join(path.dirname(fileURLToPath(import.meta.url)), "../src");

const EXEMPT: Record<string, string> = {
  "messengers/comments.ts": "публичный ответ и модерация под постами Instagram/Facebook",
  "messengers/telegramGroupComments.ts": "публичный ответ в группе Telegram",
  "ai/leadQualifier.ts": "основной ответ бота клиенту (старый путь)",
  "ai/shortAgentReply.ts": "короткая фраза клиенту: заявка принята, напоминание, просьба номера",
  "ai/replyWorthGuard.ts": "ответить ли клиенту по существу после принятой заявки",
  "ai/leadOnlyIntent.ts": "режим «только заявки» и оператор приёма (понимание и ответ клиенту)",
  "lib/newInquiryDetector.ts": "новая просьба уже принятого клиента",
  "ai/incomingCallLead.ts": "заявка из входящего звонка клиента",
};

function walk(dir: string, out: string[] = []): string[] {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      if (entry.name !== "generated") walk(p, out);
    } else if (p.endsWith(".ts")) out.push(p);
  }
  return out;
}

const files = walk(SRC).map((abs) => ({ rel: path.relative(SRC, abs).split(path.sep).join("/"), text: fs.readFileSync(abs, "utf8") }));
const CALL = /\bcallAiText\s*(?:<[^>(]*>)?\s*\(/g;
const MARK = /\bcustomerCritical:\s*true\b/g;
const HAS_CALL = /\bcallAiText\s*(?:<[^>(]*>)?\s*\(/;
const HAS_MARK = /\bcustomerCritical:\s*true\b/;

describe("исключения из дневного предела ИИ", () => {
  it("сторож видит настоящие файлы (иначе проверяет пустоту)", () => {
    expect(files.length).toBeGreaterThan(200);
    for (const rel of Object.keys(EXEMPT)) expect(files.some((f) => f.rel === rel), rel).toBe(true);
  });

  it("каждый вызов callAiText в файлах пути клиента помечен customerCritical", () => {
    for (const rel of Object.keys(EXEMPT)) {
      const text = files.find((f) => f.rel === rel)!.text;
      const calls = text.match(CALL)?.length ?? 0;
      expect(calls, `${rel}: вызовов callAiText`).toBeGreaterThan(0);
      expect(text.match(MARK)?.length ?? 0, `${rel}: пометок customerCritical`).toBe(calls);
    }
  });

  it("пометки customerCritical нет нигде, кроме списка", () => {
    const marked = files
      .filter((f) => f.rel !== "ai/client.ts" && HAS_MARK.test(f.text))
      .map((f) => f.rel)
      .sort();
    expect(marked).toEqual(Object.keys(EXEMPT).sort());
  });

  it("клиентский агент не зовёт callAiText (у него свой бюджет через providerOperation)", () => {
    const offenders = files
      .filter((f) => /^(lib\/customer[^/]*|ai\/customerAgent[^/]*)\.ts$/.test(f.rel))
      .filter((f) => HAS_CALL.test(f.text))
      .map((f) => f.rel);
    expect(offenders).toEqual([]);
  });
});
