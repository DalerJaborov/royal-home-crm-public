import { readdirSync, readFileSync, statSync } from "node:fs";
import ts from "typescript";
import path from "node:path";
import { describe, expect, it } from "vitest";
import {
  GEMINI_MODEL_SHUTDOWNS,
  SHUTDOWN_GUARD_DAYS,
  daysUntilShutdown,
  modelsDueForShutdown,
} from "../src/ai/geminiDeprecations.js";
import { DEFAULT_GEMINI_TTS_MODELS, DEFAULT_GEMINI_WHISPER_TTS_MODELS, retiredGeminiModelReason } from "../src/ai/geminiTransport.js";
import { estimateCostUsd, priceAt } from "../src/ai/pricing.js";
import { auxGeminiModelShutdownWarnings } from "../src/ai/geminiSettings.js";

/**
 * СТОРОЖ ДАТ ОТКЛЮЧЕНИЯ МОДЕЛЕЙ GEMINI (29.11.2026, усилен по ревью #548).
 *
 * Список с датами — одно место, ai/geminiDeprecations.ts. Имя модели, до отключения которой
 * осталось меньше SHUTDOWN_GUARD_DAYS, не должно стоять в коде: тест краснеет сам за четыре
 * месяца до даты.
 *
 * Что считается «стоит в коде»:
 *  - .ts/.tsx/.js/.mjs/.cjs — строковые литералы в любых кавычках, включая `шаблоны` с ${…}:
 *    файл разбирается компилятором TypeScript, поэтому имя в КОММЕНТАРИИ (в любых кавычках)
 *    не считается, а в литерале — считается всегда;
 *  - docker-compose*.yml, .env*.example, .sh, .conf и прочий текст в ops/ — строки без комментариев (#).
 * Имя ищется целиком: «gemini-2.5-flash» не находится внутри живой «gemini-2.5-flash-lite».
 */
const REPO = path.resolve(__dirname, "../../..");
const CODE_DIRS = ["apps/api/src", "apps/api/scripts", "packages/shared/src", "apps/web/src", "scripts", "ops"];
/** Где имя законно: сам реестр и прайс (по нему пересчитываются старые записи AiLog). */
const ALLOWED = new Set(["apps/api/src/ai/geminiDeprecations.ts", "apps/api/src/ai/pricing.ts"]);
const CODE_EXT = /\.(ts|tsx|mts|cts|js|mjs|cjs)$/;
const TEXT_EXT = /(\.(ya?ml|sh|conf|env|example|ini|service|timer)|Caddyfile[^/]*)$/;

function walk(dir: string, out: string[]): void {
  let names: string[];
  try { names = readdirSync(dir); } catch { return; }
  for (const name of names) {
    if (name === "generated" || name === "node_modules" || name === "dist" || name.startsWith(".tmp")) continue;
    const full = path.join(dir, name);
    if (statSync(full).isDirectory()) walk(full, out);
    else if (CODE_EXT.test(name) || TEXT_EXT.test(name)) out.push(full);
  }
}

/** Файлы, которые смотрит сторож: код + конфиги выката в корне репозитория. */
function guardedFiles(): { rel: string; text: string }[] {
  const files: string[] = [];
  for (const dir of CODE_DIRS) walk(path.join(REPO, dir), files);
  for (const name of readdirSync(REPO)) {
    if (/^docker-compose.*\.ya?ml$/.test(name) || /^\.env.*\.example$/.test(name)) files.push(path.join(REPO, name));
  }
  for (const app of ["apps/api", "apps/web"]) {
    for (const name of readdirSync(path.join(REPO, app))) if (/^\.env.*\.example$/.test(name)) files.push(path.join(REPO, app, name));
  }
  return files
    .map((file) => ({ rel: path.relative(REPO, file).replace(/\\/g, "/"), text: readFileSync(file, "utf8") }))
    .filter((f) => !ALLOWED.has(f.rel));
}

function nameRe(model: string): RegExp {
  const escaped = model.replace(/[.]/g, "\\.");
  // Слева «-» допустим: умолчание конфига `${X:-gemini-…}` (нашёл тест поломки ниже).
  return new RegExp(`(?<![A-Za-z0-9_.])${escaped}(?![A-Za-z0-9_\\-]|\\.\\d)`);
}

