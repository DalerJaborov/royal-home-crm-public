#!/usr/bin/env node
// node --test scripts/audit-property-text-mask.test.mjs   (входит в npm run test:scripts)
//
// Сторож «текст объекта мимо маски» (scripts/audit-property-text-mask.mjs): каждое правило
// проверено внесением поломки — сырой safeField(p.title), рост числа, запись без причины,
// снятая полная маска группы, возвращённое в группу право properties.viewOwners, десять
// нарочных поломок второго ревью (по очереди в ai/, routes/, messengers/, push.ts).
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { analyzeSource, check } from "./audit-property-text-mask.mjs";

const count = (code) => analyzeSource(code).length;
const SCRIPT = path.join(path.dirname(fileURLToPath(import.meta.url)), "audit-property-text-mask.mjs");
const REPLY_OK = "export function s(protectedText) { return hidePhonesCompletely(protectedText); }\n";
const BOT_OK = 'const GROUP_HIDDEN_PERMISSIONS = [\n  "clients.viewPhone",\n  "properties.viewOwners",\n];\n';
const TOOL_OK = "const a = { title: propertyField(actor, p.title), address: propertyField(actor, p.address, 200) };\n";
const ASSISTANT_OK = 'export async function runAuditedTool() {\n  return actor.surface === "telegram-group" ? hidePhonesDeep(result) : result;\n}\n';
const DOOR_OK = 'export async function postToTeamGroup(input, now = new Date()) {\n  if (textHasPhone(input.html.replace(/<[^>]+>/g, ""))) return "blocked";\n  return "sent";\n}\n';

function repo(files = {}, baseline = { files: {} }) {
  const dir = mkdtempSync(path.join(tmpdir(), "rh-prop-mask-"));
  const all = {
    "apps/api/src/telegram/assistantReply.ts": REPLY_OK,
    "apps/api/src/telegram/assistantBot.ts": BOT_OK,
    "apps/api/src/ai/assistant/tools/findX.ts": TOOL_OK,
    "apps/api/src/ai/assistant.ts": ASSISTANT_OK,
    "apps/api/src/lib/shabnamRoles/groupDoor.ts": DOOR_OK,
    ...files,
  };
  for (const [rel, body] of Object.entries(all)) {
    mkdirSync(path.dirname(path.join(dir, rel)), { recursive: true });
    writeFileSync(path.join(dir, rel), body);
  }
  writeFileSync(path.join(dir, ".property-text-mask-baseline.json"), JSON.stringify(baseline));
  return dir;
}

test("чистое дерево — зелёное", () => {
  assert.deepEqual(check(repo()), []);
});

test("сырой safeField(p.title) в инструменте — красное", () => {
  const problems = check(repo({ "apps/api/src/ai/assistant/tools/findX.ts": "const a = { title: safeField(p.title) };\n" }));
  assert.equal(problems.length, 1);
  assert.match(problems[0], /findX\.ts: 1 вывод/);
});

test("plainField(property.landmark) и описание через ?. — тоже ловятся", () => {
  assert.equal(count("const f = (property, s) => { plainField(property.landmark, 80); safeField(s.property?.description); };"), 2);
});

test("в комментарии — не вывод", () => {
  assert.equal(count("// safeField(p.title)\n/* plainField(p.address) */\nconst u = 'https://x';"), 0);
});

test("запись в базе без причины не принимается", () => {
  const problems = check(repo(
    { "apps/api/src/ai/assistant/tools/expense.ts": "safeField(row.title);" },
    { files: { "apps/api/src/ai/assistant/tools/expense.ts": { count: 1, reason: "" } } },
  ));
  assert.ok(problems.some((p) => /нет причины/.test(p)));
});

test("число совпадений только убывает: стало меньше — просит уменьшить", () => {
  const problems = check(repo(
    { "apps/api/src/ai/assistant/tools/expense.ts": "safeField(row.title);" },
    { files: { "apps/api/src/ai/assistant/tools/expense.ts": { count: 2, reason: "Название статьи расхода компании" } } },
  ));
  assert.ok(problems.some((p) => /уменьшите число/.test(p)));
});

test("групповая маска без полного закрытия номера — красное", () => {
  const problems = check(repo({ "apps/api/src/telegram/assistantReply.ts": "return maskAssistantContacts(protectedText);\n" }));
  assert.ok(problems.some((p) => /закрывать номер целиком/.test(p)));
});

test("properties.viewOwners снова в группе (строка убрана из списка) — красное", () => {
  const problems = check(repo({ "apps/api/src/telegram/assistantBot.ts": 'const GROUP_HIDDEN_PERMISSIONS = [\n  "clients.viewPhone",\n  // "properties.viewOwners",\n];\n' }));
  assert.ok(problems.some((p) => /properties\.viewOwners/.test(p)));
});

