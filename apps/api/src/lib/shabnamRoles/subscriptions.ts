import {
  SHABNAM_SUBSCRIPTION_LABELS, SHABNAM_SUBSCRIPTION_TOPICS, shabnamPushKind, shabnamTopicAllowed, shabnamTopicDefault,
  type ShabnamSubscriptionTopic,
} from "@royal-home/shared";
import { prisma } from "../../db.js";
import { setKindMuted } from "../notificationPrefs.js";

/**
 * ПОДПИСКИ НА МАТЕРИАЛЫ ШАБНАМ — ОДНА ДВЕРЬ С «НЕ ПРИСЫЛАТЬ ТАКОЕ» (28.11.2026, ревью).
 *
 * У каждой темы свой вид уведомления (`shabnam_<тема>`, packages/shared/src/push.ts). «Выключено» хранится в ОДНОМ
 * месте — Agent.pushMuted, как у всех видов: кнопка «🔕 Не присылать такое» под сообщением, «не присылай мне итог»
 * словами (shabnam_subscription или set_notification_pref) и тумблер в профиле меняют одно и то же.
 * ShabnamSubscription хранит только «подписался сам» на тему, которая его роли по умолчанию не приходит
 * («присылай мне каждый день итог» у агента). Включено = не выключено И (умолчание роли ИЛИ подписался сам).
 */

export function isShabnamTopic(v: unknown): v is ShabnamSubscriptionTopic {
  return typeof v === "string" && (SHABNAM_SUBSCRIPTION_TOPICS as readonly string[]).includes(v);
}

function on(topic: ShabnamSubscriptionTopic, role: string, muted: readonly string[], optedIn: boolean): boolean {
  if (!shabnamTopicAllowed(topic, role) || muted.includes(shabnamPushKind(topic))) return false;
  return optedIn || shabnamTopicDefault(topic, role);
}

export async function isSubscribed(agentId: string, role: string, topic: ShabnamSubscriptionTopic): Promise<boolean> {
  const agent = await prisma.agent.findUnique({
    where: { id: agentId },
    select: { pushMuted: true, shabnamSubscriptions: { where: { topic, enabled: true }, select: { topic: true } } },
  });
  return agent ? on(topic, role, agent.pushMuted, agent.shabnamSubscriptions.length > 0) : false;
}

/** Кто из активных сотрудников с Telegram получает тему — одним запросом, без N+1. */
export async function subscribersOf(topic: ShabnamSubscriptionTopic): Promise<Array<{ id: string; role: string; fullName: string }>> {
  const agents = await prisma.agent.findMany({
    where: { isActive: true, telegramChatId: { not: null } },
    select: { id: true, role: true, fullName: true, pushMuted: true, shabnamSubscriptions: { where: { topic, enabled: true }, select: { topic: true } } },
    take: 500,
  });
  return agents.filter((a) => on(topic, a.role, a.pushMuted, a.shabnamSubscriptions.length > 0)).map(({ id, role, fullName }) => ({ id, role, fullName }));
}

export async function setSubscription(agentId: string, role: string, topic: ShabnamSubscriptionTopic, enabled: boolean): Promise<"ok" | "not_allowed"> {
  if (!shabnamTopicAllowed(topic, role)) return "not_allowed";
  await setKindMuted(agentId, shabnamPushKind(topic), !enabled);
  if (enabled && !shabnamTopicDefault(topic, role)) {
    await prisma.shabnamSubscription.upsert({ where: { agentId_topic: { agentId, topic } }, create: { agentId, topic, enabled: true }, update: { enabled: true } });
  } else {
    await prisma.shabnamSubscription.deleteMany({ where: { agentId, topic } });
  }
  return "ok";
}

export interface SubscriptionView {
  topic: ShabnamSubscriptionTopic;
  label: string;
  on: boolean;
  /** «own» — человек сам сказал (выключил или подписался); «default» — так для его роли. */
  source: "own" | "default";
}

export async function listSubscriptions(agentId: string, role: string): Promise<SubscriptionView[]> {
  const agent = await prisma.agent.findUnique({ where: { id: agentId }, select: { pushMuted: true, shabnamSubscriptions: { where: { enabled: true }, select: { topic: true } } } });
  const muted = agent?.pushMuted ?? [];
  const opted = new Set(agent?.shabnamSubscriptions.map((s) => s.topic) ?? []);
  return SHABNAM_SUBSCRIPTION_TOPICS.filter((t) => shabnamTopicAllowed(t, role)).map((topic) => ({
    topic,
    label: SHABNAM_SUBSCRIPTION_LABELS[topic],
    on: on(topic, role, muted, opted.has(topic)),
    source: muted.includes(shabnamPushKind(topic)) || opted.has(topic) ? "own" : "default",
  }));
}
