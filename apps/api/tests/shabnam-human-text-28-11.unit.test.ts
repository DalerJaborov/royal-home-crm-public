import { readdirSync, readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { AI_SIGN_PATTERNS, aiSignsIn, humanizeAssistantText } from "../src/telegram/assistantHumanText.js";
import { HUMAN_TEXT_RULE, SHABNAM_PERSONA, assistantStyle } from "../src/ai/assistant/personaStyle.js";

/**
 * ШАБНАМ: ЖЕНСКИЙ РОД, «ВЫ» И ТЕКСТ БЕЗ ПРИЗНАКОВ ИИ (владелец 28.11.2026).
 *  - постобработка готового текста (telegram/assistantHumanText.ts) — одна дверь перед отправкой;
 *  - сторож готовых фраз в коде: мужской род о себе, «ты»-повелительное, «—» и штампы в фразах для людей.
 * Сторож проверен поломкой: см. последний блок (вносит нарушение в текст и ждёт красного).
 */

describe("чистка готового текста", () => {
  it("длинное тире: запятая, точка или двоеточие; дефис в словах и кодах цел", () => {
    expect(humanizeAssistantText("Цена — 600 000 сомони")).toBe("Цена: 600 000 сомони");
    expect(humanizeAssistantText("ОБ-120 у монтажёра — третий день")).toBe("ОБ-120 у монтажёра, третий день");
    expect(humanizeAssistantText("Нашла три варианта в Сино — Посмотрите карточки ниже")).toBe("Нашла три варианта в Сино. Посмотрите карточки ниже");
    expect(humanizeAssistantText("3-комнатная, 10–20 минут, 1 000 — 2 000")).toBe("3-комнатная, 10–20 минут, 1 000-2 000");
    expect(humanizeAssistantText("— первый\n— второй")).toBe("• первый\n• второй");
    expect(humanizeAssistantText("[ОБ-000104 · 2-комн · ОВИР](/properties/104) — есть")).toBe("[ОБ-000104 · 2-комн · ОВИР](/properties/104), есть");
  });

  it("штампы и восклицания", () => {
    expect(humanizeAssistantText("Конечно! Вот что я нашла: три объекта.")).toBe("Три объекта.");
    expect(humanizeAssistantText("Отличный вопрос! Показ завтра в 10:00. Надеюсь, это поможет!")).toBe("Показ завтра в 10:00.");
    expect(humanizeAssistantText("Ура!!! Сделка закрыта! Молодцы!")).toBe("Ура! Сделка закрыта. Молодцы.");
    expect(humanizeAssistantText("Готово. Если будут ещё вопросы, обращайтесь!")).toBe("Готово.");
  });

  it("обычный текст не меняется", () => {
    for (const text of ["Хорошо, поняла.", "Хуб, фаҳмидам.", "https://royalhome.tj/properties/12", "Звоните +992 900 00 00 00", "Показ в 14:30, ОБ-12"]) {
      expect(humanizeAssistantText(text)).toBe(text);
    }
  });

  it("признаков ИИ после чистки нет", () => {
    const dirty = "Конечно! Отличный вопрос!! Цена — 600 000. Как ИИ, я думаю — да. Надеюсь, это поможет!";
    expect(aiSignsIn(dirty).length).toBeGreaterThan(2);
    expect(aiSignsIn(humanizeAssistantText(dirty))).toEqual([]);
  });
});

describe("характер в промпте", () => {
  it("24 года, женский род, не говорит сама, что ИИ, но не врёт на прямой вопрос; правило без «—»", () => {
    expect(SHABNAM_PERSONA).toContain("двадцать четыре года");
    expect(SHABNAM_PERSONA).toMatch(/женском роде/u);
    expect(SHABNAM_PERSONA).toMatch(/не ври/u);
    expect(aiSignsIn(SHABNAM_PERSONA)).toEqual([]);
    expect(HUMAN_TEXT_RULE).not.toMatch(/[—―]/u);
    expect(assistantStyle("telegram", { persona: true })).toContain("двадцать четыре года");
    expect(assistantStyle("telegram", { persona: false })).not.toContain("двадцать четыре года");
  });
});

// ── Сторож готовых фраз ──────────────────────────────────────────────────────────────────────────────────────────
const SRC = new URL("../src/", import.meta.url);
const files = [
  ...readdirSync(new URL("telegram/", SRC)).filter((f) => /^assistant.*\.ts$/u.test(f)).map((f) => `telegram/${f}`),
  "ai/assistantFastPath.ts",
  ...readdirSync(new URL("ai/assistant/tools/", SRC)).filter((f) => f.endsWith(".ts")).map((f) => `ai/assistant/tools/${f}`),
];

/** Строковые литералы файла без комментариев. */
export function literalsOf(source: string): string[] {
  const code = source.replace(/\/\*[\s\S]*?\*\//gu, "").split("\n").filter((line) => !/^\s*\/\//u.test(line)).join("\n");
  const out: string[] = [];
  for (const m of code.matchAll(/"((?:[^"\\\n]|\\.)*)"|'((?:[^'\\\n]|\\.)*)'|`((?:[^`\\]|\\.)*)`/gu)) out.push(m[1] ?? m[2] ?? m[3] ?? "");
  return out.filter((s) => /[а-яё]/iu.test(s));
}
/** Текст для модели (промпт, описание инструмента) обращается к ней на «ты» законно — его сторож не смотрит. */
const isPromptText = (s: string) => s.length > 400 || /(?:^|[\s.(])(?:Ты|ты|тебя|тебе|тобой)(?=[\s,.])|Ответь строго|по схеме|инструмент|модел/u.test(s);

const MASCULINE_SELF = [
  /(?:^|[.!?«"]\s*)(?:Я\s+(?:не\s+)?|Не\s+)?(?:Нашёл|Нашел|Понял|Сделал|Отправил|Записал|Сохранил|Проверил|Смог)(?![\p{L}])/u,
  /(?:^|[\s«"])[Яя]\s+(?:не\s+|уже\s+|сам\s+)?(?:нашёл|нашел|понял|сделал|отправил|записал|сохранил|проверил|смог|готов|рад|уверен|должен)(?![\p{L}])/u,
  /Не понял(?![\p{L}])/u,
  /Я помощник|Помощник в этой|сам я |ИИ-помощник\s+(?:выключен|отключён)/u,
];
const INFORMAL = [
  /(?:^|[.!?]\s+)(?:Напиши|Пришли|Попробуй|Запиши|Отправь|Нажми|Укажи|Повтори|Выбери|Подожди)(?![\p{L}])/u,
  /(?:^|[\s(«])(?:Твои|Твой|Твоя|Твоё|твои|твой|твоя|твоё)(?![\p{L}])/u,
  /(?:навис|боз пурс)[.!?]?$/u,
];

function violations(file: string, source: string): string[] {
  const found: string[] = [];
  for (const lit of literalsOf(source)) {
    if (isPromptText(lit)) continue;
    for (const re of MASCULINE_SELF) if (re.test(lit)) found.push(`${file}: мужской род о себе: ${lit.slice(0, 90)}`);
    // Описания инструментов говорят с моделью («Выбери причину по смыслу»), «ты» там законно; ошибки — нет (род выше).
    if (!file.startsWith("ai/assistant/tools/")) for (const re of INFORMAL) if (re.test(lit)) found.push(`${file}: на «ты»: ${lit.slice(0, 90)}`);
  }
  return found;
}

/** Фразы, которые люди видят как есть: здесь ещё и признаки ИИ («—», «!!», штампы) запрещены. */
const PHRASE_FILES = ["telegram/assistantGroupPhrases.ts", "telegram/assistantGroupQuiet.ts", "telegram/assistantGroupPrivacy.ts", "telegram/assistantGroupNewcomer.ts"];

describe("сторож готовых фраз Шабнам", () => {
  it("нет мужского рода о себе и обращения на «ты»", () => {
    const all = files.flatMap((file) => violations(file, readFileSync(new URL(file, SRC), "utf8")));
    expect(all).toEqual([]);
  });

  it("во фразах для людей нет признаков ИИ", () => {
    const found = PHRASE_FILES.flatMap((file) => literalsOf(readFileSync(new URL(file, SRC), "utf8"))
      .filter((lit) => !isPromptText(lit))
      .flatMap((lit) => aiSignsIn(lit).map((sign) => `${file}: ${sign}: ${lit.slice(0, 80)}`)));
    expect(found).toEqual([]);
  });

  it("сторож краснеет на внесённой поломке (проверка поломкой)", () => {
    expect(violations("x.ts", 'const a = "Нашёл клиента [Имя](/clients/1).";')).toHaveLength(1);
    expect(violations("x.ts", 'const a = "Не понял, про кого.";')).not.toHaveLength(0);
    expect(violations("x.ts", 'const a = "Какой объект? Напиши номер.";')).toHaveLength(1);
    expect(violations("x.ts", 'const a = "Твои объекты на монтаже";')).toHaveLength(1);
    expect(violations("x.ts", 'const a = "Кадом объект? Рақамашро навис.";')).toHaveLength(1);
    expect(violations("x.ts", 'const a = "Нашла клиента. Напишите номер.";')).toEqual([]);
    expect(aiSignsIn("Хорошо — молчу!!")).toEqual(["длинное тире", "!!"]);
    expect(AI_SIGN_PATTERNS.length).toBeGreaterThan(5);
  });
});
