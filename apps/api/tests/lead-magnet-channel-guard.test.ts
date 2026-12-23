import { describe, expect, it } from "vitest";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative } from "node:path";

/**
 * СТОРОЖ: ВЫДАЧА ГАЙДА ЗНАЕТ КАНАЛ (23.12.2026).
 *
 * С этого дня гайд выдаётся в Instagram, WhatsApp и Facebook, а запись выдачи держит
 * ключ «кампания + канал + человек». Идентификатор человека в разных каналах — разные
 * пространства (IGSID, номер WhatsApp, PSID): поиск выдачи по одному `igUserId` без
 * канала однажды найдёт чужую запись, и человек из WhatsApp получит «уже отправляли»
 * за выдачу в Instagram — или Instagram-воронка зависнет на записи из Messenger.
 *
 * 1. Таблицу выдач трогают только дверь (lib/leadMagnet.ts), мост ядра
 *    (lib/leadMagnetCoreDm.ts) и экран кампаний (routes/leadMagnets.ts).
 * 2. В них каждый `where`, где есть `igUserId`, называет и `channel`.
 */
const SRC = join(import.meta.dirname, "..", "src");
const DOORS = ["lib/leadMagnet.ts", "lib/leadMagnetCoreDm.ts", "routes/leadMagnets.ts"];

function sourceFiles(dir: string): string[] {
  const out: string[] = [];
  for (const name of readdirSync(dir)) {
    const full = join(dir, name);
    if (statSync(full).isDirectory()) {
      if (name !== "generated") out.push(...sourceFiles(full));
    } else if (/\.tsx?$/.test(name)) out.push(full);
  }
  return out;
}

/** Тела всех `where: { ... }` с учётом вложенных скобок. */
function whereBodies(code: string): string[] {
  const bodies: string[] = [];
  const re = /where:\s*\{/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(code))) {
    let depth = 0;
    let i = m.index + m[0].length - 1;
    for (; i < code.length; i++) {
      if (code[i] === "{") depth++;
      else if (code[i] === "}" && --depth === 0) break;
    }
    bodies.push(code.slice(m.index, i + 1));
  }
  return bodies;
}

describe("сторож: выдача гайда знает канал", () => {
  it("таблицу выдач трогают только три файла", () => {
    const strays = sourceFiles(SRC)
      .filter((f) => /leadMagnetDelivery\.|"LeadMagnetDelivery"/.test(readFileSync(f, "utf8")))
      .map((f) => relative(SRC, f).replace(/\\/g, "/"))
      .filter((f) => !DOORS.includes(f));
    expect(strays).toEqual([]);
  });

  it("каждый поиск выдачи по человеку называет канал", () => {
    const bad: string[] = [];
    for (const door of DOORS) {
      const code = readFileSync(join(SRC, door), "utf8");
      for (const body of whereBodies(code)) {
        if (/\bigUserId\b/.test(body) && !/\bchannel\b/.test(body)) bad.push(`${door}: ${body.replace(/\s+/g, " ").slice(0, 120)}`);
      }
    }
    expect(bad).toEqual([]);
  });
});
