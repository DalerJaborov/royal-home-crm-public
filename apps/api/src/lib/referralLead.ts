/**
 * НОМЕР ЗНАКОМОГО — ОТДЕЛЬНАЯ ЗАЯВКА (24.12.2026, ревью #653, п.2; живой случай Instagram: «Я вам номера другого человека
 * отдам, который хочет дом купить»).
 *
 * Одна дверь для ядра (lib/customerLeadOnlyCore.ts, сценарий «referral») и старого пути (messengers/conversation.ts).
 * Общий приём заявки (services/leads/intake.ts::createLeadFromChannel) здесь не годится как есть: он привязывает ПЕРЕПИСКУ к
 * карточке по номеру, а существующую карточку с этим номером «воскрешает» и переназначает. С номером знакомого это значит:
 * переписка клиента прилипла бы к чужой карточке, а новая карточка получила бы имя клиента с чужим номером.
 *
 * Правила (решение по умолчанию из ревью, владелец может поменять):
 *  - переписка, её имя и карточка собеседника остаются его; номер знакомого запоминается в переписке (`referralPhones`),
 *    чтобы сторож «номер есть, карточки нет» (lib/phoneLeadWatchdog.ts) не завёл по нему карточку этой переписке;
 *  - живая карточка с этим номером уже есть — она НЕ меняется (ни тип, ни агент, ни имя): её агенту запись в истории и пуш;
 *    агента нет — тревога руководству в журнал;
 *  - номер совпал с карточкой самого собеседника — это его номер, ничего не заводим;
 *  - иначе новая карточка знакомому: имя — только названное клиентом словами, иначе нейтральная метка (не имя собеседника),
 *    источник «Рекомендация», в требованиях — кто порекомендовал и слова клиента. Переписка к ней не привязывается.
 */
import { prisma, type TxClient } from "../db.js";
import { findPhoneOwners, phoneTail } from "./clientPhones.js";
import { logTimeline } from "./timeline.js";
import { logSystemError } from "./systemError.js";
import { sendPushToAgent } from "../push.js";
import { isReviewerPhone } from "./botReviewers.js";

/** Имя новой карточки, когда клиент имени знакомого не назвал: видно, что это рекомендация, и не похоже на имя собеседника. */
export const REFERRAL_UNNAMED = "Знакомый клиента (рекомендация)";

export interface ReferralLeadInput {
  conversationId: string;
  phone: string;
  /** Имя только из слов клиента («зовут Фарход»); null — нейтральная метка. */
  name: string | null;
  role: "buyer" | "seller" | null;
  /** Заметка оператора: «номер другого человека» и слова клиента. */
  note: string;
  deferAssignment: boolean;
}

export type ReferralLeadOutcome =
  | { status: "created"; clientId: string }
  | { status: "existing"; clientId: string; agentNotified: boolean }
  | { status: "own_number" }
  | { status: "skipped"; reason: "reviewer" | "conversation_missing" | "bad_phone" };

/** Номер знакомого — в память переписки (идемпотентно). В той же транзакции, что и ответ хода, где это возможно. */
export async function rememberReferralPhone(db: Pick<TxClient, "botConversation"> | typeof prisma, conversationId: string, phone: string): Promise<void> {
  const row = await db.botConversation.findUnique({ where: { id: conversationId }, select: { referralPhones: true } });
  if (!row) return;
  const tail = phoneTail(phone);
  if (row.referralPhones.some(known => phoneTail(known) === tail)) return;
  await db.botConversation.update({ where: { id: conversationId }, data: { referralPhones: { push: phone } } });
}

const CHANNEL_LABEL: Record<string, string> = {
  INSTAGRAM: "Instagram", FACEBOOK: "Facebook", WHATSAPP: "WhatsApp", TELEGRAM: "Telegram", WEBSITE: "сайт",
};

/** «Порекомендовал(а): Имя (карточка №123), переписка в Instagram» — кто передал номер, для агента знакомого. */
function referredBy(conversation: { channel: string; name: string | null; client: { shortId: number; fullName: string } | null }): string {
  const where = `переписка в ${CHANNEL_LABEL[conversation.channel] ?? conversation.channel}`;
  if (conversation.client) return `Номер передал клиент ${conversation.client.fullName} (карточка №${conversation.client.shortId}), ${where}`;
  return `Номер передал собеседник бота${conversation.name ? ` «${conversation.name}»` : ""} (карточки пока нет), ${where}`;
}

export async function acceptReferralLead(input: ReferralLeadInput): Promise<ReferralLeadOutcome> {
  if (phoneTail(input.phone).length < 9) return { status: "skipped", reason: "bad_phone" };
  const conversation = await prisma.botConversation.findUnique({ where: { id: input.conversationId },
    select: { id: true, channel: true, name: true, clientId: true, client: { select: { shortId: true, fullName: true, deletedAt: true } } } });
  if (!conversation) return { status: "skipped", reason: "conversation_missing" };
  // Проверяющий Meta из Настроек: заявку не заводим нарочно (та же дверь, что у acceptLead).
  if (await isReviewerPhone(input.phone)) return { status: "skipped", reason: "reviewer" };
  await rememberReferralPhone(prisma, conversation.id, input.phone);
  const referrer = referredBy({ channel: conversation.channel, name: conversation.name,
    client: conversation.client && !conversation.client.deletedAt ? conversation.client : null });

  const [owner] = await findPhoneOwners([input.phone], { limit: 1 });
  if (owner && owner.id === conversation.clientId) return { status: "own_number" };
  if (owner) {
    // Карточка знакомого уже есть: её не трогаем, агенту — запись и пуш.
    const summary = `${referrer}. ${input.note}`.slice(0, 900);
    if (!owner.assignedAgentId) {
      void logSystemError("ai", `[alarm] Рекомендация: клиент передал номер знакомого, у его карточки №${owner.shortId} нет агента ` +
        `(диалог ${conversation.id}). Назначьте агента или позвоните сами.`, { dedupKey: `referral-no-agent:${owner.id}` });
      return { status: "existing", clientId: owner.id, agentNotified: false };
    }
    await logTimeline({ clientId: owner.id, actor: { kind: "bot", source: "referralLead", subjectAgentId: owner.assignedAgentId,
      channel: conversation.channel.toLowerCase() }, type: "SYSTEM", notes: `Рекомендация: ${summary}` });
    await sendPushToAgent(owner.assignedAgentId, { title: `Рекомендация: ${owner.fullName}`, body: summary.slice(0, 180),
      url: `/clients/${owner.shortId}`, tag: `referral-${owner.id}` }).catch((err) => console.error("[referral] пуш агенту:", err));
    return { status: "existing", clientId: owner.id, agentNotified: true };
  }

  // Новая карточка знакомому — общей дверью приёма, но без привязки переписки (channel/recipientId не передаём).
  const { createLeadFromChannel } = await import("../services/leads/intake.js");
  const created = await createLeadFromChannel({
    fullName: input.name ?? REFERRAL_UNNAMED,
    phone: input.phone,
    source: "REFERRAL",
    kind: input.role === "seller" ? "SELLER" : "BUYER",
    requirementsNotes: `${referrer}. ${input.note}`.slice(0, 2000),
    deferAssignment: input.deferAssignment,
  });
  return { status: "created", clientId: created.clientId };
}
