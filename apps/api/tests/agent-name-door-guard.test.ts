import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";

/**
 * ИМЯ СОТРУДНИКА — ТОЛЬКО ЧЕРЕЗ ДВЕРЬ lib/agentNameLookup.ts (ревью 22.12.2026). Разбор звонков, сводки по показам,
 * баллы и стажёры искали сотрудника через `fullName contains` + findFirst: «Маруф» не находил «Маъруфа», а при двух
 * однофамильцах молча бралась любая карточка (чужие разборы звонков не тому человеку).
 */
const { prisma } = await import("../src/db.js");
const { getCallCoachingTool } = await import("../src/ai/assistant/tools/shabnamBrainTools.js");
const { traineeProgressTool } = await import("../src/ai/assistant/tools/traineeTools.js");

const run = String(Date.now()).slice(-6);
const ids: string[] = [];
const phone = () => `+992${Math.floor(Math.random() * 900_000_000) + 100_000_000}`;
const actor = (id: string, role: string, permissions: string[] = []) =>
  ({ id, role, surface: "telegram-private", permissions: new Set(permissions), canViewAllClients: true } as never);
let director = "";

beforeAll(async () => {
  for (const [fullName, role] of [
    [`Маъруфзода${run} Маъруф`, "AGENT"],
    [`Сафарова${run} Дилноза`, "AGENT"],
    [`Сафарова${run} Мехрноза`, "AGENT"],
    [`Директор двери ${run}`, "DIRECTOR"],
  ] as const) {
    const a = await prisma.agent.create({ data: { fullName, phone: phone(), role, passwordHash: "x" } });
    ids.push(a.id);
    if (role === "DIRECTOR") director = a.id;
  }
});
afterAll(async () => {
  await prisma.agent.deleteMany({ where: { id: { in: ids } } });
});

describe("имя сотрудника в инструментах помощницы", () => {
  it("«Маруф» без ъ находит Маъруфа (разбор звонков и стажёры)", async () => {
    const calls = (await getCallCoachingTool.run({ days: 1, agent: `Маруфзода${run}` }, { actor: actor(director, "DIRECTOR", ["calls.transcripts"]) })) as { error?: string; scope?: string };
    expect(calls.error).toBeUndefined();
    expect(calls.scope).toContain(`Маъруфзода${run}`);
    const trainee = (await traineeProgressTool.run({ name: `Маруфзода${run}` }, { actor: actor(director, "DIRECTOR") })) as { error?: string };
    expect(trainee.error).toBeUndefined();
  });

  it("две однофамилицы: не выбирается любая, человека просят уточнить", async () => {
    const calls = (await getCallCoachingTool.run({ days: 1, agent: `Сафарова${run}` }, { actor: actor(director, "DIRECTOR", ["calls.transcripts"]) })) as { error?: string; options?: string[] };
    expect(calls.error).toBeTruthy();
    expect(calls.options?.length).toBe(2);
    const trainee = (await traineeProgressTool.run({ name: `Сафарова${run}` }, { actor: actor(director, "DIRECTOR") })) as { error?: string; options?: string[] };
    expect(trainee.options?.length).toBe(2);
  });

  it("сторож: в ai и telegram нет поиска сотрудника через fullName contains мимо двери", () => {
    const root = join(import.meta.dirname, "..", "src");
    const bad: string[] = [];
    const walk = (dir: string) => {
      for (const name of readdirSync(dir)) {
        const full = join(dir, name);
        if (statSync(full).isDirectory()) walk(full);
        else if (full.endsWith(".ts") && /\.agent\.find\w+\(\s*\{[^}]*fullName:\s*\{\s*contains/s.test(readFileSync(full, "utf8"))) bad.push(full);
      }
    };
    walk(join(root, "ai"));
    walk(join(root, "telegram"));
    expect(bad).toEqual([]);
  });
});
