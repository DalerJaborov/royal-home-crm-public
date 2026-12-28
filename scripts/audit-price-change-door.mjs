#!/usr/bin/env node
/**
 * СТОРОЖ «ЦЕНА ОБЪЕКТА МИМО ОБЩЕЙ ДВЕРИ» (28.12.2026, шаг `npm run precheck` и CI).
 *
 * Владелец 28.12.2026: «когда цену меняешь, чтобы и в описании менялось, и в обложке, и в озвучке. Все 3 момента
 * должны быть всегда соблюдены». Аудит (docs/audit-price-change-three-sync-28-12.md) нашёл, что из пяти путей смены
 * цены через общую дверь шли только два (правка карточки и заявка «Цена изменилась»/Шабнам): правка цены с сайта
 * (вебхук `/site-listing-upserted`) и «Принять правку сайта» писали `price` голым `property.update` — без подписи
 * постов, без описания сайта, без озвучки, без обложки и без записи в историю цен.
 *
 * Дверь — две функции:
 *   — `stagePropertyPriceDelivery(tx, before, after, changedFields, context)` (lib/propertyPriceDelivery.ts) В ТОЙ ЖЕ
 *     транзакции, что и запись цены: история цен, подпись и описание сайта, очередь правки вышедших постов;
 *   — `runPostUpdateEffects({ priceActuallyChanged, priceCaptionStage, … })` (lib/propertyUpdateEffects.ts) после
 *     фиксации: озвучка, обложка, автоподбор, «что осталось руками» (lib/priceChangeFollowUp.ts).
 *
 * Правило (разбор исходника TypeScript compiler API С ТИПАМИ — иначе не видно `...dataWithoutVersion`):
 *   1. Запись в Property, которая может нести цену: `<что-угодно>.property.update|updateMany|upsert|updateManyAndReturn`,
 *      у которой в `data` (у upsert — в `update`) есть поле `price` — ключом, через spread или по типу переменной
 *      (тип `Prisma.PropertyUpdateInput` и родня цену НЕСЁТ: такая запись считается ценовой, пока не доказано иное);
 *      и сырой SQL (`$executeRaw…`) с `UPDATE "Property"` и `price`. Создание объекта (`create`) не смена цены.
 *   2. Такая запись обязана стоять в функции, которая сама зовёт `stagePropertyPriceDelivery` (внутренняя функция —
 *      колбэк транзакции), а файл обязан звать `runPostUpdateEffects`.
 *   3. Общая запись `updatePropertyThroughPriceDoor(tx, …)` (lib/priceDoor.ts) — шаг 1 двери; файл, который её зовёт,
 *      обязан звать и `afterPriceDoor(…)` (или `runPostUpdateEffects`).
 *   4. Известные места, где цена в данных по типу есть, а по делу не пишется, — в `.price-change-door-baseline.json`
 *      с причиной ≥10 знаков; число на файл только убывает (меньше записанного — тоже красное, базу надо поджать).
 *      `--write-baseline` пересобирает базу, причины старых записей сохраняются.
 *
 *   node scripts/audit-price-change-door.mjs [--root <dir>] [--write-baseline]
 *
 * Проверено внесением поломки (scripts/audit-price-change-door.test.mjs): голый `tx.property.update({ data: { price } })`,
 * spread объекта с ценой, переменная с типом Prisma, сырой SQL — краснеют; та же запись рядом с дверью — зелёная.
 */
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import ts from "typescript";

const HERE = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const BASELINE = ".price-change-door-baseline.json";
const WRITE_METHODS = new Set(["update", "updateMany", "upsert", "updateManyAndReturn"]);
const RAW_METHODS = new Set(["$executeRaw", "$executeRawUnsafe", "$queryRaw", "$queryRawUnsafe"]);
export const STAGE_DOOR = "stagePropertyPriceDelivery";
export const AFTER_DOOR = "runPostUpdateEffects";
/** Общая запись «полей, среди которых бывает цена» (lib/priceDoor.ts): шаг 1 двери; файл обязан звать и шаг 2. */
export const HELPER_DOOR = "updatePropertyThroughPriceDoor";
export const HELPER_AFTER = "afterPriceDoor";
const K = ts.SyntaxKind;
const isFn = (n) =>
  n.kind === K.FunctionDeclaration || n.kind === K.FunctionExpression || n.kind === K.ArrowFunction || n.kind === K.MethodDeclaration;

