import { prisma, type TxClient } from "../../src/db.js";

/**
 * Держит строки таблицы под замком, пока тест не отпустит, — чтобы гонка двух запросов воспроизводилась всегда, а не
 * «если повезёт». `release(write)` сначала делает параллельную запись в той же транзакции, потом фиксирует её.
 */
export async function holdRows(table: "Client" | "Property", ids: string[]) {
  let open!: (write: (tx: TxClient) => Promise<unknown>) => void;
  const gate = new Promise<(tx: TxClient) => Promise<unknown>>((resolve) => { open = resolve; });
  let locked!: () => void;
  const ready = new Promise<void>((resolve) => { locked = resolve; });
  const done = prisma.$transaction(async (tx) => {
    if (table === "Client") await tx.$queryRaw`SELECT "id" FROM "Client" WHERE "id" = ANY(${ids}) FOR UPDATE`;
    else await tx.$queryRaw`SELECT "id" FROM "Property" WHERE "id" = ANY(${ids}) FOR UPDATE`;
    locked();
    await (await gate)(tx);
  }, { timeout: 30_000 });
  void done.catch(() => undefined);
  await Promise.race([ready, done]);
  return {
    release: async (write: (tx: TxClient) => Promise<unknown> = async () => undefined) => {
      open(write);
      await done;
    },
  };
}

/** Ждёт, пока `count` запросов этой базы встанут на замке (не дождался — просто идёт дальше: старый код замка не ждёт). */
export async function waitBlocked(count: number, ms = 4000): Promise<number> {
  const until = Date.now() + ms;
  for (;;) {
    const [row] = await prisma.$queryRaw<{ n: number }[]>`
      SELECT count(*)::int AS n FROM pg_stat_activity WHERE datname = current_database() AND wait_event_type = 'Lock'`;
    if (row.n >= count || Date.now() > until) return row.n;
    await new Promise((resolve) => setTimeout(resolve, 40));
  }
}
