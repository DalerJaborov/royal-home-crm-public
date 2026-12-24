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
 *  - карточка с этим номером в Корзине — её убрал человек: не воскрешаем (общий приём воскресил бы), тревога руководству;
 *  - по номеру или карточке знакомого действует «не звонить» (отметка или просьба в переписке, lib/robotCallPolicy.ts) —
 *    карточку не заводим и агента не зовём звонить: тревога руководству, решает человек (ревью #653, второй круг, п.2);
 *  - иначе новая карточка знакомому: имя — только названное клиентом словами, иначе нейтральная метка (не имя собеседника),
 *    источник «Рекомендация», в требованиях — кто порекомендовал и слова клиента. Переписка к ней не привязывается.
 */
import { prisma, type TxClient } from "../db.js";
import { findPhoneOwners, phoneTail } from "./clientPhones.js";
import { extractAllPhones } from "./shared/phoneText.js";
import { splitOwnAndOtherPhones } from "../ai/operator/turnAsks.js";
import { logTimeline } from "./timeline.js";
import { logSystemError } from "./systemError.js";
import { sendPushToAgent } from "../push.js";
import { isReviewerPhone } from "./botReviewers.js";
import { robotCallStoredStopReason } from "./robotCallPolicy.js";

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
  /** Карточка с этим номером в Корзине (не воскрешаем) или по номеру действует «не звонить» — решает руководство. */
  | { status: "held"; reason: "in_trash" | "no_call"; clientId: string | null }
  | { status: "skipped"; reason: "reviewer" | "conversation_missing" | "bad_phone" };

/** Номер знакомого — в память переписки (идемпотентно). В той же транзакции, что и ответ хода, где это возможно. */
export async function rememberReferralPhone(db: Pick<TxClient, "botConversation"> | typeof prisma, conversationId: string, phone: string): Promise<void> {
  const row = await db.botConversation.findUnique({ where: { id: conversationId }, select: { referralPhones: true } });
  if (!row) return;
  const tail = phoneTail(phone);
  if (row.referralPhones.some(known => phoneTail(known) === tail)) return;
  await db.botConversation.update({ where: { id: conversationId }, data: { referralPhones: { push: phone } } });
}

/**
 * Номера знакомых этой переписки не уходят клиенту в запасные (ревью #653, второй круг, п.3: «мой номер …, а это номер
 * брата …»). Одно место для всех путей приёма (messengers/conversation.ts::acceptLead): живой ход, ядро, сторож.
 * Сбой чтения — номера как есть (номер клиента терять хуже), но с записью в журнал.
 */
export async function withoutReferralPhones(conversationId: string, phones: readonly string[] | undefined): Promise<string[] | undefined> {
  if (!phones?.length) return phones ? [...phones] : undefined;
  const row = await prisma.botConversation.findUnique({ where: { id: conversationId }, select: { referralPhones: true } })
    .catch((err) => { console.error("[referral] номера знакомых не прочитаны:", err instanceof Error ? err.message : err); return null; });
  // Только память переписки: номер, которому дверь рекомендации УЖЕ завела свою заявку. По меткам текста не вычитаем —
  // на путях без отдельной заявки (сторож, старые пути) номер знакомого иначе пропал бы совсем (ревью #653, четвёртый круг).
  // Путь оператора запоминает номер знакомого до приёма заявки клиента (ядро — в транзакции ответа, старый путь — первым действием).
  const tails = new Set((row?.referralPhones ?? []).map(phoneTail));
  return tails.size ? phones.filter((p) => !tails.has(phoneTail(p))) : [...phones];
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
  // Живой карточки нет — ищем и в Корзине: общий приём достал бы её оттуда (intake.ts, ветка deletedAt), а её убрал человек.
  const trashed = owner ? null : (await findPhoneOwners([input.phone], { includeDeleted: true, limit: 1 }))[0] ?? null;
  if (trashed?.deletedAt) {
    void logSystemError("ai", `[alarm] Рекомендация: клиент передал номер знакомого, а карточка №${trashed.shortId} с этим номером в Корзине ` +
      `(диалог ${conversation.id}). Бот её не воскрешает: решите сами.`, { dedupKey: `referral-in-trash:${trashed.id}` });
    return { status: "held", reason: "in_trash", clientId: trashed.id };
  }
  const stop = await robotCallStoredStopReason({ phone: input.phone, clientId: owner?.id ?? null });
  if (stop) {
    void logSystemError("ai", `[alarm] Рекомендация: клиент передал номер знакомого, а по этому номеру ` +
      `${owner ? `(карточка №${owner.shortId}) ` : ""}просили не звонить (диалог ${conversation.id}). Карточку бот не заводит и звонить не зовёт: решите сами.`,
      { dedupKey: `referral-no-call:${owner?.id ?? conversation.id}` });
    return { status: "held", reason: "no_call", clientId: owner?.id ?? null };
  }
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

/**
 * КЛИЕНТ ИСПРАВИЛ СООБЩЕНИЕ С НОМЕРОМ ЗНАКОМОГО (ревью #653, круги 2–3; дверь правок — lib/messageEdits.ts).
 * Прежний и новый текст разбираются ОДНОЙ функцией ролей (ai/operator/turnAsks.ts::splitOwnAndOtherPhones) плюс память
 * переписки `referralPhones`, роли сравниваются:
 *  - изменился номер знакомого — путь знакомого: клиенту в карточку не пишем, номер дописываем в `referralPhones` (сторож его
 *    не возьмёт); карточку знакомого, заведённую по прежнему номеру, сами не правим — её агенту запись и пуш «проверьте номер»,
 *    без агента — тревога руководству; карточки нет — новый номер идёт обычной дверью рекомендации;
 *  - изменился свой номер клиента — он возвращается вызывающему (`ownPhone`), и тот ведёт его путём номера клиента;
 *  - изменились оба — каждый своим путём.
 * Сообщение с одним номером знакомого (ответ на вопрос «напишите номер этого человека») — новый номер тоже знакомого.
 * handled=false — знакомых в правке нет, правку целиком ведёт дверь номера клиента.
 */
export async function reconcileEditedReferralPhone(input: { conversationId: string; oldText: string; newText: string }):
  Promise<{ handled: boolean; ownPhone: string | null }> {
  const row = await prisma.botConversation.findUnique({ where: { id: input.conversationId }, select: { referralPhones: true } });
  const known = new Set((row?.referralPhones ?? []).map(phoneTail));
  const oldPhones = extractAllPhones(input.oldText);
  const newPhones = extractAllPhones(input.newText);
  const splitOld = splitOwnAndOtherPhones(input.oldText);
  const splitNew = splitOwnAndOtherPhones(input.newText);
  const tailsOf = (list: readonly string[]) => new Set(list.map(phoneTail));
  const oldOther = oldPhones.filter((p) => known.has(phoneTail(p)) || tailsOf(splitOld?.other ?? []).has(phoneTail(p)));
  if (!oldOther.length && !splitNew) return { handled: false, ownPhone: null };
  const singleFriend = !splitOld && oldPhones.length === 1 && oldOther.length === 1;
  const newOther = splitNew ? splitNew.other : singleFriend ? newPhones : [];
  if (!splitNew && !singleFriend) return { handled: false, ownPhone: null };
  const oldTails = tailsOf(oldPhones);
  const fresh = newOther.filter((p) => !known.has(phoneTail(p)) && !oldTails.has(phoneTail(p)));
  const replaced = oldOther.filter((p) => !tailsOf(newOther).has(phoneTail(p)));
  for (const phone of fresh) {
    await rememberReferralPhone(prisma, input.conversationId, phone);
    const [card] = replaced.length ? await findPhoneOwners(replaced, { limit: 1 }) : [];
    const text = `Клиент исправил в сообщении номер знакомого: новый номер ${phone}. Карточку сами не меняли — проверьте номер и поправьте.`;
    if (card?.assignedAgentId) {
      await logTimeline({ clientId: card.id, actor: { kind: "bot", source: "referralLead", subjectAgentId: card.assignedAgentId }, type: "SYSTEM", notes: text });
      await sendPushToAgent(card.assignedAgentId, { title: `Рекомендация: ${card.fullName}`, body: text.slice(0, 180),
        url: `/clients/${card.shortId}`, tag: `referral-edit-${card.id}` }).catch((err) => console.error("[referral] пуш агенту:", err));
    } else if (card) {
      void logSystemError("ai", `[alarm] Рекомендация: клиент исправил в сообщении номер знакомого, карточка №${card.shortId} без агента ` +
        `(диалог ${input.conversationId}). Проверьте номер.`, { dedupKey: `referral-edit-no-agent:${card.id}` });
    } else {
      await acceptReferralLead({ conversationId: input.conversationId, phone, name: null, role: null,
        note: "Клиент исправил в сообщении номер знакомого", deferAssignment: true });
    }
  }
  const ownOld = tailsOf(splitOld?.own ?? (singleFriend ? [] : oldPhones));
  const ownPhone = (splitNew?.own ?? []).find((p) => !ownOld.has(phoneTail(p)) && !known.has(phoneTail(p))) ?? null;
  return { handled: true, ownPhone };
}