function strip(e) {
  while (e && (e.kind === K.AsExpression || e.kind === K.ParenthesizedExpression || e.kind === K.SatisfiesExpression || e.kind === K.NonNullExpression || e.kind === K.TypeAssertionExpression)) e = e.expression;
  return e;
}

function propOf(obj, name) {
  if (!obj || obj.kind !== K.ObjectLiteralExpression) return null;
  for (const p of obj.properties) {
    if ((p.kind === K.PropertyAssignment || p.kind === K.ShorthandPropertyAssignment) && p.name && p.name.text === name) {
      return p.kind === K.PropertyAssignment ? p.initializer : p.name;
    }
  }
  return null;
}

/** Несёт ли выражение данных поле `price`: ключ литерала, spread, тип переменной. */
function carriesPrice(expr, checker) {
  const e = strip(expr);
  if (!e) return false;
  if (e.kind === K.ObjectLiteralExpression) {
    for (const p of e.properties) {
      if ((p.kind === K.PropertyAssignment || p.kind === K.ShorthandPropertyAssignment) && p.name?.text === "price") {
        const v = p.kind === K.PropertyAssignment ? strip(p.initializer) : null;
        if (v && v.kind === K.Identifier && v.text === "undefined") continue;
        return true;
      }
      if (p.kind === K.SpreadAssignment && carriesPrice(p.expression, checker)) return true;
    }
    return false;
  }
  if (e.kind === K.ConditionalExpression) return carriesPrice(e.whenTrue, checker) || carriesPrice(e.whenFalse, checker);
  if (e.kind === K.BinaryExpression) return carriesPrice(e.left, checker) || carriesPrice(e.right, checker);
  const type = checker.getTypeAtLocation(e);
  const has = (t) => !!t.getProperty?.("price") || (t.isUnionOrIntersection?.() && t.types.some(has));
  return has(type);
}

function rawSqlText(node) {
  const t = node.kind === K.TaggedTemplateExpression ? node.template : node.arguments?.[0];
  if (!t) return "";
  if (t.kind === K.NoSubstitutionTemplateLiteral || t.kind === K.StringLiteral) return t.text;
  if (t.kind === K.TemplateExpression) return t.head.text + t.templateSpans.map((s) => s.literal.text).join(" ");
  return "";
}

function callsName(node, name) {
  let found = false;
  const walk = (n) => {
    if (found) return;
    if (n.kind === K.CallExpression) {
      const c = n.expression;
      if ((c.kind === K.Identifier && c.text === name) || (c.kind === K.PropertyAccessExpression && c.name.text === name)) { found = true; return; }
    }
    ts.forEachChild(n, walk);
  };
  walk(node);
  return found;
}

function enclosingFn(node) {
  for (let n = node.parent; n; n = n.parent) if (isFn(n)) return n;
  return null;
}