test("запуск скрипта: код возврата 1 на поломке, 0 на чистом", () => {
  const bad = repo({ "apps/api/src/ai/assistant/tools/findX.ts": "safeField(p.description, 600);" });
  assert.equal(spawnSync(process.execPath, [SCRIPT, "--root", bad]).status, 1);
  assert.equal(spawnSync(process.execPath, [SCRIPT, "--root", repo()]).status, 0);
});

// ── Семь поломок первого ревью 30.11.2026: первая версия сторожа краснела только на трёх. ──
const TOOL = "apps/api/src/ai/assistant/tools/findX.ts";
const red = (files) => check(repo(files));

test("голое `title: p.title` в ответе инструмента — красное", () => {
  assert.ok(red({ [TOOL]: "export const f = (p: any) => { return { title: p.title, rooms: p.rooms }; };\n" }).some((p) => /findX\.ts: 1 вывод/.test(p)));
});

test("safeField(String(p.landmark)) — красное", () => {
  assert.ok(red({ [TOOL]: "export const f = (p: any) => safeField(String(p.landmark));\n" }).some((p) => /findX\.ts/.test(p)));
});

test("откат быстрого пути «ОБ-88» к сырому названию — красное", () => {
  const fast = 'export const f = (p: any, code: string, href: string) => { return { kind: "property", code, title: p.title, href }; };\n';
  assert.ok(red({ "apps/api/src/ai/assistantFastPath.ts": fast }).some((p) => /assistantFastPath\.ts/.test(p)));
});

test("проверка номера в groupDoor выключена — красное", () => {
  const off = DOOR_OK.split("\n").filter((line) => !line.includes("textHasPhone")).join("\n");
  assert.ok(red({ "apps/api/src/lib/shabnamRoles/groupDoor.ts": off }).some((p) => /groupDoor/.test(p)));
});

test("safeField(p.description) — красное", () => {
  assert.ok(red({ [TOOL]: "export const f = (p: any) => safeField(p.description, 600);\n" }).some((p) => /findX\.ts/.test(p)));
});

test("properties.viewOwners возвращено в группу — красное", () => {
  const bot = 'const GROUP_HIDDEN_PERMISSIONS = [\n  "clients.viewPhone",\n];\n';
  assert.ok(red({ "apps/api/src/telegram/assistantBot.ts": bot }).some((p) => /viewOwners/.test(p)));
});

test("маска ответа группы снова «кроме середины» — красное", () => {
  assert.ok(red({ "apps/api/src/telegram/assistantReply.ts": "return maskPhonesInFreeText(protectedText);\n" }).some((p) => /целиком/.test(p)));
});

test("маска ответа инструмента в группе (hidePhonesDeep) снята — красное", () => {
  assert.ok(red({ "apps/api/src/ai/assistant.ts": "export async function runAuditedTool() { return result; }\n" }).some((p) => /hidePhonesDeep/.test(p)));
});

