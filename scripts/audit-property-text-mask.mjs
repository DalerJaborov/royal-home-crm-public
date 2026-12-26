#!/usr/bin/env node
/**
 * СТОРОЖ «ТЕКСТ ОБЪЕКТА МИМО МАСКИ НОМЕРОВ» (30.11.2026, шаг `npm run precheck` и CI).
 *
 * Владелец 29.11.2026: «объекты видит любой, звонить может только тот, кто ведёт объект;
 * номера нету, это будет дырой». Аудит нашёл, что название, адрес, ориентир и описание
 * объекта (агенты вписывают туда номер собственника) шли в одиннадцать инструментов Шабнам
 * обычным `safeField(p.title)` — без маски, а маска группы оставляла 7 цифр из 9.
 *
 * Первая версия (регулярки) краснела на 2 из 10 нарочных поломок второго ревью и смотрела 4 папки.
 * Теперь правило 1 — разбор исходника через TypeScript compiler API по ВСЕМУ apps/api/src
 * (кроме *.test.ts, *.spec.ts и *.d.ts), потоковый, внутри функции:
 *   «Грязное» значение — чтение поля title|description|landmark|address|notes|ownerNote|sellerName|ownerName:
 *     `.x`, `?.x`, `["x"]`, деструктуризация `const {x} = …` / `{x: d}` (в том числе у параметра колбэка);
 *     переменная, которой присвоено грязное (псевдоним; набор доводится до неподвижной точки в функции и
 *     наследуется вложенными); spread `{...p}` объекта, названного как карточка (p, prop, property, listing,
 *     *Property, *Listing) или такого, у которого в файле читаются эти поля.
 *   «Чистится», если проходит аргументом через функцию из SANITIZERS — в том числе внутри шаблона,
 *     конкатенации, массива, объекта, `.join`, `String()`, `JSON.stringify()`, которые целиком уходят в неё.
 *   Нарушение — грязное значение доходит до выхода: свойство объекта, элемент массива, шаблонная строка,
 *     конкатенация `+`, `.join`, return/стрелка-выражение, аргумент любой «чужой» функции (safeField, plainField,
 *     send*, deliver, notify*, res.json/res.send, embed*, generate*, fetch…).
 *   Не считается: сравнения и условия (`if (p.title)`, `!`, `&&` слева, условие `?:`), `.length`, `typeof`,
 *     `.includes/.startsWith/…`, логи (console, logger), вызовы Prisma и всё под ключами `where/select/orderBy/
 *     include/data/create/update/…` (там поле — условие запроса или запись в базу, не вывод), запись в поле.
 *   Счёт — число нарушений на файл, раздельно: `count` (поле title) и `danger` (описание, заметки, адрес,
 *     ориентир, имена собственника и продавца, spread всего объекта). Каждое известное место — в
 *     `.property-text-mask-baseline.json` с причиной ≥10 знаков; число только убывает (меньше записанного — тоже
 *     красное). `--write-baseline` пересобирает базу, причины старых записей сохраняются.
 *
 * (13 поломок, прежний сторож пропускал 8): деструктуризация параметра ЛЮБОЙ функции, ключ-константа
 *   `p[F]`, весь объект через `JSON.stringify`/`Object.values|entries|assign`/spread (для общих имён `row`, `item`…
 *   — только в файле про объекты), поля контакта и расшифровки (`sellerPhone`, `ownerPhone`, `ownerContact`,
 *   `transcript`, `voiceText`). Новые известные места — в базе с причиной.
 *
 * (23 поломки, прежний сторож пропускал 15): ключи `data/select/update…` нейтральны только внутри
 *   вызова Prisma; поле объекта-псевдонима (`o.t`), деструктуризация массива и остаток `...rest`; контейнеры
 *   (`Map.set/get`, `Set.add`, `push` делают контейнер грязным); `new Response/URLSearchParams` — вывод;
 *   `Reflect.get`, склейка ключа; `db/tx` нейтральны только с методом Prisma; `logAudit` — вывод; поля
 *   `reelsCaption`, `videoHandoffLastFactsText`, `documents`, телефон продавца/собственника (`sellerClient.phone`).
 *
 * Остальное (проверено внесением поломки, scripts/audit-property-text-mask.test.mjs):
 *   3. Групповая маска ответа (`sanitizeAssistantReply`) закрывает номер целиком:
 *      `hidePhonesCompletely(protectedText)` в telegram/assistantReply.ts.
 *   4. В общей группе снято право `properties.viewOwners` (GROUP_HIDDEN_PERMISSIONS в
 *      telegram/assistantBot.ts) — инструмент не отдаёт модели контакт собственника вовсе.
 *   5. Ответ ЛЮБОГО инструмента в группе проходит `hidePhonesDeep(result)` (ai/assistant.ts) — модель
 *      не видит даже полумаску «9312••567».
 *   6. Пост Шабнам в группу (lib/shabnamRoles/groupDoor.ts) с номером не уходит:
 *      `if (textHasPhone(…)) return "blocked"`.
 *
 *   node scripts/audit-property-text-mask.mjs [--root <dir>] [--write-baseline]
 */