/** Все записи цены в файлах проекта: [{ file, line, guarded, afterDoor }]. */
export function scanPriceWrites(root = HERE) {
  const apiDir = join(root, "apps/api");
  const configPath = join(apiDir, "tsconfig.json");
  const cfg = ts.readConfigFile(configPath, ts.sys.readFile);
  const parsed = ts.parseJsonConfigFileContent(cfg.config, ts.sys, apiDir);
  const program = ts.createProgram({ rootNames: parsed.fileNames, options: { ...parsed.options, noEmit: true } });
  const checker = program.getTypeChecker();
  const out = [];
  for (const sf of program.getSourceFiles()) {
    const rel = relative(root, sf.fileName).replace(/\\/g, "/");
    if (!rel.startsWith("apps/api/src/") || /\.(test|spec|d)\.ts$/.test(rel) || rel.includes("/generated/")) continue;
    const fileHasAfterDoor = callsName(sf, AFTER_DOOR);
    const fileHasHelperAfter = fileHasAfterDoor || callsName(sf, HELPER_AFTER);
    const visit = (n) => {
      let write = false;
      if (n.kind === K.CallExpression && n.expression.kind === K.Identifier && n.expression.text === HELPER_DOOR) {
        const { line } = sf.getLineAndCharacterOfPosition(n.getStart(sf));
        out.push({ file: rel, line: line + 1, guarded: fileHasHelperAfter });
      }
      if (n.kind === K.CallExpression && n.expression.kind === K.PropertyAccessExpression) {
        const m = n.expression.name.text;
        const target = n.expression.expression;
        if (WRITE_METHODS.has(m) && target.kind === K.PropertyAccessExpression && target.name.text === "property") {
          const arg = strip(n.arguments[0]);
          const data = propOf(arg, m === "upsert" ? "update" : "data");
          write = !!data && carriesPrice(data, checker);
        } else if (RAW_METHODS.has(m)) {
          const sql = rawSqlText(n);
          write = /update\s+"?property"?\s/i.test(sql) && /\bprice\b/i.test(sql) && /\bset\b/i.test(sql);
        }
      } else if (n.kind === K.TaggedTemplateExpression && n.tag.kind === K.PropertyAccessExpression && RAW_METHODS.has(n.tag.name.text)) {
        const sql = rawSqlText(n);
        write = /update\s+"property"\s/i.test(sql) && /"?price"?\s*=/i.test(sql);
      }
      if (write) {
        const fn = enclosingFn(n);
        const guarded = !!fn && callsName(fn, STAGE_DOOR);
        const { line } = sf.getLineAndCharacterOfPosition(n.getStart(sf));
        out.push({ file: rel, line: line + 1, guarded: guarded && fileHasAfterDoor });
      }
      ts.forEachChild(n, visit);
    };
    visit(sf);
  }
  return out;
}

export function checkAgainstBaseline(writes, baseline) {
  const counts = new Map();
  for (const w of writes) if (!w.guarded) counts.set(w.file, (counts.get(w.file) ?? 0) + 1);
  const problems = [];
  for (const [file, count] of counts) {
    const entry = baseline[file];
    if (!entry) {
      const lines = writes.filter((w) => w.file === file && !w.guarded).map((w) => w.line).join(", ");
      problems.push(`${file}:${lines} — цена объекта пишется мимо двери: в той же функции нет ${STAGE_DOOR}(tx, …) или в файле нет ${AFTER_DOOR}(…) / ${HELPER_AFTER}(…)`);
    } else if (count > entry.count) problems.push(`${file}: записей цены мимо двери ${count}, в базе ${entry.count} — новая запись мимо двери`);
    else if (!entry.reason || entry.reason.trim().length < 10) problems.push(`${file}: в базе нет причины (≥10 знаков)`);
  }
  for (const [file, entry] of Object.entries(baseline)) {
    const now = counts.get(file) ?? 0;
    if (now < entry.count) problems.push(`${file}: мимо двери теперь ${now}, в базе ${entry.count} — поджать базу (--write-baseline)`);
  }
  return problems;
}

function main() {
  const rootIdx = process.argv.indexOf("--root");
  const root = rootIdx >= 0 ? resolve(process.argv[rootIdx + 1]) : HERE;
  const started = Date.now();
  const writes = scanPriceWrites(root);
  const basePath = join(root, BASELINE);
  const baseline = existsSync(basePath) ? JSON.parse(readFileSync(basePath, "utf8")) : {};
  if (process.argv.includes("--write-baseline")) {
    const next = {};
    for (const w of writes) if (!w.guarded) next[w.file] = { count: (next[w.file]?.count ?? 0) + 1, reason: baseline[w.file]?.reason ?? "" };
    writeFileSync(basePath, JSON.stringify(next, null, 2) + "\n");
    console.log(`база записана: ${Object.keys(next).length} файлов`);
    return;
  }
  const problems = checkAgainstBaseline(writes, baseline);
  const guarded = writes.filter((w) => w.guarded).length;
  if (problems.length) {
    console.error(`✖ цена объекта мимо общей двери (${problems.length}):`);
    for (const p of problems) console.error("  " + p);
    console.error("Смена цены обязана обновить подпись/описание, обложку и озвучку: см. шапку scripts/audit-price-change-door.mjs.");
    process.exitCode = 1;
    return;
  }
  console.log(`✔ записей цены объекта: ${writes.length}, через дверь ${guarded}, известных в базе ${writes.length - guarded} (${Date.now() - started} мс)`);
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) main();
