import { SHABNAM_SUBSCRIPTION_LABELS, SHABNAM_SUBSCRIPTION_TOPICS } from "@royal-home/shared";
import { z } from "zod";
import { isProductOwner } from "../../../lib/productOwner.js";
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

/**
 * «Мысли Шабнам» (тема thoughts) — закрытый журнал для владельца, а не рассылка и не советы (12.12.2026: директор попросил
 * в группе присылать советы каждый день, она ответила «подпишитесь на «Мысли Шабнам», я подключила»). Тема не
 * предлагается модели и не включается никому, кроме владельца продукта (lib/productOwner.ts::isProductOwner).
 */
const OFFERED_TOPICS = SHABNAM_SUBSCRIPTION_TOPICS.filter((t) => t !== "thoughts");
const topicsHelp = OFFERED_TOPICS.map((t) => `${t} — ${SHABNAM_SUBSCRIPTION_LABELS[t]}`).join("; ");
export const THOUGHTS_REFUSAL = "Это закрытый журнал, не рассылка. Подписать на него нельзя. Советы и мысль дня приходят в группу в 09:00 сами, отдельной подписки на них нет.";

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
      topic: { type: "string", enum: [...OFFERED_TOPICS] },
    },
    required: ["action"],
  },
  statusPhrase: "Смотрю ваши подписки…",
  async run(raw, { actor }) {
    const parsed = args.safeParse(raw);
    if (!parsed.success) return { error: "Не поняла, что сделать с подпиской." };
    const { action, topic } = parsed.data;
    const owner = await isProductOwner(actor.id);
    if (action === "list") {
      const all = await listSubscriptions(actor.id, actor.role);
      return { subscriptions: owner ? all : all.filter((s) => s.topic !== "thoughts") };
    }
    if (!isShabnamTopic(topic)) return { error: "Не поняла, о какой рассылке речь.", topics: topicsHelp };
    if (topic === "thoughts" && !owner) return { error: THOUGHTS_REFUSAL };
    const res = await setSubscription(actor.id, actor.role, topic, action === "subscribe");
    if (res === "not_allowed") {
      // Сразу что доступно взамен, человеческими словами (12.12.2026: агенту отказали в итоге дня и ничего не предложили).
      const instead = (await listSubscriptions(actor.id, actor.role)).map((v) => v.label);
      return { error: `«${SHABNAM_SUBSCRIPTION_LABELS[topic]}» не для вашей роли.`, availableInstead: instead, hint: "Скажи это простыми словами и назови, что доступно взамен, а ещё можно спросить «как мои звонки сегодня?»." };
    }
    return { ok: true, topic: SHABNAM_SUBSCRIPTION_LABELS[topic], on: action === "subscribe" };
  },
};
