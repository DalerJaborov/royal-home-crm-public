import { describe, expect, it } from "vitest";
import { prisma } from "../src/db.js";
import { Prisma } from "../src/generated/prisma/client.js";
import { findPhoneOwners, hasSearchableTail, phoneTail } from "../src/lib/clientPhones.js";
import { phoneTakenElsewhere } from "../src/lib/clientPhoneCapture.js";
import { crmContactTails } from "../src/lib/crmContactPhones.js";

/**
 * ПОИСК ХОЗЯИНА НОМЕРА ИДЁТ ПО ИНДЕКСУ (26.12.2026, миграция 20261226091000_client_phone_tails). Он стоит на пути
 * живого звонка дважды и раньше перебирал всех клиентов. Проверяется настоящий запрос двери, а не его копия.
 */
const ROWS = 20_000;
const rollback = new Error("откат учебных строк");

/** Текст и параметры запроса, который шлёт функция. */
async function sqlOf(run: (db: never) => Promise<unknown>): Promise<Prisma.Sql> {
  let sql: Prisma.Sql | null = null;
  const db = { $queryRaw: async (strings: TemplateStringsArray, ...values: unknown[]) => { sql ??= Prisma.sql(strings, ...values); return []; }, agent: { findMany: async () => [] } };
  await run(db as never);
  return sql!;
}

describe("индекс номеров клиента", () => {
  it("на большой базе запасной номер находится по индексу, без перебора", async () => {
    const run = Date.now();
    await prisma.$transaction(async (tx) => {
      await tx.$executeRaw`
        INSERT INTO "Client" ("id", "fullName", "phone", "extraPhones", "source", "updatedAt")
        SELECT ${`tails-${run}-`} || n, 'Учебный', '+99210' || lpad(n::text, 7, '0'), ARRAY['+99211' || lpad(n::text, 7, '0')], 'PHONE_CALL', now()
        FROM generate_series(1, ${ROWS}::int) AS n`;
      await tx.$executeRaw`ANALYZE "Client"`;
      const wanted = "992 11 000 77 77";
      const found = await findPhoneOwners([wanted], { db: tx });
      expect(found.map((o) => [o.id, o.matchedIn])).toEqual([[`tails-${run}-7777`, "extra"]]);
      for (const sql of [
        await sqlOf((db) => findPhoneOwners([wanted], { db })),
        await sqlOf((db) => findPhoneOwners([wanted, "+992110000001"], { includeDeleted: true, exceptClientId: "x", db })),
        await sqlOf((db) => phoneTakenElsewhere(db, "x", "992110007777")),
      ]) {
        const plan = JSON.stringify(await tx.$queryRaw`EXPLAIN (ANALYZE, FORMAT JSON) ${sql}`);
        expect(plan).toContain("Client_phone_tails_idx");
        expect(plan).not.toContain("Seq Scan");
      }
      throw rollback;
    }, { timeout: 55_000 }).catch((err: unknown) => { if (err !== rollback) throw err; });
  });

  it("правило в базе — то же, что phoneTail: любая запись номера, запасные и WhatsApp, обрывки не в счёт", async () => {
    const samples = ["+992 90 000-11-22", "900001122", "(992) 900.001.122", "12345678", "", "00992900001122", "+7 916 000 11 22"];
    for (const [phone, whatsapp, extra] of [
      [samples[0], samples[6], [samples[2], samples[3]]],
      [samples[3], null, null],
      [samples[4], samples[1], []],
      [samples[5], samples[3], [samples[6], samples[4]]],
    ] as [string, string | null, string[] | null][]) {
      const [row] = await prisma.$queryRaw<{ tails: string[] }[]>`SELECT client_phone_tails(${phone}, ${whatsapp}, ${extra}::text[]) AS tails`;
      expect(row.tails).toEqual([phone, whatsapp, ...(extra ?? [])].filter((p): p is string => !!p && hasSearchableTail(p)).map(phoneTail));
    }
  });

  it("закрытие номеров площадки видит главный, WhatsApp и запасной номер", async () => {
    const tail = `${Date.now()}`.slice(-7);
    const client = await prisma.client.create({ data: { fullName: `Площадка ${tail}`, phone: `+99290${tail}`, whatsappPhone: `99291${tail}`, extraPhones: [`92 ${tail}`], source: "PHONE_CALL" } });
    try {
      expect([...(await crmContactTails([`90${tail}`, `+99291${tail}`, `92${tail}`, `93${tail}`]))].sort()).toEqual([`90${tail}`, `91${tail}`, `92${tail}`]);
    } finally {
      await prisma.client.delete({ where: { id: client.id } });
    }
  });
});
