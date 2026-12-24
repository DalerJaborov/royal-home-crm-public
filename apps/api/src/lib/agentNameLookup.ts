import { foldTajikLetters, phoneDigits, staffNationalNumber } from "@royal-home/shared";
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

/**
 * СОТРУДНИК ПО НОМЕРУ ТЕЛЕФОНА (24.12.2026, директор: «добавь сотрудника 00…/короткий номер в Академию» — Шабнам
 * ответила, что сотрудника с таким номером нет, хотя карточка была: поиск знал только имена).
 *
 * Номер разбирается тем же правилом, что при заведении (shared `staffNationalNumber`: +992, 992, 0, 00992, +992 0…,
 * девять цифр); 7-8 цифр — хвост номера (так номер часто диктуют без кода оператора). Тот же отказ выбирать за
 * человека, что у имени: несколько подходящих — список. Учётки «удалён» не находятся никогда.
 */
export const STAFF_PHONE_TAIL_MIN = 7;

/** Похож ли запрос на номер: только цифры и знаки записи номера, цифр не меньше STAFF_PHONE_TAIL_MIN. */
export function looksLikeStaffPhone(raw: string): boolean {
  const text = raw.trim();
  return /^[+\d\s()\-.]+$/.test(text) && phoneDigits(text).length >= STAFF_PHONE_TAIL_MIN;
}

export async function findStaffByPhone(raw: string, opts: { includeInactive?: boolean } = {}): Promise<AgentNameMatch> {
  if (!looksLikeStaffPhone(raw)) return { kind: "none" };
  const wanted = staffNationalNumber(raw);
  const digits = phoneDigits(raw);
  // Хвост — только 7-8 цифр: длиннее без разбора — это опечатка в полном номере, не хвост.
  const tail = !wanted && digits.length <= 8 ? digits : null;
  if (!wanted && !tail) return { kind: "none" };
  const staff = await prisma.agent.findMany({
    where: opts.includeInactive ? { NOT: { phone: { contains: "-deleted:" } } } : { isActive: true, NOT: { phone: { contains: "-deleted:" } } },
    select: { id: true, fullName: true, phone: true },
    orderBy: { fullName: "asc" },
  });
  const rows = staff.filter((row) => {
    const national = staffNationalNumber(row.phone) ?? phoneDigits(row.phone);
    return wanted ? national === wanted : national.endsWith(tail!);
  });
  if (rows.length === 0) return { kind: "none" };
  const pick = (r: { id: string; fullName: string }) => ({ id: r.id, fullName: r.fullName });
  if (rows.length === 1) return { kind: "one", agent: pick(rows[0]!) };
  return { kind: "many", candidates: rows.slice(0, MAX_CANDIDATES).map(pick) };
}

