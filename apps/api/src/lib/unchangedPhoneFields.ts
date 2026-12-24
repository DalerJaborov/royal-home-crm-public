/**
 * НЕИЗМЕНЁННЫЙ НОМЕР НЕ ПРОВЕРЯЕТСЯ ЗАНОВО (24.12.2026). С этого дня длина номера проверяется строже (у таджикского
 * ровно девять цифр после +992). Старая карточка или объект с номером, записанным раньше по старому правилу, иначе
 * не сохранились бы вовсе — даже правка цены упиралась бы в отказ по номеру, которого никто не трогал. Сайт такие поля
 * не шлёт; это та же защита на сервере для любого клиента API: поле, равное сохранённому, убирается из тела до проверки.
 */
const same = (a: unknown, b: unknown): boolean => {
  if (Array.isArray(a) && Array.isArray(b)) {
    const norm = (list: unknown[]) => list.map((x) => String(x ?? "").trim()).filter(Boolean).join("|");
    return norm(a) === norm(b);
  }
  return typeof a === "string" && typeof b === "string" && a.trim() === b.trim();
};

export function dropUnchangedPhoneFields<T>(body: T, stored: Record<string, unknown> | null | undefined, fields: readonly string[]): T {
  if (!stored || !body || typeof body !== "object" || Array.isArray(body)) return body;
  const copy = { ...(body as Record<string, unknown>) };
  for (const field of fields) if (field in copy && same(copy[field], stored[field])) delete copy[field];
  return copy as T;
}
