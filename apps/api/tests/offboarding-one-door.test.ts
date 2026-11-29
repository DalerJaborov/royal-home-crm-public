import { describe, expect, it } from "vitest";
import { readdirSync, readFileSync, statSync } from "node:fs";
import path from "node:path";

/**
 * СТОРОЖ «ОДНА ДВЕРЬ УВОЛЬНЕНИЯ» (director-control, этап 4, 29.11.2026). Отключить учётку сотрудника
 * (`isActive: false` в записи Agent) можно только в lib/staffAdmin.ts: там каждое отключение идёт в
 * finishAccountDeactivation → revokeStaffAccess (все доступы гаснут сразу). Запись мимо — уволенный
 * остался бы в группах, с сессиями и пушами, и ни одна проверка этого бы не увидела.
 */

const SRC = path.resolve(import.meta.dirname, "../src");
const ALLOWED = new Set(["lib/staffAdmin.ts"]);

function walk(dir: string, out: string[] = []): string[] {
  for (const name of readdirSync(dir)) {
    if (name === "generated" || name === "node_modules") continue;
    const full = path.join(dir, name);
    if (statSync(full).isDirectory()) walk(full, out);
    else if (name.endsWith(".ts")) out.push(full);
  }
  return out;
}

/** Места, где запись в Agent ставит isActive=false (окно 400 знаков от вызова до поля). */
export function deactivationWrites(source: string): number {
  const re = /\b(?:agent|tx\.agent|prisma\.agent)\.(?:update|updateMany|upsert)\(\{[\s\S]{0,400}?(?:data|update):\s*\{[^}]*isActive:\s*false/g;
  return [...source.matchAll(re)].length;
}

describe("отключение сотрудника — одна дверь", () => {
  it("сторож видит запись (иначе он ничего не сторожит)", () => {
    expect(deactivationWrites(`await prisma.agent.update({ where: { id }, data: { isActive: false } });`)).toBe(1);
    expect(deactivationWrites(readFileSync(path.join(SRC, "lib/staffAdmin.ts"), "utf8"))).toBeGreaterThan(0);
  });

  it("isActive=false пишется в Agent только в lib/staffAdmin.ts", () => {
    const offenders = walk(SRC)
      .map((file) => ({ rel: path.relative(SRC, file).replaceAll("\\", "/"), text: readFileSync(file, "utf8") }))
      .filter((f) => !ALLOWED.has(f.rel))
      // Считается только запись (data/update), условие where: { isActive: false } — не отключение.
      .filter((f) => deactivationWrites(f.text) > 0)
      .map((f) => f.rel);
    expect(offenders).toEqual([]);
  });
});
