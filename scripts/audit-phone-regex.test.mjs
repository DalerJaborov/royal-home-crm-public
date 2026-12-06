// Сторож audit:phone-regex проверяется внесением той поломки, которую он обязан ловить (CLAUDE.md).
import { test } from "node:test";
import assert from "node:assert/strict";
import { isPhoneTextRegex, regexLiterals, scan } from "./audit-phone-regex.mjs";

const flagged = (code) => regexLiterals(code).filter(isPhoneTextRegex).map((r) => r.source);

test("самодельная маска номера — краснеет (литерал, new RegExp, разные записи)", () => {
  assert.equal(flagged(String.raw`const RE = /\+?\d[\d\s()-]{7,}\d/g; text.replace(RE, "•");`).length, 1);
  assert.equal(flagged(String.raw`text.replace(/(?<!\d)9\d{8}(?!\d)/g, "x")`).length, 1);
  assert.equal(flagged(String.raw`const r = new RegExp("992\\d{9}", "g");`).length, 1);
  assert.equal(flagged(String.raw`if (/(?:\d[\s.-]?){9,}/.test(t)) {}`).length, 1);
});

test("не маска — не краснеет: проверка поля целиком, общие шаблоны, даты", () => {
  assert.deepEqual(flagged(String.raw`/^\d{9,15}$/.test(phone)`), []);
  assert.deepEqual(flagged(String.raw`s.replace(/\d+/g, "")`), []);
  assert.deepEqual(flagged(String.raw`s.split(/[^\p{L}]+/u)`), []);
  assert.deepEqual(flagged(String.raw`/\d{2}\.\d{2}\.\d{4}/.test(s)`), []);
});

test("живое дерево: каждая находка — в базе с причиной (иначе npm run audit:phone-regex красный)", () => {
  const findings = scan();
  assert.ok(Array.isArray(findings));
  assert.ok(!findings.some((f) => f.file === "apps/api/src/lib/phoneTextMask.ts"), "сам модуль не проверяется");
});
