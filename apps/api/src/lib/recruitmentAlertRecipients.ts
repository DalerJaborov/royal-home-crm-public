import { RECRUITMENT_CONTACT } from "@royal-home/shared";
import { prisma, type TxClient } from "../db.js";
import { findAgentsWithPermission } from "./recipients.js";
import { logSystemError } from "./systemError.js";

/**
 * КОМУ УХОДЯТ УВЕДОМЛЕНИЯ О КАНДИДАТАХ (владелец 16.12.2026: «пусть уведомление о
 * кандидате приходит лично Баходуру»).
 *
 * Получатель — тот, чьё имя бот называет кандидатам (`RECRUITMENT_CONTACT.name`):
 * поменяли контакт там — уведомления сами пошли новому человеку. Ищем ДЕЙСТВУЮЩИХ
 * сотрудников, у которых имя (первое слово) совпадает; в базе два «Баходура», но
 * действующий один (директор), второй отключён. Если действующих с таким именем
 * несколько — берём директора, если он один. Не нашли однозначно — не угадываем:
 * пустой список, и вызывающий шлёт прежнему кругу `vacancies.view`, а в журнал
 * ошибок ложится запись (сигнал о кандидате не теряется).
 */
export async function recruitmentContactAgentIds(db: Pick<TxClient, "agent"> = prisma): Promise<string[]> {
  const name = RECRUITMENT_CONTACT.name.trim().toLowerCase();
  const active = await db.agent.findMany({ where: { isActive: true }, select: { id: true, fullName: true, role: true } });
  const matched = active.filter(agent => (agent.fullName ?? "").trim().toLowerCase().split(/\s+/u)[0] === name);
  if (matched.length === 1) return [matched[0].id];
  const directors = matched.filter(agent => agent.role === "DIRECTOR");
  if (directors.length === 1) return [directors[0].id];
  void logSystemError("api", `Уведомление о кандидате: действующий сотрудник «${RECRUITMENT_CONTACT.name}» не найден однозначно (найдено ${matched.length}) — ушло всем, кто видит вакансии`,
    { dedupKey: "recruitment-contact-recipient-ambiguous" });
  return [];
}

/** Для прямой отправки (вне очереди): лично контакт, иначе круг vacancies.view. */
export async function recruitmentAlertRecipients(): Promise<string[]> {
  const personal = await recruitmentContactAgentIds();
  return personal.length ? personal : findAgentsWithPermission("vacancies.view");
}
