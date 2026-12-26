/**
 * СТОЛКНОВЕНИЕ ТРАНЗАКЦИЙ, КОТОРОЕ НАДО ПОВТОРИТЬ (24.12.2026).
 *
 * Обычный запрос Prisma отдаёт его кодом P2034, а сырой (`$queryRaw … FOR UPDATE`) — P2010 с кодом Postgres в тексте:
 * 40001 (сериализация) или 40P01 (взаимная блокировка). Повтор, который ждал только P2034, на сыром замке отвечал 500.
 */
/**
 * ТРАНЗАКЦИЯ НЕ УЛОЖИЛАСЬ В СВОЙ СРОК (26.12.2026): не дождалась соединения из пула или строки, которую держит другая
 * запись. Prisma отдаёт это кодом P2028 и всё откатывает, поэтому повтор ничего не задваивает.
 */
export function isTransactionTimeout(err: unknown): boolean {
  return typeof err === "object" && !!err && "code" in err && err.code === "P2028";
}

export function isTransactionConflict(err: unknown): boolean {
  if (typeof err !== "object" || !err || !("code" in err)) return false;
  if (err.code === "P2034") return true;
  return err.code === "P2010" && "message" in err && /\b(?:40001|40P01)\b/.test(String(err.message));
}
