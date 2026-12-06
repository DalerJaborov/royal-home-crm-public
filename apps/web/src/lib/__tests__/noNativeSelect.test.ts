import { readdirSync, readFileSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

/**
 * НЕТ РОДНЫХ `<select>` (06.12.2026, пачка pickers, бриф redesign-spec §0/§C).
 *
 * Родной список открывается серой плашкой браузера/ОС и выглядит чужим в «Новом виде». Везде, где
 * нужен выбор из списка, — `RoyalSelect` (варианты `<option>` как были) или `RoyalPicker`
 * (components/look/shell). Сторож считает `<select` в разметке (комментарии вырезаются) по всему
 * apps/web/src и пропускает только файлы из списка ниже — у каждого причина. Убрали `<select` из
 * файла списка — удалите строку отсюда: тест краснеет и на «устаревшем» исключении.
 */
const SRC = resolve(dirname(fileURLToPath(import.meta.url)), "../..");

const ALLOWED: Record<string, string> = {
  "components/FormField.tsx": "SelectInput — общий компонент форм старого вида, у него десятки потребителей с событийным onChange; переводится отдельной пачкой C",
  "components/ScreenTabs.tsx": "запасная ветка не-royal оболочки (royal рисует RoyalPicker выше по файлу)",
  "pages/DirectorDashboard.tsx": "страница /director в старом виде (не royal): DirectorDashboard.home2.test держит её «как была»; royal-главная списков не рисует",
  "components/director/DirectorBlocks.tsx": "сортировка менеджеров в старом виде /director (royal рисует шторку); см. DirectorDashboard.home2.test",
  "pages/PropertyDetail.tsx": "правит другой исполнитель (карточка объекта, пачка D)",
};

/** Убрать комментарии и строки-комментарии, чтобы упоминание `<select>` словами не считалось разметкой. */
function stripComments(code: string): string {
  return code.replace(/\/\*[\s\S]*?\*\//g, "").replace(/^\s*\/\/.*$/gm, "");
}

function walk(dir: string, out: string[] = []): string[] {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) {
      if (entry.name === "node_modules" || entry.name === "generated") continue;
      walk(full, out);
    } else if (/\.tsx$/.test(entry.name) && !/\.test\.tsx$/.test(entry.name)) {
      out.push(full);
    }
  }
  return out;
}

/** Файлы с `<select` в разметке (сам исходник сторожа и тесты не в счёте). */
export function filesWithNativeSelect(files: Array<{ path: string; code: string }>): string[] {
  return files.filter((f) => /<select[\s>]/.test(stripComments(f.code))).map((f) => f.path).sort();
}

describe("родных <select> нет", () => {
  const files = walk(SRC).map((p) => ({ path: relative(SRC, p).split("\\").join("/"), code: readFileSync(p, "utf8") }));
  const found = filesWithNativeSelect(files);

  it("кроме файлов из списка с причиной", () => {
    expect(found.filter((p) => !(p in ALLOWED))).toEqual([]);
  });

  it("в списке исключений нет устаревших строк (файл уже без <select>)", () => {
    expect(Object.keys(ALLOWED).filter((p) => !found.includes(p))).toEqual([]);
  });

  it("сторож краснеет, если появился новый <select> (поломка нарочно)", () => {
    const bad = [{ path: "pages/New.tsx", code: "export const A = () => <select><option>1</option></select>;" }];
    expect(filesWithNativeSelect(bad)).toEqual(["pages/New.tsx"]);
    const ok = [{ path: "pages/Ok.tsx", code: "// <select> в комментарии\n/** <select> тут */\nexport const A = () => <RoyalSelect />;" }];
    expect(filesWithNativeSelect(ok)).toEqual([]);
  });
});
