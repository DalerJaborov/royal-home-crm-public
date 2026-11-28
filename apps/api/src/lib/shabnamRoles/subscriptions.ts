import {
  SHABNAM_SUBSCRIPTION_LABELS, SHABNAM_SUBSCRIPTION_TOPICS, shabnamTopicAllowed, shabnamTopicDefault,
  type ShabnamSubscriptionTopic,
} from "@royal-home/shared";
import { prisma } from "../../db.js";

/**
 * ПОДПИСКИ НА МАТЕРИАЛЫ ШАБНАМ — ОДНА ДВЕРЬ (28.11.2026). «Присылай мне каждый день итог», «больше не присылай»,
 * «что я получаю?». Строки нет — умолчание роли (packages/shared/src/shabnamRoles.ts). Отключение ВИДА уведомлений
 * («🔕 Не присылать такое», Agent.pushMuted) — отдельная дверь и действует поверх: sendStaffNotice его уважает сам.
 */

export function isShabnamTopic(v: unknown): v is ShabnamSubscriptionTopic {
  return typeof v === "string" && (SHABNAM_SUBSCRIPTION_TOPICS as readonly string[]).includes(v);
}

/** Подписан ли человек на тему: его слово, иначе умолчание роли; тема не по роли — нет. */
export async function isSubscribed(agentId: string, role: string, topic: ShabnamSubscriptionTopic): Promise<boolean> {
  if (!shabnamTopicAllowed(topic, role)) return false;
  const row = await prisma.shabnamSubscription.findUnique({ where: { agentId_topic: { agentId, topic } } });
  return row ? row.enabled : shabnamTopicDefault(topic, role);
}

/** Кто из активных сотрудников с Telegram подписан на тему — одним запросом, без N+1. */
export async function subscribersOf(topic: ShabnamSubscriptionTopic): Promise<Array<{ id: string; role: string; fullName: string }>> {
  const agents = await prisma.agent.findMany({
    where: { isActive: true, telegramChatId: { not: null } },
    select: { id: true, role: true, fullName: true, shabnamSubscriptions: { where: { topic }, select: { enabled: true } } },
    take: 500,
  });
  return agents
    .filter((a) => shabnamTopicAllowed(topic, a.role) && (a.shabnamSubscriptions[0]?.enabled ?? shabnamTopicDefault(topic, a.role)))
    .map(({ id, role, fullName }) => ({ id, role, fullName }));
}

export async function setSubscription(agentId: string, role: string, topic: ShabnamSubscriptionTopic, enabled: boolean): Promise<"ok" | "not_allowed"> {
  if (!shabnamTopicAllowed(topic, role)) return "not_allowed";
  await prisma.shabnamSubscription.upsert({
    where: { agentId_topic: { agentId, topic } },
    create: { agentId, topic, enabled },
    update: { enabled },
  });
  return "ok";
}

export interface SubscriptionView {
  topic: ShabnamSubscriptionTopic;
  label: string;
  on: boolean;
  /** «сам» — человек сказал; «по умолчанию» — так для его роли. */
  source: "own" | "default";
}

export async function listSubscriptions(agentId: string, role: string): Promise<SubscriptionView[]> {
  const rows = await prisma.shabnamSubscription.findMany({ where: { agentId } });
  const own = new Map(rows.map((r) => [r.topic, r.enabled]));
  return SHABNAM_SUBSCRIPTION_TOPICS.filter((t) => shabnamTopicAllowed(t, role)).map((topic) => ({
    topic,
    label: SHABNAM_SUBSCRIPTION_LABELS[topic],
    on: own.get(topic) ?? shabnamTopicDefault(topic, role),
    source: own.has(topic) ? "own" : "default",
  }));
}
