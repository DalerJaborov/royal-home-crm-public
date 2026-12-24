import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
// Статические импорты: сторож запускается, когда меняется любой из читателей памяти (граф задетых тестов).
import * as continuity from "../src/lib/customerMemoryContinuity.js";
import * as verifiedContext from "../src/lib/customerAgentVerifiedContext.js";
import * as searchHistory from "../src/lib/customerSearchHistory.js";
import * as searchSelection from "../src/lib/customerSearchSelection.js";
import * as recruitmentRecovery from "../src/lib/customerRecruitmentRecoveryMemory.js";
import * as answeredFact from "../src/lib/recruitmentAnsweredFact.js";

/**
 * СТОРОЖ КЛАССА «ПАМЯТЬ БОТА СТИРАЕТСЯ РЕВИЗИЕЙ ПРИВЯЗКИ» (поток V, 24.12.2026).
 *
 * Прошлые реплики клиента, ответы бота, показанные варианты и «на какой вопрос бота отвечает клиент» — ПАМЯТЬ: рост
 * bindingRevision / ownershipEpoch (смена агента, заявка, Корзина, привязка, замена и слияние карточки или досье) её не стирает. Одна дверь —
 * lib/customerMemoryContinuity.ts (разрыв памяти: сменился собеседник или карточку удалили насовсем; рубильник). Читатель памяти,
 * который снова сверяет эти ревизии на равенство сам, возвращает баг «бот переспрашивает после назначения агента».
 * Права (действия, согласия, отправка, исполнение прошлых входов) сюда не относятся и остаются на точном равенстве.
 */
const LIB = join(import.meta.dirname, "../src/lib");
/** Читатели памяти, известные на 24.12. Новый файл с «Memory» / «History» в имени попадает под сторож сам. */
const MEMORY_READERS = ["customerAgentVerifiedContext.ts", "customerSearchHistory.ts", "customerSearchSelection.ts",
  "customerRecruitmentRecoveryMemory.ts", "recruitmentAnsweredFact.ts"];
const discovered = readdirSync(LIB).filter(name => /\.ts$/u.test(name) && /Memory|History/u.test(name) && !/Continuity/u.test(name));
const readers = [...new Set([...MEMORY_READERS, ...discovered])].sort();

