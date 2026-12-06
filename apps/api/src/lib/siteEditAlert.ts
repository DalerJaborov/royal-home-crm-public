import { prisma } from "../db.js";
import { sendPushToAgents } from "../push.js";
import { createNotifications } from "./notifications.js";

/**
 * Директору — уведомление о правке с сайта (06.12.2026, решение владельца: «всё только через CRM,
 * если что-то надо — уведомление директору, он сам решит»).
 *
 * Экран решения «принять / отклонить» — `/site-changes` (без пункта меню и вкладки). Уведомление
 * лежит в обычной ленте и приходит пушем; один tag на объект и вид правки схлопывает повторы
 * (createNotifications → upsertByTag), а не плодит строку на каждую правку сайта.
 * Сбой уведомления не должен ронять вебхук сайта: правка уже записана.
 */
export type SiteEditAlertAction = "CREATED" | "UPDATED" | "DELETED";

const TITLES: Record<SiteEditAlertAction, string> = {
  CREATED: "Сайт: новый объект ждёт решения",
  UPDATED: "Сайт: объект изменён",
  DELETED: "Сайт: объект удалён или снят",
};

export const SITE_EDIT_ALERT_ROLES = ["DIRECTOR", "ADMIN"] as const;

export async function notifyDirectorsOfSiteEdit(propertyId: string, action: SiteEditAlertAction): Promise<void> {
  try {
    const [property, directors] = await Promise.all([
      prisma.property.findUnique({ where: { id: propertyId }, select: { shortId: true } }),
      prisma.agent.findMany({ where: { role: { in: [...SITE_EDIT_ALERT_ROLES] }, isActive: true }, select: { id: true } }),
    ]);
    const directorIds = directors.map((d) => d.id);
    if (!property || directorIds.length === 0) return;
    const label = `ОБ-${String(property.shortId).padStart(6, "0")}`;
    const payload = {
      kind: "oversight" as const,
      title: TITLES[action],
      body: `${label}. Откройте, чтобы принять или отклонить правку.`,
      url: "/site-changes",
      tag: `site-edit-${propertyId}-${action}`,
    };
    await createNotifications(directorIds, payload);
    void sendPushToAgents(directorIds, payload).catch((err) => console.error("[site-edit] push:", err));
  } catch (err) {
    console.error("[site-edit] уведомление директору:", err instanceof Error ? err.message : err);
  }
}