// ── Десять поломок второго ревью (guard.mjs): каждая — в каждой из четырёх зон кода. ──
const MUTATIONS = {
  "деструктуризация": "export const zz1 = (p: any) => { const { description } = p; return { text: description }; };\n",
  "псевдоним": "export const zz2 = (p: any) => { const d = p.description; return safeField(d); };\n",
  'p["description"]': 'export const zz3 = (p: any) => ({ text: p["description"] });\n',
  "конкатенация": 'export const zz4 = (p: any) => "Описание: " + p.description;\n',
  "переименованный ключ": "export const zz5 = (p: any) => ({ desc: p.description });\n",
  "notes/sellerName/ownerName": "export const zz6 = (p: any) => ({ notes: p.notes, seller: p.sellerName, owner: p.ownerName });\n",
  "[title,address].join": 'export const zz7 = (p: any) => [p.title, p.address].join(", ");\n',
  "{...p}": "export const zz8 = (p: any) => ({ ...p });\n",
  "шаблон с пробелами": "export const zz9 = (p: any) => `${ p.description }`;\n",
  "{title: p.title}": "export const zz10 = (p: any) => ({ title: p.title });\n",
  "{description: d} в шаблоне": "export const zz11 = (p: any) => { const { description: d } = p; return `x ${d}`; };\n",
  "p?.address?.trim()": "export const zz12 = (p: any) => ({ a: p?.address?.trim() });\n",
  // ── Тринадцать поломок четвёртого ревью (rv-shabnam4/guard.mjs): прежний сторож пропускал восемь. ──
  "Object.values(p).join": "export const q1 = (p: any) => Object.values(p).join(' ');\n",
  "JSON.stringify(row)": "export const q2 = (row: any) => JSON.stringify(row);\n",
  "Object.entries(row)": "export const q3 = (row: any) => Object.entries(row).map(([k, v]) => k + v).join();\n",
  "({description: body}) => …": "export const q4 = ({ description: body }: any) => ({ text: body });\n",
  "цикл": "export const q5 = (rows: any[]) => { const out: string[] = []; for (const r of rows) out.push(r.description); return out; };\n",
  "присваивание в объект": "export const q6 = (p: any) => { const o: any = {}; o.text = p.description; return o; };\n",
  "sellerPhone/ownerContact": "export const q7 = (p: any) => ({ phone: p.sellerPhone, owner: p.ownerContact });\n",
  "x.data.description": "export const q8 = (x: any) => ({ t: x.data.description });\n",
  "p[F]": "const F = 'description'; export const q9 = (p: any) => ({ t: p[F] });\n",
  "?:": "export const q10 = (p: any, ok: boolean) => ({ t: ok ? p.description : '' });\n",
  "??": "export const q11 = (p: any) => ({ t: p.description ?? '' });\n",
  "{...row}": "export const q12 = (row: any) => ({ ...row, id: 1 });\n",
  "transcript/voiceText": "export const q13 = (c: any) => ({ t: c.transcript, v: c.voiceText });\n",
  // ── Пятое ревью (rv-shabnam5/guard5.mjs): прежний сторож пропускал 15 из 23. ──
  "res.json({ data: { description } })": "export function r1(req: any, res: any, p: any) { res.json({ data: { description: p.description } }); }\n",
  "ключи include/update вне Prisma": "export const r2 = (p: any) => ({ include: p.description, update: p.notes });\n",
  "поле объекта-псевдонима": "export const r3 = (p: any) => { const o = { t: p.description }; return o.t; };\n",
  "const [d] = [p.description]": "export const r4 = (p: any) => { const [d] = [p.description]; return d; };\n",
  "Map.set/get": "const m = new Map(); export const r5 = (p: any) => { m.set(1, p.description); return m.get(1); };\n",
  "new URLSearchParams": "export const r6 = (p: any) => fetch('https://x?' + new URLSearchParams({ text: p.description }));\n",
  "new Response": "export const r7 = (p: any) => new Response(p.description);\n",
  "Reflect.get": "export const r8 = (p: any) => Reflect.get(p, 'description');\n",
  "склейка ключа": "export const r9 = (p: any) => p['descr' + 'iption'];\n",
  "p.sellerClient.phone": "export const r10 = (p: any) => ({ phone: p.sellerClient.phone });\n",
  "reelsCaption/videoHandoffLastFactsText/documents": "export const r11 = (p: any) => ({ t: p.reelsCaption, f: p.videoHandoffLastFactsText, d: p.documents });\n",
  "db.sendMessage": "export const r12 = (p: any, db: any) => db.sendMessage(p.description);\n",
  "tx.telegram.send": "export const r13 = (p: any, tx: any) => tx.telegram.send(p.notes);\n",
  "logAudit как вывод": "export const r14 = (p: any) => logAudit({ text: p.description });\n",
  "Set.add": "export const r15 = (p: any, s: Set<string>) => { s.add(p.description); return [...s]; };\n",
  "{description, ...rest} = p": "export const r16 = (p: any) => { const { description, ...rest } = p; return rest; };\n",
  "find(cb)?.description": "export const r17 = (ps: any[]) => ps.find((p) => p.description)?.description;\n",
  "параметр по умолчанию": "export function r18({ description = '' }: any) { return description; }\n",
  "for (const { description } of rows)": "export const r19 = (rows: any[]) => { const o: string[] = []; for (const { description } of rows) o.push(description); return o; };\n",
  "геттер класса": "export class R20 { constructor(private p: any) {} get t() { return this.p.description; } }\n",
  "({ notes }) => send(notes)": "export const r21 = (ps: any[], send: any) => ps.forEach(({ notes }) => send(notes));\n",
  "Promise.resolve": "export const r22 = (p: any) => Promise.resolve(p.description);\n",
  "&& send()": "export const r23 = (p: any) => p.description && send(p.description);\n",
};
const ZONES = [
  "apps/api/src/ai/assistant/tools/propertyPresenter.ts",
  "apps/api/src/routes/propertyX.ts",
  "apps/api/src/messengers/propertyX.ts",
  "apps/api/src/push.ts",
];
/** Безымянная запись («row») целиком — нарушение только в файле про объекты: в push.ts такой код про другое. */
const ROW_ONLY = new Set(["JSON.stringify(row)", "Object.entries(row)", "{...row}"]);
for (const [name, code] of Object.entries(MUTATIONS)) {
  for (const zone of ZONES.filter((z) => !ROW_ONLY.has(name) || /property/i.test(z))) {
    test(`поломка «${name}» в ${zone.replace("apps/api/src/", "")} — красное`, () => {
      const problems = red({ [zone]: code });
      assert.ok(problems.some((p) => p.startsWith(zone)), `не поймано: ${problems.join(" | ")}`);
    });
  }
}

