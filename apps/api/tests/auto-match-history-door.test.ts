import { readdirSync, readFileSync, statSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

/**
 * СТОРОЖ: ЧТЕНИЕ «ПОСЛЕДНИХ N ЗАПИСЕЙ ИСТОРИИ» ИДЁТ ЧЕРЕЗ ДВЕРЬ АВТОПОДБОРА (25.12.2026).
 *
 * Строки автоподбора (до 25.12.2026 — по строке на каждый объект, до 151 на клиента)
 * занимали предел выборки у каждого читателя истории: карточка, лента, ИИ-сводка, помощник.
 * Дверь — lib/autoMatchHistory.ts: foldAutoMatchHistory (списки истории) и withoutAutoMatch
 * («последний контакт», признак активности). Новое чтение Interaction, отсортированное по
 * createdAt и ограниченное (take или findFirst), обязано:
 *   - пройти через одну из этих функций, или
 *   - само исключать автоподбор (тип не SYSTEM, только задачи, конкретные id, свой маркер), или
 *   - нести в своём вызове пометку `auto-match-history: <причина>`.
 * Проверено поломкой: снятая дверь у карточки клиента (routes/clients/card.ts) краснит тест.
 */

const SRC = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "src");

function walk(dir: string, out: string[] = []): string[] {
  for (const name of readdirSync(dir)) {
    const p = path.join(dir, name);
    if (name === "generated" || name === "node_modules") continue;
    if (statSync(p).isDirectory()) walk(p, out);
    else if (p.endsWith(".ts")) out.push(p);
  }
  return out;
}

/** Текст вызова от позиции до парной скобки (круглой у findMany, фигурной у include). */
function callBlock(src: string, start: number): string {
  let j = start;
  while (j < src.length && src[j] !== "(" && src[j] !== "{") j++;
  const open = src[j];
  const close = open === "(" ? ")" : "}";
  let depth = 0;
  for (let k = j; k < src.length; k++) {
    if (src[k] === open) depth++;
    else if (src[k] === close && --depth === 0) return src.slice(start, k + 1);
  }
  return src.slice(start);
}