/** Тело точной сверки (текущий вход, перенос пачки) — законное равенство; остальной файл — память. */
function withoutExactDoor(source: string): string {
  const start = source.indexOf("export function customerExactFenceMatches");
  if (start < 0) return source;
  const end = source.indexOf("\n}\n", start);
  return source.slice(0, start) + source.slice(end + 3);
}
const EQUALITY = /\b(?:bindingRevision|ownershipEpoch)\s*(?:!==|===|!=|==)|(?:!==|===|!=|==)\s*[\w.?]*\.(?:bindingRevision|ownershipEpoch)\b|(?:bindingRevision|ownershipEpoch):\s*BigInt\(/u;

describe("сторож: читатели памяти не требуют равенства ревизии привязки", () => {
  it("модули читателей загружаются (связь сторожа с графом задетых тестов)", () => {
    for (const mod of [continuity, verifiedContext, searchHistory, searchSelection, recruitmentRecovery, answeredFact]) expect(Object.keys(mod).length).toBeGreaterThan(0);
  });
  it.each(readers)("%s: нет своей сверки bindingRevision/ownershipEpoch на равенство", name => {
    const source = withoutExactDoor(readFileSync(join(LIB, name), "utf8"));
    const offending = source.split("\n").filter(line => !line.trim().startsWith("//") && !line.trim().startsWith("*") && EQUALITY.test(line));
    expect(offending, `${name}: сверка ревизии привязки на равенство в читателе памяти — используйте customerMemoryRevisionsContinue`).toEqual([]);
  });
  it.each(MEMORY_READERS)("%s: идёт через дверь памяти (customerMemoryContinuity.ts)", name => {
    expect(readFileSync(join(LIB, name), "utf8")).toMatch(/from "\.\/customerMemoryContinuity\.js"/u);
  });
  it("дверь памяти: рост ревизий того же человека — память, разрыв и уменьшение — нет", () => {
    const old = { inquiryId: "i", bindingRevision: "1", ownershipEpoch: "1" }, grown = { inquiryId: "i", bindingRevision: "4", ownershipEpoch: "3" };
    const floor = (value: string, on = true) => ({ inquiryId: "i", continuity: on, floorBindingRevision: value });
    expect(continuity.customerMemoryRevisionsContinue(old, grown, floor("0"))).toBe(true);
    expect(continuity.customerMemoryRevisionsContinue(old, grown, floor("2"))).toBe(false);
    expect(continuity.customerMemoryRevisionsContinue(grown, old, floor("0"))).toBe(false);
    expect(continuity.customerMemoryRevisionsContinue(old, grown, floor("0", false))).toBe(false);
    expect(continuity.customerMemoryRevisionsContinue(old, old, floor("0", false))).toBe(true);
    expect(continuity.customerMemoryRevisionsContinue(old, { ...grown, inquiryId: "j" }, floor("0"))).toBe(false);
  });
});

/** Все исходники api, кроме сгенерированного клиента Prisma. */
function sources(dir = join(import.meta.dirname, "../src")): string[] {
  return readdirSync(dir).flatMap(name => {
    const full = join(dir, name);
    if (statSync(full).isDirectory()) return name === "generated" ? [] : sources(full);
    return /\.ts$/u.test(name) ? [full] : [];
  });
}
const relative = (file: string) => file.slice(join(import.meta.dirname, "../src").length + 1).replaceAll("\\", "/");
/** Кому можно звать двери памяти: только читатели ТЕКСТА прошлого. Двери действий, согласий, отправки — никогда. */
const MEMORY_DOOR_USERS = ["lib/customerMemoryContinuity.ts", ...MEMORY_READERS.map(name => `lib/${name}`)].sort();
/** Кто вправе сам менять ревизии ограды: только редьюсер состояния обращения. */
const REVISION_WRITERS = ["lib/customerStateReducer.ts"];

describe("обратный сторож: дверь памяти не утекает в права", () => {
  it("customerMemoryFenceMatches / customerMemoryRevisionsContinue / readCustomerMemoryFloor — только у читателей памяти из списка", () => {
    const users = sources().filter(file => /\b(?:customerMemoryFenceMatches|customerMemoryRevisionsContinue|readCustomerMemoryFloor)\b/u
      .test(readFileSync(file, "utf8"))).map(relative).sort();
    expect(users, "новая дверь действия/согласия/отправки зовёт память — ей нужна customerExactFenceMatches").toEqual(MEMORY_DOOR_USERS);
  });
  it("нигде не подменяют ревизию в ограде ({...fence, bindingRevision: …} или fence.bindingRevision = …)", () => {
    const spread = /\{\s*\.\.\.[\w.?()[\]]+\s*,[^{}]*?\b(?:bindingRevision|ownershipEpoch)\s*:/gsu;
    const assign = /\.(?:bindingRevision|ownershipEpoch)\s*=(?!=)/gu;
    const hits = sources().filter(file => !REVISION_WRITERS.includes(relative(file))).flatMap(file => {
      const source = readFileSync(file, "utf8");
      return [...source.matchAll(spread), ...source.matchAll(assign)].map(m => `${relative(file)}:${source.slice(0, m.index).split("\n").length}`);
    });
    expect(hits, "подмена ревизии обходит сверку: память — customerMemoryRevisionsContinue, право — точное равенство").toEqual([]);
  });
  it("сторож ловит подмену (проверка самого правила)", () => {
    const spread = /\{\s*\.\.\.[\w.?()[\]]+\s*,[^{}]*?\b(?:bindingRevision|ownershipEpoch)\s*:/su;
    expect(spread.test("ok({ ...fence,\n  bindingRevision: current.bindingRevision })")).toBe(true);
    expect(spread.test("ok({ ...wordFence, policyRevision: f.policyRevision })")).toBe(false);
  });
});
