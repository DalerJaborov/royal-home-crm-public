import { afterAll, beforeAll, describe, expect, it } from "vitest";

/**
 * ИМЯ КОЛЛЕГИ БЕЗ ТАДЖИКСКИХ БУКВ (охота за ошибками 22.12.2026). В чате пишут «Маруф» и «Шахноза»,
 * а в карточке сотрудника «Маъруф» и «Шаҳноза»: поиск по contains в базе не находил никого, и
 * помощница отвечала «такого сотрудника нет». Правило выбора прежнее: несколько — переспросить.
 */
const { prisma } = await import("../src/db.js");
const { findActiveAgentByName, findStaffByName } = await import("../src/lib/agentNameLookup.js");

const run = String(Date.now()).slice(-6);
const ids: string[] = [];
const phone = () => `+992${Math.floor(Math.random() * 900_000_000) + 100_000_000}`;
const names = {
  maruf: `Маъруфзода${run} Маъруф`,
  shahnoza: `Шаҳнозаева${run} Шаҳноза`,
  shahnoza2: `Шахнозаева${run} Дилноза`,
  jamshed: `Ҷамшедов${run} Ҷамшед`,
};

beforeAll(async () => {
  for (const fullName of Object.values(names)) {
    ids.push((await prisma.agent.create({ data: { fullName, phone: phone(), role: "AGENT", passwordHash: "x" } })).id);
  }
});

afterAll(async () => {
  await prisma.agent.deleteMany({ where: { id: { in: ids } } });
});

describe("поиск сотрудника по имени, как его набирают", () => {
  it("без ъ и без таджикских букв — находится один", async () => {
    expect(await findActiveAgentByName(`Маруфзода${run}`)).toMatchObject({ kind: "one", agent: { fullName: names.maruf } });
    expect(await findActiveAgentByName(`Шахнозаева${run} Шахноза`)).toMatchObject({ kind: "one", agent: { fullName: names.shahnoza } });
    expect(await findActiveAgentByName(`Джамшедов${run}`)).toMatchObject({ kind: "one", agent: { fullName: names.jamshed } });
    expect(await findStaffByName(`маъруфзода${run} маъруф`)).toMatchObject({ kind: "one", agent: { fullName: names.maruf } });
  });

  it("несколько подходят — переспросить, а не выбрать", async () => {
    const both = await findActiveAgentByName(`Шахнозаева${run}`);
    expect(both.kind).toBe("many");
    expect(both.kind === "many" ? both.candidates.map((c) => c.fullName).sort() : []).toEqual([names.shahnoza2, names.shahnoza].sort());
    expect(await findActiveAgentByName(`Нетакого${run}`)).toEqual({ kind: "none" });
  });

  it("отключённого не находит без includeInactive", async () => {
    await prisma.agent.update({ where: { id: ids[3] }, data: { isActive: false } });
    expect(await findActiveAgentByName(`Джамшедов${run}`)).toEqual({ kind: "none" });
    expect(await findStaffByName(`Джамшедов${run}`, { includeInactive: true })).toMatchObject({ kind: "one" });
  });
});
