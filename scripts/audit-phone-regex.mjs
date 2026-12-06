#!/usr/bin/env node
/**
 * СТОРОЖ: РЕГУЛЯРКА «НА НОМЕР ТЕЛЕФОНА В ТЕКСТЕ» ЖИВЁТ ТОЛЬКО В lib/phoneTextMask.ts (30.11.2026).
 *
 * Владелец 30.11.2026: «любой номер любой страны, чтобы нас больше это не ломало». Прежние утечки
 * шли от самодельных масок, разбросанных по коду: каждая знала свою половину записей номера
 * (одна — ведущий «+», другая — 992 и девять, третья — цепочку из 9+ цифр), и обход одной
 * не замечала ни одна другая. Детектор теперь один (apps/api/src/lib/phoneTextMask.ts:
 * maskPhonesInText / textHasPhone / findPhoneSpans), и этот сторож не даёт завести второй.
 *
 * КАК ЛОВИТ — ПО ПОВЕДЕНИЮ, А НЕ ПО ТЕКСТУ. Каждый литерал регулярки и `new RegExp("…")` в
 * apps/api/src (через компилятор TypeScript) прогоняется по образцам номеров в тексте
 * («Звоните 93 123 45 67», «+992 93 123-45-67», «тел.931234567» …). Регулярка, которая ищет
 * ПО ТЕКСТУ (флаг `g` или без якорей `^…$`) и находит хоть один образец, — это маска/детектор номера.
 * Проверки поля целиком (`/^\d{9,15}$/` — «в поле номер?») не трогаем: это не поиск в тексте.
 * Общие шаблоны (`\d+`, `[^\p{L}]+`), которые находят и «12», и «abc», — тоже (NEGATIVES).
 *
 * БАЗА `.phone-regex-baseline.json`: «файл::исходник регулярки» → причина (форматирование для
 * того, кому номер виден; разбор входящего номера для сохранения и т.п.). Без причины запись не
 * принимается. Новая находка — красное: перенести разбор на phoneTextMask.ts или вписать причину.
 *
 *   node scripts/audit-phone-regex.mjs           # проверить
 *   node scripts/audit-phone-regex.mjs --list    # показать все находки
 */
import { readFileSync, readdirSync, statSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const ts = require("typescript");

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const SRC = join(ROOT, "apps/api/src");
const HOME = "apps/api/src/lib/phoneTextMask.ts";
const BASELINE = join(ROOT, ".phone-regex-baseline.json");

/** Образцы номера внутри текста: любая регулярка-поиск, нашедшая хоть один, — детектор номера. */
export const PROBES = [
  "Звоните 93 123 45 67, спасибо",
  "тел.931234567 до вечера",
  "номер +992 93 123-45-67",
  "+992931234567",
  "8 (93) 123-45-67",
  "0931234567 звоните",
  "Алишер 992931234567",
  "+7 916 123 45 67",
];

/** Общие шаблоны («любые цифры», «не буквы») номером не считаем: они находят и это. */
export const NEGATIVES = ["abc defg", "12", "цена 450", "2026 год", "a-b", "ОБ-1234"];

function walk(dir, out = []) {
  for (const name of readdirSync(dir)) {
    const full = join(dir, name);
    if (statSync(full).isDirectory()) {
      if (name === "generated" || name === "node_modules") continue;
      walk(full, out);
    } else if (/\.tsx?$/.test(name) && !name.endsWith(".d.ts")) out.push(full);
  }
  return out;
}

/** Литералы регулярок файла: { source, flags, line }. */
export function regexLiterals(text, fileName = "x.ts") {
  const sf = ts.createSourceFile(fileName, text, ts.ScriptTarget.Latest, true);
  const found = [];
  const visit = (node) => {
    if (node.kind === ts.SyntaxKind.RegularExpressionLiteral) {
      const raw = node.getText(sf);
      const end = raw.lastIndexOf("/");
      found.push({ source: raw.slice(1, end), flags: raw.slice(end + 1), line: sf.getLineAndCharacterOfPosition(node.getStart(sf)).line + 1 });
    } else if (ts.isNewExpression(node) && node.expression.getText(sf) === "RegExp" && node.arguments?.length) {
      const [pattern, flags] = node.arguments;
      if (ts.isStringLiteralLike(pattern)) {
        found.push({ source: pattern.text, flags: flags && ts.isStringLiteralLike(flags) ? flags.text : "", line: sf.getLineAndCharacterOfPosition(node.getStart(sf)).line + 1 });
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(sf);
  return found;
}

/** Регулярка ищет номер в тексте: поиск (g или без полного якоря) и находит образец. */
export function isPhoneTextRegex({ source, flags }) {
  let re;
  try {
    re = new RegExp(source, flags.replace(/[gy]/g, ""));
  } catch {
    return false;
  }
  const anchored = source.startsWith("^") && source.endsWith("$") && !flags.includes("m");
  if (anchored && !flags.includes("g")) return false;
  if (NEGATIVES.some((n) => re.test(n))) return false;
  return PROBES.some((probe) => {
    const m = re.exec(probe);
    return Boolean(m && (m[0].replace(/\D/g, "").length >= 7));
  });
}

export function scan() {
  const findings = [];
  for (const file of walk(SRC)) {
    const rel = relative(ROOT, file).replace(/\\/g, "/");
    if (rel === HOME) continue;
    for (const lit of regexLiterals(readFileSync(file, "utf8"), file)) {
      if (isPhoneTextRegex(lit)) findings.push({ file: rel, line: lit.line, key: `${rel}::${lit.source}` });
    }
  }
  return findings;
}

function main() {
  const findings = scan();
  if (process.argv.includes("--list")) {
    for (const f of findings) console.log(`${f.file}:${f.line}  ${f.key.split("::")[1]}`);
    return;
  }
  const baseline = JSON.parse(readFileSync(BASELINE, "utf8"));
  const allowed = baseline.allowed ?? {};
  const bad = [];
  for (const [key, reason] of Object.entries(allowed)) {
    if (typeof reason !== "string" || reason.trim().length < 10) bad.push(`запись без причины: ${key}`);
  }
  const fresh = findings.filter((f) => !(f.key in allowed));
  const stale = Object.keys(allowed).filter((k) => !findings.some((f) => f.key === k));
  for (const k of stale) console.log(`можно убрать из ${relative(ROOT, BASELINE)}: ${k}`);
  if (fresh.length || bad.length) {
    console.error("Регулярка на номер телефона вне lib/phoneTextMask.ts:");
    for (const f of fresh) console.error(`  ${f.file}:${f.line}  ${f.key.split("::")[1]}`);
    for (const b of bad) console.error(`  ${b}`);
    console.error("Номер в тексте ищет только apps/api/src/lib/phoneTextMask.ts (maskPhonesInText / textHasPhone / findPhoneSpans).");
    console.error("Если это не маска (например, разбор входящего номера для сохранения) — запись в .phone-regex-baseline.json с причиной.");
    process.exit(1);
  }
  console.log(`audit:phone-regex — чисто (${findings.length} известных, все с причиной).`);
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) main();
