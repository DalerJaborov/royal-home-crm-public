/** Наибольший дневной предел расходов на ИИ, который принимает сервер (routes/settings.ts). */
export const AI_DAILY_CAP_MAX_USD = 100_000;

/**
 * Поле «Дневной предел расходов на ИИ» → значение для PATCH /settings.
 * Пусто и 0 — «без предела» (null, как было до появления поля на экране);
 * запятая как десятичный знак допускается. undefined — ввод неверный, сохранять нечего.
 */
export function aiDailyCapFromInput(raw: string): number | null | undefined {
  const trimmed = raw.trim().replace(",", ".");
  if (trimmed === "") return null;
  const value = Number(trimmed);
  if (!Number.isFinite(value) || value < 0 || value > AI_DAILY_CAP_MAX_USD) return undefined;
  return value > 0 ? value : null;
}
