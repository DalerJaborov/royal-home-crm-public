import { foldTajikLetters } from "@royal-home/shared";
import { prisma } from "../db.js";

/**
 * СОТРУДНИК ПО ИМЕНИ, КАК ЕГО НАЗЫВАЕТ ЧЕЛОВЕК В ЧАТЕ (31.10.2026, ИИ-помощник П3).
 *
 * «Передай Сайфуллоеву», «клиенты агента Нозы» — модель знает только слова, а
 * запись идёт по id. Правило одно: выбирать за человека НЕЛЬЗЯ. Ровно один
 * подходящий активный сотрудник — он; ни одного или несколько — отказ со списком
 * кандидатов, пусть человек уточнит. Полное совпадение имени (без учёта регистра
 * и лишних пробелов) сильнее частичного: «Иванов Иван» не путается с
 * «Иванов Иван Петрович».
 *
 * Только активные (`isActive`): уволенному ничего не назначают и его не ищут.
 * Замороженные (отпуск) находятся — пусть отказ скажет причину словами
 * `checkManualAssignTarget`, а не «не найден».
 */
export type AgentNameMatch =
  | { kind: "one"; agent: { id: string; fullName: string } }
  | { kind: "none" }
  | { kind: "many"; candidates: { id: string; fullName: string }[] };

const MAX_CANDIDATES = 6;
const normalize = (text: string) => text.toLocaleLowerCase("ru").replace(/ё/g, "е").replace(/\s+/g, " ").trim();
/**
 * Имя так, как его набирают (охота 22.12.2026): «Маруф» — это «Маъруф», «Шахноза» — «Шаҳноза».
 * Таджикские буквы к русским близнецам (общая свёртка shared/geoText.ts), твёрдый и мягкий знак
 * выпадают — их в чате пропускают. Сравнение в памяти: сотрудников десятки, не тысячи.
 */
const foldName = (text: string) => foldTajikLetters(normalize(text).normalize("NFC")).replace(/[ъь]/g, "");

export async function findActiveAgentByName(rawName: string): Promise<AgentNameMatch> {
  return findStaffByName(rawName);
}

/**
 * То же правило поиска, но для управления сотрудниками (помощница, 10.11.2026):
 * `includeInactive` находит и отключённых — их включают обратно или удаляют.
 * Учётки «удалён, история сохранена» (телефон с меткой -deleted:) не находятся никогда.
 */
export async function findStaffByName(rawName: string, opts: { includeInactive?: boolean } = {}): Promise<AgentNameMatch> {
  const name = rawName.replace(/\s+/g, " ").trim();
  if (name.length < 2) return { kind: "none" };
  const tokens = name.split(" ").filter((t) => t.length >= 2).slice(0, 4);
  if (tokens.length === 0) return { kind: "none" };
  const folded = tokens.map(foldName).filter(Boolean);
  const staff = await prisma.agent.findMany({
    where: opts.includeInactive ? { NOT: { phone: { contains: "-deleted:" } } } : { isActive: true },
    select: { id: true, fullName: true },
    orderBy: { fullName: "asc" },
  });
  const rows = staff.filter((row) => {
    const full = foldName(row.fullName);
    return folded.every((token) => full.includes(token));
  });
  if (rows.length === 0) return { kind: "none" };
  const exact = rows.filter((row) => foldName(row.fullName) === foldName(name));
  if (exact.length === 1) return { kind: "one", agent: exact[0] };
  if (rows.length === 1) return { kind: "one", agent: rows[0] };
  return { kind: "many", candidates: rows.slice(0, MAX_CANDIDATES) };
}
