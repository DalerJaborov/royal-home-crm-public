import { SHABNAM_SUBSCRIPTION_LABELS, SHABNAM_SUBSCRIPTION_TOPICS } from "@royal-home/shared";
import { z } from "zod";
import { isShabnamTopic, listSubscriptions, setSubscription } from "../../../lib/shabnamRoles/subscriptions.js";
import type { AssistantReadToolPlugin } from "./types.js";

/**
 * ПОДПИСКИ СЛОВАМИ (28.11.2026): «присылай мне каждый день итог», «больше не присылай разбор звонков», «что я
 * получаю от тебя?». Смысл понимает модель, тема — из закрытого списка; запись — одна дверь
 * lib/shabnamRoles/subscriptions.ts. Касается только самого человека (sideEffect "own").
 * Выключить ВИД уведомлений целиком («не присылай мне такое») — соседний инструмент set_notification_pref.
 */
const args = z.object({
  action: z.enum(["subscribe", "unsubscribe", "list"]),
  topic: z.string().optional(),
});

// «Мысли Шабнам» тут не тема (закрытый журнал владельца, не рассылка): темы подписки нет в списке вовсе (12.12.2026).
const topicsHelp = SHABNAM_SUBSCRIPTION_TOPICS.map((t) => `${t} — ${SHABNAM_SUBSCRIPTION_LABELS[t]}`).join("; ");

export const shabnamSubscriptionTool: AssistantReadToolPlugin = {
  name: "shabnam_subscription",
  level: "A",
  sideEffect: "own",
  description:
    "Подписки человека на то, что Шабнам присылает сама: подписать (subscribe), отписать (unsubscribe) или показать " +
    `список (list). Темы: ${topicsHelp}. Зови на «присылай мне итог дня», «больше не присылай разбор звонков», ` +
    "«отпишись от рекламы», «что я от тебя получаю?». Только для самого спрашивающего, за других не подписывай.",
  parameters: {
    type: "object",
    properties: {
      action: { type: "string", enum: ["subscribe", "unsubscribe", "list"] },
      topic: { type: "string", enum: [...SHABNAM_SUBSCRIPTION_TOPICS] },
    },
    required: ["action"],
  },
  statusPhrase: "Смотрю ваши подписки…",
  async run(raw, { actor }) {
    const parsed = args.safeParse(raw);
    if (!parsed.success) return { error: "Не поняла, что сделать с подпиской." };
    const { action, topic } = parsed.data;
    if (action === "list") return { subscriptions: await listSubscriptions(actor.id, actor.role) };
    if (!isShabnamTopic(topic)) return { error: "Не поняла, о какой рассылке речь.", topics: topicsHelp };
    const res = await setSubscription(actor.id, actor.role, topic, action === "subscribe");
    if (res === "not_allowed") {
      // Сразу что доступно взамен, человеческими словами (12.12.2026: агенту отказали в итоге дня и ничего не предложили).
      const instead = (await listSubscriptions(actor.id, actor.role)).map((v) => v.label);
      return { error: `«${SHABNAM_SUBSCRIPTION_LABELS[topic]}» не для вашей роли.`, availableInstead: instead, hint: "Скажи это простыми словами и назови, что доступно взамен, а ещё можно спросить «как мои звонки сегодня?»." };
    }
    return { ok: true, topic: SHABNAM_SUBSCRIPTION_LABELS[topic], on: action === "subscribe" };
  },
};
