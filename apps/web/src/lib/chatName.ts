/**
 * Название чата на экране (владелец 24.12.2026). Название считает сервер одной дверью (apps/api/src/lib/chatTitle.ts):
 * имя, иначе «Ищет 2к · Сино», иначе номер WhatsApp по праву или «Instagram, 24 дек», и приходит всегда. Пусто
 * бывает только у ответа старого сервера во время выкладки: тогда нейтральное «Чат», а не «Без имени».
 */
export function chatName(c: { name?: string | null }): string {
  return c.name?.trim() || "Чат";
}

/**
 * Кружок чата — одно правило на список, шапку переписки и «Сведения» (24.12.2026): в списке было «2к», а в шапке того же
 * чата «П3» (буквы подписи «Продаёт 3к»), у безымянных «I2» («Instagram, 24 дек») и «+» (номер). Есть имя — буквы имени
 * (RhAvatar считает их сам); нет имени, но есть метка интереса — она; иначе — нейтральный значок человека.
 */
export function chatAvatar(c: { name?: string | null; unnamed?: boolean; interest?: { badge: string | null } | null }): { label: string | undefined; icon: boolean } {
  if (!c.unnamed && c.name?.trim()) return { label: undefined, icon: false };
  const badge = c.unnamed ? c.interest?.badge?.trim() : undefined;
  return badge ? { label: badge, icon: false } : { label: undefined, icon: true };
}