test("поломка, дописанная в файл, уже внесённый в базу, поднимает число — красное", () => {
  const file = "apps/api/src/routes/propertyX.ts";
  const base = "export const ok = (p: any) => ({ title: p.title });\n";
  const baseline = { files: { [file]: { count: 1, reason: "Название статьи, не объект (проверка теста)" } } };
  assert.deepEqual(check(repo({ [file]: base }, baseline)), []);
  assert.ok(check(repo({ [file]: base + MUTATIONS["{title: p.title}"] }, baseline)).length > 0);
});

test("danger считается отдельно от title: подмена title на description при том же числе — красное", () => {
  const file = "apps/api/src/routes/propertyX.ts";
  const baseline = { files: { [file]: { count: 1, reason: "Название статьи, не объект (проверка теста)" } } };
  assert.ok(check(repo({ [file]: "export const ok = (p: any) => ({ d: p.description });\n" }, baseline)).length >= 1);
});

test("зелёное: поле обёрнуто в маску номеров (в том числе всё, что течёт в неё)", () => {
  assert.equal(count("export const a = (p: any) => ({ title: maskPhonesInText(p.title) });"), 0);
  assert.equal(count("export const b = (p: any, actor: any) => safeField(propertyField(actor, p.description, 600));"), 0);
  assert.equal(count("export const c = (p: any) => hidePhonesCompletely([p.title, p.address].join(', '));"), 0);
  assert.equal(count("export const d = (p: any) => { const t = p.description; return hidePhonesCompletely(t); };"), 0);
});

test("зелёное: условия, сравнения, длина, typeof, Prisma-запрос, логи", () => {
  assert.equal(count("export function a(p: any) { if (p.title) { run(); } }"), 0);
  assert.equal(count("export const b = (p: any) => p.title === 'x' && !p.description && p.address.length > 3 && typeof p.notes === 'string';"), 0);
  assert.equal(count("export const c = () => prisma.property.findMany({ select: { title: true, address: true }, where: { title: { contains: q } } });"), 0);
  assert.equal(count("export const d = (p: any) => prisma.property.findMany({ where: { title: p.title, OR: [{ address: p.address }] }, orderBy: { title: 'asc' } });"), 0);
  assert.equal(count("export const e = (p: any) => p.title.toLowerCase().includes('x') ? 1 : 0;"), 0);
  assert.equal(count("export function f(p: any) { console.log(p.title); logSystemError(p.address); }"), 0);
});

test("зелёное осталось зелёным — Prisma с data/where, запись через tx, длина псевдонима, Date", () => {
  assert.equal(count("export const a = (p: any) => prisma.property.update({ where: { id: p.id }, data: { description: p.description } });"), 0);
  assert.equal(count("export const b = (p: any, tx: any) => tx.property.create({ data: { title: p.title, notes: p.notes } });"), 0);
  assert.equal(count("export const c = (p: any) => { const o = { t: p.description }; return o.t.length; };"), 0);
  assert.equal(count("export const d = (p: any, s: Set<string>) => { s.add(p.title); return s.size; };"), 0);
  assert.equal(count("export const e = (p: any) => new Date(p.title).getTime();"), 0);
});

test("реальное дерево apps/api/src зелёное и разбирается быстрее 30 секунд", () => {
  const t0 = Date.now();
  const r = spawnSync(process.execPath, [SCRIPT], { encoding: "utf8" });
  assert.equal(r.status, 0, r.stderr);
  assert.ok(Date.now() - t0 < 30_000);
});

const ROUTE = "apps/api/src/routes/listX.ts";
const NESTED = 'const rows = await prisma.deal.findMany({ include: { property: { select: { id: true, title: true } } } });\n';

test("ответ REST со вложенным названием объекта без маски в файле — красное", () => {
  const problems = red({ [ROUTE]: `${NESTED}res.json(rows);\n` });
  assert.ok(problems.some((p) => p.startsWith(`${ROUTE}: вложенный объект`)), problems.join("\n"));
});

test("вложенное название через maskNestedPropertyTitle — зелёное", () => {
  assert.deepEqual(red({ [ROUTE]: `${NESTED}res.json(rows.map((r) => maskNestedPropertyTitle(r, canViewOwners)));\n` }), []);
});

test("вложенный select без текстовых полей — не нарушение", () => {
  assert.deepEqual(red({ [ROUTE]: 'const rows = await prisma.deal.findMany({ include: { property: { select: { id: true, shortId: true, photos: { select: { title: true } } } } } });\nres.json(rows);\n' }), []);
});
