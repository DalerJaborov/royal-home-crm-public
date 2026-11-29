/**
 * ССЫЛКА В АКАДЕМИЮ ROYAL HOME (29.11.2026): одна прямая ссылка на всю Академию (оба курса, все уроки, два языка).
 * Открывает Mini App бота Академии на главной; кто не приглашён, видит «Подать заявку». Ссылка ничего не даёт сверх
 * прав: открыть ли урок, решает сама Академия. Помощница Шабнам присылает именно её, а не видео по очереди.
 * Адрес бота не секрет: значение по умолчанию ниже, свой задаётся переменной ACADEMY_BOT_USERNAME на сервере.
 */
export const ACADEMY_BOT_DEFAULT = "royalhomeacademy_bot";

/** Имя бота: `@name`, `t.me/name` или `name` (5-32 знака A-Z a-z 0-9 _); иначе безопасное по умолчанию. */
export function normalizeAcademyBot(raw: unknown): string {
  if (typeof raw !== "string") return ACADEMY_BOT_DEFAULT;
  const name = raw.trim().replace(/^https?:\/\/t\.me\//i, "").replace(/^@/, "").split(/[/?#]/)[0] ?? "";
  return /^[A-Za-z][A-Za-z0-9_]{4,31}$/.test(name) ? name : ACADEMY_BOT_DEFAULT;
}

/** https://t.me/<бот>?startapp=home */
export function academyHomeLink(bot?: unknown): string {
  return `https://t.me/${normalizeAcademyBot(bot)}?startapp=home`;
}

/** Короткая подпись к ссылке: русский на «вы», таджикский на «шумо»; без тире и без слова «лид». */
export function academyInviteText(lang: "ru" | "tj"): string {
  return lang === "tj"
    ? "Академияи Royal Home: ҳамаи курсҳо ва дарсҳо дар як ҷой. Тугмаро пахш кунед ва тамошо кунед"
    : "Академия Royal Home: все курсы и уроки в одном месте. Откройте ссылку и смотрите";
}
