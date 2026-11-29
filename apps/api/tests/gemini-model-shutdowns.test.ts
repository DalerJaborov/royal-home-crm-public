import { readdirSync, readFileSync, statSync } from "node:fs";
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
 * СТОРОЖ ДАТ ОТКЛЮЧЕНИЯ МОДЕЛЕЙ GEMINI (29.11.2026).
 *
 * Список с датами — одно место, ai/geminiDeprecations.ts. Имя модели, до отключения которой
 * осталось меньше SHUTDOWN_GUARD_DAYS, не должно стоять строкой в коде: тест краснеет сам за
 * четыре месяца до даты. Комментарии с именем в `обратных кавычках` не считаются — ищутся только
 * строковые литералы в "двойных" и 'одинарных' кавычках.
 */
const SRC = path.resolve(__dirname, "../src");
const SHARED = path.resolve(__dirname, "../../../packages/shared/src");
const WEB = path.resolve(__dirname, "../../web/src");
/** Где имя законно: сам реестр и прайс (по нему пересчитываются старые записи AiLog). */
const ALLOWED = new Set(["ai/geminiDeprecations.ts", "ai/pricing.ts"]);

function tsFiles(dir: string): string[] {
  const out: string[] = [];
  for (const name of readdirSync(dir)) {
    if (name === "generated" || name === "node_modules") continue;
    const full = path.join(dir, name);
    if (statSync(full).isDirectory()) out.push(...tsFiles(full));
    else if (/\.(ts|tsx)$/.test(name)) out.push(full);
  }
  return out;
}

function literalHits(models: string[]): string[] {
  const hits: string[] = [];
  for (const root of [SRC, SHARED, WEB]) {
    for (const file of tsFiles(root)) {
      const rel = path.relative(root, file).replace(/\\/g, "/");
      if (root === SRC && ALLOWED.has(rel)) continue;
      const text = readFileSync(file, "utf8");
      for (const model of models) {
        const escaped = model.replace(/[.]/g, "\\.");
        // Имя целиком в кавычках или первым/последним в списке через запятую ("a,b").
        const re = new RegExp(`["'](?:[^"'\\n]*,)?${escaped}(?:,[^"'\\n]*)?["']`);
        if (re.test(text)) hits.push(`${rel}: ${model}`);
      }
    }
  }
  return hits;
}

describe("даты отключения моделей Gemini", () => {
  it("в коде нет имён моделей, которые Google отключает в ближайшие 120 дней", () => {
    const due = modelsDueForShutdown(new Date()).map((row) => row.model);
    expect(literalHits(due)).toEqual([]);
  });

  it("на 29.11.2026 под запретом все модели с датой до конца марта 2027, а 3.1-flash-lite ещё нет", () => {
    const due = modelsDueForShutdown(new Date("2026-11-29T00:00:00Z")).map((row) => row.model);
    expect(due).toEqual(expect.arrayContaining(["gemini-2.5-flash", "gemini-2.5-pro", "gemini-3.1-flash-tts-preview", "gemini-2.5-flash-preview-tts"]));
    expect(due).not.toContain("gemini-3.1-flash-lite");
    // С 07.01.2027 сторож требует решения по дешёвой ступени (рубильник geminiLiteSuccessorEnabled).
    expect(modelsDueForShutdown(new Date("2027-01-08T00:00:00Z")).map((row) => row.model)).toContain("gemini-3.1-flash-lite");
  });

  it("сторож ловит внесённую поломку: имя отключаемой модели в литерале и в списке через запятую", () => {
    expect(new RegExp(`["'](?:[^"'\\n]*,)?gemini-3\\.1-flash-tts-preview(?:,[^"'\\n]*)?["']`).test(`x || "gemini-3.1-flash-tts-preview"`)).toBe(true);
    expect(new RegExp(`["'](?:[^"'\\n]*,)?gemini-3\\.1-flash-tts-preview(?:,[^"'\\n]*)?["']`).test(`"a,gemini-3.1-flash-tts-preview"`)).toBe(true);
    expect(new RegExp(`["'](?:[^"'\\n]*,)?gemini-3\\.1-flash-tts-preview(?:,[^"'\\n]*)?["']`).test("// `gemini-3.1-flash-tts-preview` закрыта")).toBe(false);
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
