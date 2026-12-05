import { ROLE_LABELS, type Role } from "@royal-home/shared";
import { prisma } from "../db.js";
import { AssistantActionError } from "./assistantActions.js";
import { maskStaffPhone } from "../ai/assistant/tools/staffPrivacy.js";

/**
 * ТЁЗКИ В КОМАНДЕ (06.12.2026). «Отключи Фируза» при двух Фирузах — не повод угадывать: поиск по
 * имени находит точное совпадение и молча берёт его, хотя имели в виду другого. Перед опасной
 * карточкой код смотрит собственные слова человека: назвал ли он роль или фамилию именно того,
 * на кого карточка. Не назвал — вопрос с обоими вариантами, карточки нет.
 */
interface Person { id: string; fullName: string; role: string; phone: string }

const normalize = (text: string) => text.toLocaleLowerCase("ru").replace(/ё/g, "е").replace(/\s+/g, " ").trim();
const firstName = (fullName: string) => normalize(fullName).split(" ")[0] ?? "";

// \w и \b по кириллице не работают: границы — через \p{L}.
const word = (body: string) => new RegExp(`(?<!\\p{L})(?:${body})(?!\\p{L})`, "u");
const ROLE_WORDS: Partial<Record<Role, RegExp>> = {
  HEAD_OF_SALES: word("роп(?:а|у|ом|е|ро)?|руководител\\p{L}* отдела продаж|сардори фурӯш\\p{L}*"),
  AGENT: word("агент(?:а|у|ом|е|ро)?|ри[еэ]лтор(?:а|у|ом|е|ро)?"),
  DIRECTOR: word("директор(?:а|у|ом|е|ро)?"),
  ADMIN: word("админ\\p{L}*"),
  MANAGER: word("менеджер\\p{L}*"),
  MARKETING: word("маркет\\p{L}*"),
  EDITOR: word("монтаж\\p{L}*"),
  SECURITY: word("безопасн\\p{L}*|амният\\p{L}*"),
  SHAREHOLDER: word("акционер\\p{L}*|саҳмдор\\p{L}*"),
};

/** Роли, названные человеком. «Не РОП, а агент» — РОП не назван. */
export function rolesSaid(text: string): Set<string> {
  const said = normalize(text).replace(/(?<!\p{L})не\s+\p{L}+/gu, " ");
  return new Set(Object.entries(ROLE_WORDS).filter(([, re]) => re.test(said)).map(([role]) => role));
}

/** Названа фамилия (или отчество), которой нет ни у одного тёзки, — с любым падежным окончанием. */
function surnameSaid(text: string, target: Person, others: Person[]): boolean {
  const said = normalize(text);
  const theirs = new Set(others.flatMap((p) => normalize(p.fullName).split(" ")));
  return normalize(target.fullName).split(" ").slice(1)
    .filter((token) => token.length >= 3 && !theirs.has(token) && !Object.values(ROLE_WORDS).some((re) => re.test(token)))
    .some((token) => said.includes(token.slice(0, Math.max(3, token.length - 1))));
}

const labelOf = (p: Person) => `${p.fullName} (${ROLE_LABELS[p.role as Role] ?? p.role})`;

async function loadWithNamesakes(targetId: string): Promise<{ target: Person; others: Person[] } | null> {
  const select = { id: true, fullName: true, role: true, phone: true } as const;
  const target = await prisma.agent.findUnique({ where: { id: targetId }, select });
  if (!target) return null;
  const first = firstName(target.fullName);
  const rows = await prisma.agent.findMany({
    where: { isActive: true, id: { not: targetId }, fullName: { startsWith: target.fullName.trim().split(/\s+/)[0] ?? "", mode: "insensitive" } },
    select, take: 20,
  });
  return { target, others: rows.filter((row) => firstName(row.fullName) === first) };
}

function ask(target: Person, others: Person[]): never {
  const all = [target, ...others];
  const labels = all.map(labelOf);
  const distinct = new Set(labels).size === labels.length;
  const candidates = all.map((p, i) => (distinct ? labels[i]! : `${labels[i]}, тел. ${maskStaffPhone(p.phone)}`));
  throw new AssistantActionError(409, "ASK", `Кого именно: ${candidates.join(" или ")}? Назовите роль или фамилию.`, { candidates });
}

/**
 * Перед опасной карточкой по сотруднику (сообщение, права, отключение). Нет собственных слов человека
 * (CRM, повторный показ) или различить нечем (то же имя и та же роль) — не мешаем.
 */
export async function assertNamesakeClear(targetId: string, said: string | undefined): Promise<void> {
  if (!said) return;
  const found = await loadWithNamesakes(targetId);
  if (!found || found.others.length === 0) return;
  const { target, others } = found;
  if (surnameSaid(said, target, others)) return;
  if (others.every((p) => p.role === target.role)) return;
  if (rolesSaid(said).has(target.role)) return;
  ask(target, others);
}

/** Смена роли: у тёзки эта роль уже есть, а кого меняем — не сказано. */
export async function assertNamesakeRoleChange(targetId: string, newRole: string, said: string | undefined): Promise<void> {
  if (!said) return;
  const found = await loadWithNamesakes(targetId);
  if (!found) return;
  const { target, others } = found;
  if (!others.some((p) => p.role === newRole)) return;
  if (surnameSaid(said, target, others) || rolesSaid(said).has(target.role)) return;
  ask(target, others);
}