/** Тексты всех строковых литералов файла (без комментариев). */
function codeLiterals(rel: string, text: string): string[] {
  const kind = /\.tsx$/.test(rel) ? ts.ScriptKind.TSX : /\.(js|mjs|cjs)$/.test(rel) ? ts.ScriptKind.JS : ts.ScriptKind.TS;
  const source = ts.createSourceFile(rel, text, ts.ScriptTarget.Latest, false, kind);
  const out: string[] = [];
  const visit = (node: ts.Node): void => {
    if (ts.isStringLiteralLike(node) || ts.isTemplateHead(node) || ts.isTemplateMiddle(node) || ts.isTemplateTail(node)) {
      out.push((node as ts.LiteralLikeNode).text);
    }
    ts.forEachChild(node, visit);
  };
  visit(source);
  return out;
}

/** Строки конфига без комментариев (# в начале строки или « #» дальше). */
function configLines(text: string): string[] {
  return text.split(/\r?\n/).map((line) => line.replace(/(^|\s)#.*$/, "")).filter((line) => line.trim());
}

/** Сам сторож: «файл: модель» для каждого попадания. Его же зовёт тест «ловит поломку». */
export function deprecatedModelHits(files: { rel: string; text: string }[], models: string[]): string[] {
  const hits: string[] = [];
  for (const { rel, text } of files) {
    const present = models.filter((model) => text.includes(model));
    if (present.length === 0) continue;
    const chunks = CODE_EXT.test(rel) ? codeLiterals(rel, text) : configLines(text);
    for (const model of present) {
      const re = nameRe(model);
      if (chunks.some((chunk) => re.test(chunk))) hits.push(`${rel}: ${model}`);
    }
  }
  return hits;
}

describe("даты отключения моделей Gemini", () => {
  it("в коде нет имён моделей, которые Google отключает в ближайшие 120 дней", () => {
    const due = modelsDueForShutdown(new Date()).map((row) => row.model);
    expect(deprecatedModelHits(guardedFiles(), due)).toEqual([]);
  });

  it("на 29.11.2026 под запретом все модели с датой до конца марта 2027, а 3.1-flash-lite ещё нет", () => {
    const due = modelsDueForShutdown(new Date("2026-11-29T00:00:00Z")).map((row) => row.model);
    expect(due).toEqual(expect.arrayContaining(["gemini-2.5-flash", "gemini-2.5-pro", "gemini-3.1-flash-tts-preview", "gemini-2.5-flash-preview-tts"]));
    expect(due).not.toContain("gemini-3.1-flash-lite");
    // С 07.01.2027 сторож требует решения по дешёвой ступени (рубильник geminiLiteSuccessorEnabled).
    expect(modelsDueForShutdown(new Date("2027-01-08T00:00:00Z")).map((row) => row.model)).toContain("gemini-3.1-flash-lite");
  });

  it("сторож ловит внесённую поломку (тот же deprecatedModelHits, что смотрит репозиторий)", () => {
    const models = ["gemini-2.5-flash", "gemini-3.1-flash-tts-preview"];
    const hits = deprecatedModelHits(
      [
        { rel: "a/literal.ts", text: `const m = "gemini-2.5-flash";` },
        { rel: "a/single.ts", text: `const m = process.env.X || 'a,gemini-3.1-flash-tts-preview';` },
        { rel: "a/backtick.ts", text: "const url = `models/gemini-2.5-flash:generateContent`;" },
        { rel: "a/template.mjs", text: "const url = `${base}/gemini-2.5-flash?k=${key}`;" },
        { rel: "a/view.tsx", text: `export const V = () => <i title={"gemini-2.5-flash"} />;` },
        { rel: "docker-compose.prod.yml", text: "      GEMINI_TTS_MODELS: ${GEMINI_TTS_MODELS:-gemini-3.1-flash-tts-preview}" },
        // Не попадания: комментарии в любых кавычках, живое имя с тем же началом, текст-комментарий конфига.
        { rel: "b/comment.ts", text: `// раньше стояла "gemini-2.5-flash"
/* 'gemini-2.5-flash' и \`gemini-3.1-flash-tts-preview\` */
const x = 1;` },
        { rel: "b/lite.ts", text: `const m = "gemini-2.5-flash-lite";` },
        { rel: ".env.production.example", text: "# gemini-2.5-flash закрыта\nGEMINI_MODEL=gemini-3.6-flash  # не gemini-2.5-flash" },
      ],
      models
    );
    expect(hits.sort()).toEqual([
      "a/backtick.ts: gemini-2.5-flash",
      "a/literal.ts: gemini-2.5-flash",
      "a/single.ts: gemini-3.1-flash-tts-preview",
      "a/template.mjs: gemini-2.5-flash",
      "a/view.tsx: gemini-2.5-flash",
      "docker-compose.prod.yml: gemini-3.1-flash-tts-preview",
    ]);
  });

  it("сторож смотрит код, скрипты, ops и конфиги выката", () => {
    const rels = guardedFiles().map((f) => f.rel);
    for (const expected of ["apps/api/src/ai/geminiTransport.ts", "apps/web/src/main.tsx", "docker-compose.prod.yml", ".env.production.example", "ops/deploy.sh"]) {
      expect(rels).toContain(expected);
    }
    expect(rels.some((r) => r.startsWith("scripts/"))).toBe(true);
  });

  it("имя отключаемой модели из .env сервера (озвучка, подсказки, эмбеддинги) даёт тревогу; живое — нет", () => {
    const now = new Date("2026-11-29T00:00:00Z");
    const warnings = auxGeminiModelShutdownWarnings(
      [
        ["озвучка подсказок агенту", "gemini-3.1-flash-tts-preview"],
        ["озвучка", "gemini-3.8-flash-tts"],
        ["эмбеддинги", "gemini-embedding-001"],
        ["разовые разборы", undefined],
      ],
      now
    );
    expect(warnings.map((w) => w.model)).toEqual(["gemini-3.1-flash-tts-preview"]);
    expect(warnings[0].message).toContain("2026-12-18");
    expect(warnings[0].message).toContain("gemini-3.8-flash-tts");
    const after = auxGeminiModelShutdownWarnings([["озвучка", "gemini-2.5-flash-preview-tts"]], new Date("2026-12-19T00:00:00Z"));
    expect(after[0].message).toMatch(/^ТРЕВОГА: .*отключена Google 2026-12-18/);
  });

  it("умолчания озвучки — живые модели без даты отключения", () => {
    for (const model of [...DEFAULT_GEMINI_TTS_MODELS.split(","), ...DEFAULT_GEMINI_WHISPER_TTS_MODELS.split(",")]) {
      expect(daysUntilShutdown(model)).toBeNull();
    }
  });

  it("после даты отключения модель считается мёртвой и называет замену", () => {
    expect(retiredGeminiModelReason("gemini-2.5-pro", new Date("2026-12-02T00:00:00Z"))).toContain("gemini-3.8-flash");
    expect(retiredGeminiModelReason("gemini-3.1-flash-lite", new Date("2026-12-02T00:00:00Z"))).toBeNull();
  });

  it("каждая строка реестра — дата YYYY-MM-DD и замена без собственной даты отключения в ближайший год", () => {
    for (const row of GEMINI_MODEL_SHUTDOWNS) {
      expect(row.shutdown).toMatch(/^\d{4}-\d{2}-\d{2}$/);
      const replacementDays = daysUntilShutdown(row.replacement, new Date(`${row.shutdown}T00:00:00Z`));
      expect(replacementDays === null || replacementDays > 365).toBe(true);
    }
    expect(SHUTDOWN_GUARD_DAYS).toBe(120);
  });
});

describe("цены Gemini (aistudio.google.com/docs/pricing, 29.11.2026)", () => {
  it("flash 3.6/3.7/3.8: $0.75/$3.75 до конца 2026 и вдвое дороже с 01.01.2027", () => {
    const dec = new Date("2026-12-31T23:00:00Z");
    const jan = new Date("2027-01-01T00:00:00Z");
    for (const model of ["gemini-3.6-flash", "gemini-3.7-flash", "gemini-3.8-flash"]) {
      expect(estimateCostUsd(model, { inputTokens: 1_000_000, outputTokens: 1_000_000 }, dec)).toBeCloseTo(4.5, 6);
      expect(estimateCostUsd(model, { inputTokens: 1_000_000, outputTokens: 1_000_000 }, jan)).toBeCloseTo(9, 6);
    }
  });

  it("дешёвые и эмбеддинги — по прайсу, без подорожания", () => {
    const jan = new Date("2027-02-01T00:00:00Z");
    expect(priceAt("gemini-3.1-flash-lite", jan)).toMatchObject({ input: 0.25, output: 1.5 });
    expect(priceAt("gemini-3.5-flash-lite", jan)).toMatchObject({ input: 0.3, output: 2.5 });
    expect(estimateCostUsd("gemini-embedding-2", { inputTokens: 1_000_000 }, jan)).toBeCloseTo(0.2, 6);
    expect(estimateCostUsd("gemini-embedding-001", { inputTokens: 1_000_000 }, jan)).toBeCloseTo(0.15, 6);
  });
});
