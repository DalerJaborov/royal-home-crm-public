#!/usr/bin/env node
// node --test scripts/audit-price-change-door.test.mjs   (входит в npm run test:scripts)
//
// Сторож «цена объекта мимо общей двери» (scripts/audit-price-change-door.mjs, 28.12.2026). Каждое правило проверено
// поломкой в одноразовом «репозитории»: голая запись цены, spread, переменная с типом, сырой SQL, общая запись без
// второго шага — краснеют; те же записи у двери — зелёные.
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { checkAgainstBaseline, scanPriceWrites } from "./audit-price-change-door.mjs";

const PRELUDE = `
type Data = { price?: number; title?: string; version?: unknown };
type OnlyTitle = { title?: string };
declare const db: { property: { update(a: { where: unknown; data: Data }): Promise<unknown>; updateMany(a: { where: unknown; data: Data }): Promise<unknown> }; $executeRaw(s: TemplateStringsArray, ...v: unknown[]): Promise<number> };
declare function stagePropertyPriceDelivery(...a: unknown[]): Promise<void>;
declare function runPostUpdateEffects(...a: unknown[]): Promise<void>;
declare function updatePropertyThroughPriceDoor(...a: unknown[]): Promise<void>;
declare function afterPriceDoor(...a: unknown[]): Promise<void>;
`;

function repo(files) {
  const root = mkdtempSync(path.join(tmpdir(), "price-door-"));
  mkdirSync(path.join(root, "apps/api/src"), { recursive: true });
  writeFileSync(path.join(root, "apps/api/tsconfig.json"), JSON.stringify({ compilerOptions: { strict: true, target: "ES2022", module: "ESNext", moduleResolution: "Bundler", noEmit: true }, include: ["src"] }));
  for (const [name, body] of Object.entries(files)) writeFileSync(path.join(root, "apps/api/src", name), PRELUDE + body);
  return root;
}
const problemsOf = (files, baseline = {}) => checkAgainstBaseline(scanPriceWrites(repo(files)), baseline);

test("голая запись цены — красное", () => {
  const p = problemsOf({ "a.ts": "export async function f() { await db.property.update({ where: {}, data: { price: 1 } }); }" });
  assert.equal(p.length, 1);
  assert.match(p[0], /a\.ts:\d+ — цена объекта пишется мимо двери/);
});

test("цена через spread и через переменную с типом — красное", () => {
  const p = problemsOf({
    "b.ts": "export async function f() { const x = { price: 2 }; await db.property.update({ where: {}, data: { ...x } }); }",
    "c.ts": "export async function f(d: Data) { await db.property.updateMany({ where: {}, data: d }); }",
  });
  assert.equal(p.length, 2);
});

test("тип без цены — не запись цены", () => {
  const p = problemsOf({ "d.ts": "export async function f(d: OnlyTitle) { await db.property.update({ where: {}, data: d as Data }); }" });
  // `as Data` снимается: смотрим тип исходного выражения.
  assert.deepEqual(p, []);
});

test("сырой SQL с ценой — красное", () => {
  const p = problemsOf({ "e.ts": 'export async function f() { await db.$executeRaw`UPDATE "Property" SET "price" = ${1}`; }' });
  assert.equal(p.length, 1);
});

test("та же запись у двери — зелёное; без второго шага в файле — красное", () => {
  const ok = problemsOf({ "g.ts": "export async function f() { await db.property.update({ where: {}, data: { price: 1 } }); await stagePropertyPriceDelivery(); } export async function g() { await runPostUpdateEffects(); }" });
  assert.deepEqual(ok, []);
  const half = problemsOf({ "h.ts": "export async function f() { await db.property.update({ where: {}, data: { price: 1 } }); await stagePropertyPriceDelivery(); }" });
  assert.equal(half.length, 1);
});

test("общая запись без afterPriceDoor — красное, с ним — зелёное", () => {
  assert.equal(problemsOf({ "i.ts": "export async function f() { await updatePropertyThroughPriceDoor(); }" }).length, 1);
  assert.deepEqual(problemsOf({ "j.ts": "export async function f() { await updatePropertyThroughPriceDoor(); await afterPriceDoor(); }" }), []);
});

test("база: только убывает и требует причину", () => {
  const files = { "k.ts": "export async function f() { await db.property.update({ where: {}, data: { price: 1 } }); }" };
  assert.deepEqual(problemsOf(files, { "apps/api/src/k.ts": { count: 1, reason: "причина длиннее десяти знаков" } }), []);
  assert.equal(problemsOf(files, { "apps/api/src/k.ts": { count: 1, reason: "" } }).length, 1);
  assert.equal(problemsOf(files, { "apps/api/src/k.ts": { count: 2, reason: "причина длиннее десяти знаков" } }).length, 1);
});