// activityWhere (lib/activityFeed.ts) сама сворачивает автоподбор — лента и плитки.
const DOOR = /\b(foldAutoMatchHistory|withoutAutoMatch|withoutTasklessAutoMatch|activityWhere)\(/;
const OPT_OUT = /auto-match-history:\s*\S/;
/** Тип записи сужен до того, что автоподбором быть не может. */
const NON_SYSTEM_TYPE =
  /type:\s*("|')(CALL|SHOWING|MEETING|MESSAGE|STATUS_CHANGE)\1|type:\s*\{\s*not:\s*"SYSTEM"|type:\s*\{\s*notIn:\s*\[[^\]]*"SYSTEM"|type:\s*\{\s*in:\s*\[(?![^\]]*SYSTEM)[^\]]*\]/;
/** Чтение задач, конкретных записей или своего маркера — не «последние записи истории». */
const NOT_HISTORY =
  /nextAction\s*:|nextActionDate\s*:|autoTaskKind\s*:|TASK_WHERE|[oO]verdue|\bid:\s*(\{|[A-Za-z])|notes:\s*\{\s*(startsWith|contains|equals)|transcriptionStage\s*:|recordingUrl\s*:|callAttempt\s*:|TALKED_CALL_WHERE|conductedShowing|voiceNoteUrl\s*:|outcome\s*:|matchNotifiedPriceTjs/;

/** Условие where вызова: объект в фигурных скобках или имя переменной (`where,` → "where"). */
function whereText(block: string): string {
  const m = /\bwhere\s*(:)?\s*/.exec(block);
  if (!m) return "";
  const at = m.index + m[0].length;
  if (!m[1]) return "where";
  if (block[at] !== "{") return /^[\w.]+(\([^)]*\))?/.exec(block.slice(at))?.[0] ?? "";
  let depth = 0;
  for (let k = at; k < block.length; k++) {
    if (block[k] === "{") depth++;
    else if (block[k] === "}" && --depth === 0) return block.slice(at, k + 1);
  }
  return block.slice(at);
}

function unguardedHistoryReads(files: Array<{ file: string; src: string }>): string[] {
  const bad: string[] = [];
  const re = /\b\w+\.interaction\.(findMany|findFirst|findFirstOrThrow)\s*\(|\binteractions\s*:\s*\{/g;
  for (const { file, src } of files) {
    let m: RegExpExecArray | null;
    while ((m = re.exec(src))) {
      const block = callBlock(src, m.index);
      const isFirst = m[1] === "findFirst" || m[1] === "findFirstOrThrow";
      const ordersByCreatedAt = /orderBy[\s\S]{0,80}createdAt/.test(block);
      const limited = isFirst || /\btake\s*:/.test(block);
      if (!ordersByCreatedAt || !limited) continue;
      if (DOOR.test(block) || OPT_OUT.test(block)) continue;
      let where = whereText(block);
      // where — имя переменной: смотрим, как она собрана выше в том же файле.
      const ident = /^[A-Za-z_$][\w$]*$/.exec(where)?.[0];
      if (ident) {
        const defs = [...src.slice(0, m.index).matchAll(new RegExp(`(?:const|let)\\s+${ident}\\b[^=]*=`, "g"))];
        const def = defs[defs.length - 1];
        if (def) where = src.slice(def.index!, def.index! + 900).split(/;\n/)[0];
        if (DOOR.test(where) || OPT_OUT.test(where)) continue;
      }
      if (NON_SYSTEM_TYPE.test(where) || NOT_HISTORY.test(where)) continue;
      const line = src.slice(0, m.index).split("\n").length;
      bad.push(`${path.relative(SRC, file).replace(/\\/g, "/")}:${line}`);
    }
  }
  return bad;
}

describe("чтения истории с пределом выборки идут через дверь автоподбора", () => {
  const files = walk(SRC).map((file) => ({ file, src: readFileSync(file, "utf8").replace(/\r\n/g, "\n") }));

  it("нет прямого чтения «последних записей» без двери или пометки с причиной", () => {
    expect(unguardedHistoryReads(files)).toEqual([]);
  });

  it("сторож видит поломку: карточка клиента без двери краснит", () => {
    const card = files.find((f) => f.file.replace(/\\/g, "/").endsWith("routes/clients/card.ts"))!;
    expect(card, "routes/clients/card.ts не найден — сторож ослеп").toBeDefined();
    const broken = card.src.replace(/foldAutoMatchHistory\(/g, "(");
    expect(unguardedHistoryReads([{ file: card.file, src: broken }]).length).toBeGreaterThan(0);
  });

  it("дверь подключена у ключевых читателей истории", () => {
    const uses = (rel: string, fn: string) =>
      new RegExp(`\\b${fn}\\(`).test(files.find((f) => f.file.replace(/\\/g, "/").endsWith(rel))?.src ?? "");
    for (const rel of [
      "routes/clients/card.ts",
      "routes/clients/trashReview.ts",
      "lib/activityFeed.ts",
      "routes/dashboard.ts",
      "lib/missionControlTicker.ts",
      "ai/assistant.ts",
      "ai/scoring.ts",
    ]) {
      expect(uses(rel, "foldAutoMatchHistory"), rel).toBe(true);
    }
    for (const rel of ["ai/assistant/tools/getClientCard.ts", "routes/security.ts", "lib/importantOtherInquiries.ts"]) {
      expect(uses(rel, "withoutAutoMatch"), rel).toBe(true);
    }
    // Просрочки: строка автоподбора с задачей «Позвонить» — сама задача, прятать нельзя.
    expect(uses("routes/ai.ts", "withoutTasklessAutoMatch"), "routes/ai.ts").toBe(true);
  });
});