import { existsSync, readFileSync, readdirSync, statSync, writeFileSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import ts from "typescript";

const HERE = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const SRC = "apps/api/src";
const BASELINE = ".property-text-mask-baseline.json";

/** Поля карточки объекта, где агенты и собственники пишут номера. `title` считается отдельно (`count`), остальное — `danger`. */
export const FIELDS = new Set([
  "title", "description", "landmark", "address", "notes", "ownerNote", "sellerName", "ownerName",
  // контакт собственника и расшифровка звонка — тоже текст с номером.
  "sellerPhone", "ownerPhone", "ownerContact", "transcript", "voiceText",
  // подпись ролика, факты для монтажёра, документы объекта.
  "reelsCaption", "videoHandoffLastFactsText", "documents",
]);
/** телефон связанного продавца/собственника (`p.sellerClient.phone`). */
const CONTACT_PHONE = new Set(["phone", "phoneNumber", "phones"]);
const CONTACT_OWNER = /seller|owner/i;
/** Функции, пропускающие текст через маску номеров: аргумент, прошедший через них, «чистый». */
export const SANITIZERS = new Set([
  "maskPhonesInText", "maskPhonesForViewer", "maskPhonesForUnprivileged", "hidePhonesCompletely", "propertyTextFor",
  "maskPropertyTextForViewer", "hidePropertyFreeText", "propertyField", "plainPropertyField", "previewPropertyField",
  "stripPhones", "stripPhonesForPublic", "replacePhonesInText", "maskPhonesInHtmlForViewer", "hidePhonesDeep",
  // подпись объекта наружу (lib/reelsCaptionTemplate.ts) — маска всего текста, кроме своей концовки с
  // номером агента и номера агентства; вторая сетка — известный номер собственника (lib/phoneTextMask.ts).
  "publicCaption", "maskCaptionBody", "cleanedCaption", "replaceKnownPhones",
  // Значения подписи: адрес и документы — через stripPhonesForPublic (с известным номером), контакт собственника
  // только вырезается; переписанная подпись проходит maskCaptionBody. Тест: tests/phone-mask-labels-known-owner.unit.test.ts.
  "reelsCaptionValuesFromProperty", "rewriteCaptionFacts",
  // Карточка объекта Шабнам (telegram/assistantPropertyCardText.ts): номер вырезается целиком той же маской
  // (replacePhonesInText), ники и ссылки — тоже. Тест: tests/shabnam-property-cards-29-11.test.ts.
  "cardField", "stripPhoneRuns",
  // Вложенный объект строки ответа (сделка, уведомление…): название по праву properties.viewOwners
  // (lib/ownerContact.ts, 23.12.2026). Тест: apps/api/tests/property-title-mask-more-routes.test.ts.
  "maskNestedPropertyTitle",
]);
/** Вызовы, которые не выводят текст наружу (проверки, логи). */
// logAudit/logSystemAudit — запись журнала, который видят в CRM, это вывод, а не лог.
// addKnownOwnerPhone/setKnownOwnerPhones — контакт собственника кладётся в список ДЛЯ МАСКИ (lib/phoneTextMask.ts),
// наружу не выводится. lockClientPhones, withClientPhones — номер идёт в ключ замка базы (lib/clientPhones.ts, 26.12.2026).
const NEUTRAL_FUNCS = new Set(["Boolean", "Number", "parseInt", "parseFloat", "isNaN", "isFinite", "logSystemError", "textHasPhone", "expect", "assert", "addKnownOwnerPhone", "setKnownOwnerPhones", "lockClientPhones", "withClientPhones"]);
/** Проверки над значением: результат — не текст. */
const NEUTRAL_METHODS = new Set(["includes", "startsWith", "endsWith", "indexOf", "lastIndexOf", "has", "delete", "localeCompare", "test", "some", "every", "findIndex"]);
const NEUTRAL_ROOTS = new Set(["console", "logger", "log", "Math"]);
/** Корни базы: нейтральны только вызовы Prisma (`db.sendMessage(…)`, `tx.telegram.send(…)` — вывод). */
const DB_ROOTS = new Set(["prisma", "tx", "db"]);
const PRISMA_METHODS = new Set([
  "findMany", "findFirst", "findUnique", "findFirstOrThrow", "findUniqueOrThrow", "create", "createMany", "createManyAndReturn",
  "update", "updateMany", "upsert", "delete", "deleteMany", "count", "aggregate", "groupBy",
  "$queryRaw", "$executeRaw", "$queryRawUnsafe", "$executeRawUnsafe", "$transaction",
]);
/** Метод, кладущий значение в контейнер: грязным становится контейнер (`m.set(1, p.description)`, `s.add(…)`). */
const STORE_METHODS = new Set(["set", "add", "push", "unshift", "append", "splice"]);
/** Конструкторы, не выводящие текст (остальные — `new Response(…)`, `new URLSearchParams(…)` — вывод). */
const NEUTRAL_NEW = new Set(["Date", "RegExp", "Error", "TypeError", "RangeError", "Intl.NumberFormat", "Intl.DateTimeFormat", "AbortController", "Promise"]);
/** Конструкторы-контейнеры: значение течёт дальше. */
const PASS_NEW = new Set(["Map", "Set", "Array", "WeakMap"]);
/** Методы строки/массива, возвращающие производный текст: значение течёт дальше. */
/** методы контейнера, отдающие лежащее в нём (`m.get(1)`, `s.values()`), — значение течёт дальше. */
const PASS_METHODS_ON_ALIAS = new Set(["get", "values", "entries", "keys", "find", "findLast", "pop", "shift", "then"]);
const PASSTHROUGH_METHODS = new Set(["trim", "trimStart", "trimEnd", "slice", "substring", "substr", "toLowerCase", "toUpperCase", "toLocaleLowerCase", "toLocaleUpperCase", "replace", "replaceAll", "normalize", "padStart", "padEnd", "concat", "toString", "at", "charAt", "split", "join", "filter", "flat", "map", "reverse", "sort"]);
/** Значение под этими ключами — условие/запись Prisma-запроса, не вывод. */
const PRISMA_KEYS = new Set(["where", "select", "orderBy", "include", "having", "cursor", "distinct", "data", "create", "update", "createMany", "updateMany", "omit"]);
const OBJECT_LIKE = /^(?:p|prop|props|property|listing)$|(?:Property|Listing)$/;
/** Общие имена записи («row», «item»): целиком наружу — нарушение в файле про объекты. */
const GENERIC_ROW = /^(?:row|rows|r|item|items|rec|record|entity|obj|card|data)$/;
/** Вызовы, отдающие ВЕСЬ объект (`JSON.stringify(row)`, `Object.values(p).join()`, `Object.entries(row)`). */
const WHOLE_OBJECT_CALLS = new Set(["JSON.stringify", "Object.values", "Object.entries", "Object.assign", "structuredClone"]);

const K = ts.SyntaxKind;
const isFn = (n) =>
  n.kind === K.FunctionDeclaration || n.kind === K.FunctionExpression || n.kind === K.ArrowFunction || n.kind === K.MethodDeclaration ||
  n.kind === K.Constructor || n.kind === K.GetAccessor || n.kind === K.SetAccessor;

function stringKey(argExpr) {
  if (!argExpr) return null;
  if (argExpr.kind === K.StringLiteral || argExpr.kind === K.NoSubstitutionTemplateLiteral) return argExpr.text;
  if (argExpr.kind === K.ParenthesizedExpression) return stringKey(argExpr.expression);
  // склейка ключа `p['descr' + 'iption']`.
  if (argExpr.kind === K.BinaryExpression && argExpr.operatorToken.kind === K.PlusToken) {
    const a = stringKey(argExpr.left);
    const b = stringKey(argExpr.right);
    return a !== null && b !== null ? a + b : null;
  }
  if (argExpr.kind === K.Identifier && fileConsts.has(argExpr.text)) return fileConsts.get(argExpr.text);
  return null;
}

/** Имя поля, которое читает узел (`p.title`, `p?.title`, `p["title"]`), либо null. */
/** Константы файла со строкой-значением: `const F = "description"; p[F]`. */
let fileConsts = new Map();
function readField(n) {
  if (n.kind === K.PropertyAccessExpression && FIELDS.has(n.name.text)) return n.name.text;
  if (n.kind === K.PropertyAccessExpression && CONTACT_PHONE.has(n.name.text) && CONTACT_OWNER.test(lastName(n.expression))) return `${lastName(n.expression)}.${n.name.text}`;
  if (n.kind === K.ElementAccessExpression) {
    const key = stringKey(n.argumentExpression);
    if (key && FIELDS.has(key)) return key;
  }
  // `Reflect.get(p, "description")`.
  if (n.kind === K.CallExpression && n.expression.kind === K.PropertyAccessExpression && n.expression.expression.kind === K.Identifier
    && n.expression.expression.text === "Reflect" && n.expression.name.text === "get" && n.arguments.length >= 2) {
    const key = stringKey(n.arguments[1]);
    if (key && FIELDS.has(key)) return key;
  }
  return null;
}

function lastName(expr) {
  while (expr && (expr.kind === K.ParenthesizedExpression || expr.kind === K.NonNullExpression || expr.kind === K.AsExpression)) expr = expr.expression;
  if (!expr) return "";
  if (expr.kind === K.Identifier) return expr.text;
  if (expr.kind === K.PropertyAccessExpression) return expr.name.text;
  return "";
}

function callee(expr) {
  while (expr.kind === K.ParenthesizedExpression || expr.kind === K.NonNullExpression) expr = expr.expression;
  const name = expr.kind === K.Identifier ? expr.text : expr.kind === K.PropertyAccessExpression ? expr.name.text : "";
  let root = expr;
  while (root.kind === K.PropertyAccessExpression || root.kind === K.ElementAccessExpression || root.kind === K.CallExpression || root.kind === K.NonNullExpression || root.kind === K.ParenthesizedExpression) root = root.expression;
  return { name, root: root.kind === K.Identifier ? root.text : root.kind === K.ThisKeyword ? "this" : "", method: expr.kind === K.PropertyAccessExpression };
}

/** Что делает вызов с аргументом: чистит, пропускает дальше, не выводит или выводит. */
function callVerdict(call) {
  const { name, root, method } = callee(call.expression);
  if (SANITIZERS.has(name)) return "clean";
  if (!method && name === "String") return "pass";
  if (root === "JSON" && name === "stringify") return "pass";
  if (method && root === "Promise" && (name === "resolve" || name === "all")) return "pass";
  if (DB_ROOTS.has(root) && method && PRISMA_METHODS.has(name)) return "none";
  if (NEUTRAL_ROOTS.has(root) || (!method && NEUTRAL_FUNCS.has(name)) || (method && NEUTRAL_METHODS.has(name))) return "none";
  // Положили в контейнер (`m.set(k, d)`, `out.push(d)`): грязным становится сам контейнер.
  if (method && STORE_METHODS.has(name)) {
    let recv = call.expression.expression;
    while (recv.kind === K.ParenthesizedExpression || recv.kind === K.NonNullExpression) recv = recv.expression;
    if (recv.kind === K.Identifier) return { alias: [recv.text] };
  }
  return "sink";
}

/** Объект-литерал — аргумент вызова Prisma (`prisma.x.findMany({ where: … })`), а не ответ (`res.json({ data: … })`). */
function insidePrismaCall(obj) {
  let n = obj;
  for (let k = 0; k < 16 && n; k++) {
    const p = n.parent;
    if (!p) return false;
    if (p.kind === K.CallExpression) {
      if (p.expression === n) return false;
      const { name, method } = callee(p.expression);
      return method && PRISMA_METHODS.has(name);
    }
    if (p.kind === K.ObjectLiteralExpression || p.kind === K.ArrayLiteralExpression || p.kind === K.PropertyAssignment || p.kind === K.ParenthesizedExpression
      || p.kind === K.AsExpression || p.kind === K.SatisfiesExpression || p.kind === K.SpreadAssignment || p.kind === K.ShorthandPropertyAssignment
      || p.kind === K.ConditionalExpression || p.kind === K.BinaryExpression || p.kind === K.SpreadElement) { n = p; continue; }
    // Объект собран в переменную и передан в запрос позже (`const data = {…}; prisma.x.update({ data })`) — запись в базу.
    if (p.kind === K.VariableDeclaration) return /^(?:data|where|select|include|update|create|orderBy|patch|input|args|query)$/i.test(p.name.text ?? "");
    return false;
  }
  return false;
}

/** Все имена из шаблона деструктуризации `[a, { b }]`. */
function bindingNames(name, out = []) {
  if (name.kind === K.Identifier) out.push(name.text);
  else if (name.kind === K.ObjectBindingPattern || name.kind === K.ArrayBindingPattern) {
    for (const el of name.elements) if (el.kind === K.BindingElement) bindingNames(el.name, out);
  }
  return out;
}

/**
 * Идёт от грязного узла вверх по дереву и решает его судьбу: "sink" (нарушение), "none" (чисто) либо
 * { alias } — значение осело в переменную, дальше смотрим её использования.
 */
function classify(start) {
  let n = start.kind === K.SpreadAssignment ? start.parent : start;
  for (;;) {
    const p = n.parent;
    if (!p) return "none";
    switch (p.kind) {
      case K.ParenthesizedExpression: case K.NonNullExpression: case K.AsExpression: case K.TypeAssertionExpression:
      case K.SatisfiesExpression: case K.AwaitExpression: case K.SpreadElement: case K.ArrayLiteralExpression:
        n = p; continue;
      case K.TemplateSpan: n = p.parent; continue;
      case K.SpreadAssignment: case K.ShorthandPropertyAssignment: n = p.parent; continue;
      case K.PropertyAssignment: {
        if (p.initializer !== n) return "none";
        const key = p.name.kind === K.Identifier || p.name.kind === K.StringLiteral ? p.name.text : "";
        // ключ `data/select/update…` нейтрален только внутри запроса Prisma, а не в `res.json({ data })`.
        if (PRISMA_KEYS.has(key) && insidePrismaCall(p.parent)) return "none";
        n = p.parent; continue;
      }
      case K.ConditionalExpression: if (p.condition === n) return "none"; n = p; continue;
      case K.BinaryExpression: {
        const op = p.operatorToken.kind;
        if (op === K.PlusToken) { n = p; continue; }
        if (op === K.BarBarToken || op === K.QuestionQuestionToken) { n = p; continue; }
        if (op === K.AmpersandAmpersandToken) { if (p.left === n) return "none"; n = p; continue; }
        if (op === K.PlusEqualsToken) return p.right === n ? "sink" : "none";
        if (op === K.EqualsToken) {
          if (p.right !== n) return "none";
          if (p.left.kind === K.Identifier) return { alias: [p.left.text] };
          return "sink";
        }
        return "none";
      }
      case K.PropertyAccessExpression: case K.ElementAccessExpression: {
        if (p.expression !== n) return "none";
        const gp = p.parent;
        if (p.kind === K.PropertyAccessExpression && gp.kind === K.CallExpression && gp.expression === p) {
          if (PASSTHROUGH_METHODS.has(p.name.text) || PASS_METHODS_ON_ALIAS.has(p.name.text)) { n = gp; continue; }
          return "none";
        }
        // поле грязного объекта или контейнера (`const o = { t: p.description }; return o.t`) — тоже грязное.
        if (start.kind === K.Identifier && n === start && !(p.kind === K.PropertyAccessExpression && /^(?:length|size|id|count)$/.test(p.name.text))) { n = p; continue; }
        return "none";
      }
      case K.CallExpression: {
        if (p.expression === n) return "none";
        const v = callVerdict(p);
        if (v === "pass") { n = p; continue; }
        return v === "clean" ? "none" : v;
      }
      case K.NewExpression: {
        // `new Response(d)`, `new URLSearchParams({ text: d })` — вывод; `new Map/Set([d])` — контейнер.
        if (p.expression === n) return "none";
        const ctor = p.expression.kind === K.Identifier ? p.expression.text : p.expression.kind === K.PropertyAccessExpression ? `${lastName(p.expression.expression)}.${p.expression.name.text}` : "";
        if (PASS_NEW.has(ctor)) { n = p; continue; }
        return NEUTRAL_NEW.has(ctor) ? "none" : "sink";
      }
      case K.VariableDeclaration: {
        if (p.initializer !== n) return "none";
        // `const [d] = [p.description]`, `const { t } = o` — все имена шаблона грязные.
        const names = bindingNames(p.name);
        return names.length ? { alias: names } : "none";
      }
      case K.ReturnStatement: case K.YieldExpression: return "sink";
      case K.ArrowFunction: return p.body === n ? "sink" : "none";
      default: return "none";
    }
  }
}

function collectBinding(pattern, out) {
  if (pattern.kind !== K.ObjectBindingPattern) return;
  for (const el of pattern.elements) {
    if (el.name.kind !== K.Identifier) { collectBinding(el.name, out); continue; }
    const key = el.propertyName ? (el.propertyName.text ?? "") : el.name.text;
    if (FIELDS.has(key)) out.set(el.name.text, key);
  }
}

/** Нарушения одного файла: [{ line, field, danger }]. Экспортируется для тестов. */
export function analyzeSource(text, fileName = "x.ts") {
  const sf = ts.createSourceFile(fileName, text, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);
  fileConsts = new Map();
  const gatherConsts = (n) => {
    if (n.kind === K.VariableDeclaration && n.name.kind === K.Identifier && n.initializer) {
      const v = stringKey(n.initializer);
      if (v !== null) fileConsts.set(n.name.text, v);
    }
    ts.forEachChild(n, gatherConsts);
  };
  gatherConsts(sf);
  const receivers = new Set();
  const gather = (n) => {
    const f = readField(n);
    if (f) receivers.add(lastName(n.expression));
    ts.forEachChild(n, gather);
  };
  gather(sf);
  // Файл про объекты: читает поле объекта или вообще говорит о «property» (`(row: any) => JSON.stringify(row)` в propertyText.ts).
  const propertyFile = receivers.size > 0 || /property|Property/.test(text) || /propert/i.test(fileName);
  const wholeObject = (expr) => {
    const name = lastName(expr);
    return !!name && (OBJECT_LIKE.test(name) || receivers.has(name) || (propertyFile && GENERIC_ROW.test(name)));
  };
  const violations = [];

  const scopeOf = (scope, inherited) => {
    const dirty = new Map(inherited);
    // Деструктуризация параметра ЛЮБОЙ функции (`({ description: body }) => ({ text: body })`).
    if (scope !== sf && scope.parameters) {
      for (const prm of scope.parameters) collectBinding(prm.name, dirty);
    }
    const uses = [];
    const ids = [];
    const nested = [];
    const visit = (n) => {
      if (isFn(n)) { nested.push(n); return; }
      const field = readField(n);
      if (field) uses.push({ node: n, field });
      else if (n.kind === K.SpreadAssignment) {
        if (wholeObject(n.expression)) uses.push({ node: n, field: "…" });
      } else if (n.kind === K.CallExpression && n.arguments.length && n.expression.kind === K.PropertyAccessExpression && n.expression.expression.kind === K.Identifier
        && WHOLE_OBJECT_CALLS.has(`${n.expression.expression.text}.${n.expression.name.text}`) && n.arguments.some((a) => wholeObject(a))) {
        // Весь объект строкой или списком значений: сам вызов — грязное значение (дальше .join, return…).
        uses.push({ node: n, field: "…" });
      } else if (n.kind === K.VariableDeclaration && n.name.kind !== K.Identifier) {
        collectBinding(n.name, dirty);
        // `const { description, ...rest } = p` — остаток объекта несёт заметки, адрес, ориентир.
        if (n.name.kind === K.ObjectBindingPattern && n.initializer && wholeObject(n.initializer)) {
          for (const el of n.name.elements) if (el.dotDotDotToken && el.name.kind === K.Identifier) dirty.set(el.name.text, "…");
        }
      }
      else if (n.kind === K.Identifier) ids.push(n);
      ts.forEachChild(n, visit);
    };
    if (scope === sf) ts.forEachChild(sf, visit);
    else if (scope.body) visit(scope.body);

    const cache = new Map();
    const verdict = (node) => {
      if (!cache.has(node)) cache.set(node, classify(node));
      return cache.get(node);
    };
    let changed = true;
    for (let guard = 0; changed && guard < 8; guard++) {
      changed = false;
      const learn = (node, field) => {
        const v = verdict(node);
        if (v && v.alias) for (const a of v.alias) if (!dirty.has(a)) { dirty.set(a, field); changed = true; }
      };
      for (const u of uses) learn(u.node, u.field);
      for (const id of ids) if (dirty.has(id.text)) learn(id, dirty.get(id.text));
    }
    const at = (node, field) => {
      const { line } = sf.getLineAndCharacterOfPosition(node.getStart(sf));
      violations.push({ line: line + 1, field, danger: field !== "title" });
    };
    for (const u of uses) if (verdict(u.node) === "sink") at(u.node, u.field);
    for (const id of ids) if (dirty.has(id.text) && verdict(id) === "sink") at(id, dirty.get(id.text));
    for (const fn of nested) scopeOf(fn, dirty);
  };
  scopeOf(sf, new Map());
  return violations;
}

/** Комментарии не считаются: рассказ о `maskPhonesInText(...)` в докстринге — не вывод. */
export function stripComments(text) {
  return text.replace(/\/\*[\s\S]*?\*\//g, (m) => m.replace(/[^\n]/g, " ")).replace(/(^|[^:])\/\/[^\n]*/g, (m, lead) => lead);
}

const FIELD_HINT = /\b(?:title|description|landmark|address|notes|ownerNote|sellerName|ownerName|sellerPhone|ownerPhone|ownerContact|transcript|voiceText|reelsCaption|videoHandoffLastFactsText|documents|phone|phoneNumber|phones|Reflect|stringify|values|entries|assign)\b|\.\.\.|['"`]\s*\+/;

function walk(dir, out = []) {
  if (!existsSync(dir)) return out;
  for (const name of readdirSync(dir)) {
    const full = join(dir, name);
    if (statSync(full).isDirectory()) { if (name !== "node_modules") walk(full, out); }
    else if (/\.ts$/.test(name) && !/\.(?:test|spec|d)\.ts$/.test(name)) out.push(full);
  }
  return out;
}

/**
 * ПРАВИЛО 2 (23.12.2026): ответ REST отдаёт строку Prisma целиком, а в ней вложенный объект с названием
 * (`include: { property: { select: { title: true } } }` → `res.json(rows)`). Разбор потока выше такой путь
 * не видит: поле не читается по имени. Поэтому файл в routes/, где вложенный `property`/`properties` выбирает
 * title/address/description/landmark, обязан звать хоть одну маску из SANITIZERS. Исключение — в
 * NESTED_SELECT_ALLOW с причиной (пусто: все такие места проходят маску).
 */
export const NESTED_SELECT_ALLOW = {};
const NESTED_SELECT = /\b(?:property|properties)\s*:\s*\{\s*select\s*:\s*\{/g;
const NESTED_TEXT_FIELD = /\b(?:title|address|description|landmark)\s*:\s*true\b/;

export function nestedSelectProblems(root = HERE) {
  const problems = [];
  const door = new RegExp(`\\b(?:${[...SANITIZERS].join("|")})\\s*\\(`);
  for (const full of walk(join(root, SRC, "routes"))) {
    const rel = relative(root, full).replace(/\\/g, "/");
    if (NESTED_SELECT_ALLOW[rel]) continue;
    const text = stripComments(readFileSync(full, "utf8"));
    const lines = [];
    for (const m of text.matchAll(NESTED_SELECT)) {
      let i = m.index + m[0].length;
      let depth = 1;
      while (i < text.length && depth > 0) { if (text[i] === "{") depth++; else if (text[i] === "}") depth--; i++; }
      const own = text.slice(m.index + m[0].length, i - 1).replace(/\{[^{}]*\}/g, "");
      if (NESTED_TEXT_FIELD.test(own)) lines.push(text.slice(0, m.index).split("\n").length);
    }
    if (lines.length && !door.test(text)) {
      problems.push(`${rel}: вложенный объект выбирает название/адрес (строки ${lines.join(", ")}), а маски в файле нет — ответ отдаст номер собственника. Название — maskPropertyTextForViewer или maskNestedPropertyTitle (lib/ownerContact.ts) по праву properties.viewOwners.`);
    }
  }
  return problems;
}

/** Считает нарушения по всему дереву: Map<относительный путь, { count, danger, fields, lines }>. */
export function scan(root = HERE) {
  const result = new Map();
  for (const full of walk(join(root, SRC))) {
    const text = readFileSync(full, "utf8");
    if (!FIELD_HINT.test(text)) continue;
    const violations = analyzeSource(text, full);
    if (!violations.length) continue;
    const rel = relative(root, full).replace(/\\/g, "/");
    result.set(rel, {
      count: violations.filter((v) => !v.danger).length,
      danger: violations.filter((v) => v.danger).length,
      reads: violations.filter((v) => v.danger && v.field !== "…").length,
      fields: [...new Set(violations.map((v) => v.field))].sort(),
      lines: violations.map((v) => `${v.line}:${v.field}`),
    });
  }
  return result;
}

function read(root, rel) {
  const full = join(root, rel);
  return existsSync(full) ? stripComments(readFileSync(full, "utf8")) : null;
}

function loadBaseline(root) {
  const baselinePath = join(root, BASELINE);
  return existsSync(baselinePath) ? JSON.parse(readFileSync(baselinePath, "utf8")) : { files: {} };
}

export function check(root = HERE) {
  const problems = [];
  const baseline = loadBaseline(root);
  for (const [file, entry] of Object.entries(baseline.files ?? {})) {
    if (!entry || typeof entry.reason !== "string" || entry.reason.trim().length < 10) problems.push(`${BASELINE}: у «${file}» нет причины`);
  }
  const found = scan(root);
  for (const [rel, got] of found) {
    const entry = baseline.files?.[rel] ?? {};
    for (const [kind, count, allowed] of [["count", got.count, entry.count ?? 0], ["danger", got.danger, entry.danger ?? 0]]) {
      if (count > allowed) {
        problems.push(`${rel}: ${count} вывод(а) поля объекта (${kind === "count" ? "title" : "description/notes/address/landmark/ownerNote/sellerName/ownerName/spread"}) мимо маски номеров (разрешено ${allowed}; строки:поле — ${got.lines.join(", ")}). Текст объекта — propertyField/plainPropertyField/previewPropertyField (ai/assistant/tools/propertyText.ts) или propertyTextFor/hidePhonesCompletely (lib/phoneTextMask.ts); не объект — «${kind}» в ${BASELINE} с причиной.`);
      }
    }
  }
  for (const [rel, entry] of Object.entries(baseline.files ?? {})) {
    const got = found.get(rel) ?? { count: 0, danger: 0 };
    for (const [kind, count, allowed] of [["count", got.count, entry.count ?? 0], ["danger", got.danger, entry.danger ?? 0]]) {
      if (count < allowed) problems.push(`${rel}: совпадений «${kind}» стало ${count}, в ${BASELINE} записано ${allowed} — уменьшите число (список только убывает).`);
    }
  }
  problems.push(...nestedSelectProblems(root));
  const reply = read(root, "apps/api/src/telegram/assistantReply.ts");
  if (reply !== null && !/hidePhonesCompletely\(protectedText\)/.test(reply)) {
    problems.push("apps/api/src/telegram/assistantReply.ts: групповая маска ответа должна закрывать номер целиком (hidePhonesCompletely(protectedText)).");
  }
  const bot = read(root, "apps/api/src/telegram/assistantBot.ts");
  if (bot !== null) {
    const block = /GROUP_HIDDEN_PERMISSIONS[^=]*=\s*\[([\s\S]*?)\];/.exec(bot)?.[1] ?? "";
    if (!/["']properties\.viewOwners["']/.test(block)) problems.push("apps/api/src/telegram/assistantBot.ts: в GROUP_HIDDEN_PERMISSIONS нет \"properties.viewOwners\" — в группе контакт собственника уходит модели.");
  }
  const assistant = read(root, "apps/api/src/ai/assistant.ts");
  if (assistant !== null && !/surface\s*===\s*["']telegram-group["']\s*\?\s*hidePhonesDeep\(result\)/.test(assistant)) {
    problems.push("apps/api/src/ai/assistant.ts: ответ инструмента в группе должен проходить hidePhonesDeep(result) (runAuditedTool) — иначе модель видит полумаску номера.");
  }
  const door = read(root, "apps/api/src/lib/shabnamRoles/groupDoor.ts");
  if (door !== null) {
    const body = /export async function postToTeamGroup\([\s\S]*?\{([\s\S]*?)\n\}/.exec(door)?.[1] ?? "";
    if (!/if\s*\(\s*textHasPhone\([^\n]*\)\s*\)\s*return\s*["']blocked["']/.test(body)) {
      problems.push("apps/api/src/lib/shabnamRoles/groupDoor.ts: postToTeamGroup должен отказывать посту с номером (if (textHasPhone(…)) return \"blocked\").");
    }
  }
  return problems;
}

function categoryOf(rel) {
  const p = rel.replace(`${SRC}/`, "");
  if (p.startsWith("routes/")) return "ответ REST";
  if (p.startsWith("ai/")) return "текст модели";
  if (p.startsWith("messengers/")) return "ответ бота в мессенджере";
  if (p.startsWith("telegram/")) return "сообщение Telegram";
  if (/^(?:push|lib\/notifications)/.test(p)) return "уведомление";
  if (p.startsWith("lib/telephony/")) return "телефония";
  if (p.startsWith("lib/")) return "служебная библиотека";
  if (p.startsWith("services/")) return "сервис";
  if (p.startsWith("jobs/")) return "фоновая задача";
  return "прочее";
}

function writeBaseline(root) {
  const old = loadBaseline(root);
  const found = scan(root);
  const files = {};
  for (const rel of [...found.keys()].sort()) {
    const got = found.get(rel);
    const reason = old.files?.[rel]?.reason ?? `учтено при вводе сторожа: ${categoryOf(rel)}`;
    files[rel] = { ...(got.count ? { count: got.count } : {}), ...(got.danger ? { danger: got.danger } : {}), reason };
  }
  const about = "Сторож scripts/audit-property-text-mask.mjs: число мест на файл, где title («count») или description/notes/address/landmark/ownerNote/sellerName/ownerName/spread объекта («danger») доходят до вывода БЕЗ маски номеров. Причина обязательна, числа только убывают. Пересобрать: node scripts/audit-property-text-mask.mjs --write-baseline";
  writeFileSync(join(root, BASELINE), JSON.stringify({ _about: about, files }, null, 2) + "\n");
  const danger = [...found].filter(([, g]) => g.reads).sort((a, b) => b[1].reads - a[1].reads);
  console.log(`baseline: ${found.size} файлов, ${[...found.values()].reduce((s, g) => s + g.count + g.danger, 0)} нарушений; с чтением description/notes/address/… — ${danger.length} файлов (spread-only не в списке)`);
  for (const [rel, g] of danger.slice(0, 40)) console.log(`  ${g.reads}\t${rel.replace(`${SRC}/`, "")}\t${g.fields.filter((f) => f !== "title").join(",")}`);
}

const isMain = process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  const args = process.argv.slice(2);
  const rootIdx = args.indexOf("--root");
  const root = rootIdx >= 0 ? resolve(args[rootIdx + 1]) : HERE;
  if (args.includes("--write-baseline")) {
    writeBaseline(root);
    process.exit(0);
  }
  const t0 = Date.now();
  const problems = check(root);
  if (problems.length) {
    console.error(`audit:property-text-mask — КРАСНО (${problems.length}):`);
    for (const p of problems) console.error("  " + p);
    process.exit(1);
  }
  console.log(`audit:property-text-mask — чисто: текст объекта в apps/api/src идёт через маску, группа без номеров (${Date.now() - t0} мс).`);
}
