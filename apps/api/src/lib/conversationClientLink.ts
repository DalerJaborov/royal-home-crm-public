import type { ConversationClientLinkInput } from "@royal-home/shared";
import { prisma } from "../db.js";
import { TG_PREFIX } from "./conversationId.js";
import { mergeContactProfilesInTransaction } from "./contactProfiles.js";
import { isTransactionConflict } from "./transactionConflict.js";
import { findPhoneOwners, lockClientPhones, phoneTail } from "./clientPhones.js";
import { whatsAppPhoneFromSubscriberId } from "./whatsappPhone.js";
import { linkExposuresToClient } from "./propertyExposures.js";
import { loadCustomerTransportForConversation } from "./customerConversationScope.js";

export class ConversationClientLinkError extends Error {
  constructor(public status: number, message: string) { super(message); }
}

/** A human confirms identity; moving conversations and dossier memory is atomic. */
export async function linkConversationClient(rawId: string, input: ConversationClientLinkInput, byId: string | null) {
  const telegram = rawId.startsWith(TG_PREFIX);
  const id = telegram ? rawId.slice(TG_PREFIX.length) : rawId;
  // Номер WhatsApp переписки известен заранее (адрес диалога не меняется) — его замок берётся первым в транзакции.
  const peer = telegram ? null : await prisma.botConversation.findUnique({ where: { id }, select: { channel: true, subscriberId: true } });
  const waPhone = peer ? whatsAppPhoneFromSubscriberId(peer.channel, peer.subscriberId) : null;
  for (let attempt = 0; ; attempt++) {
    try {
      const result = await prisma.$transaction(async (tx) => {
        await lockClientPhones(tx, [waPhone]);
        const conversation = telegram
          ? await tx.telegramConversation.findUnique({ where: { id } })
          : await tx.botConversation.findUnique({ where: { id } });
        const client = await tx.client.findFirst({ where: { id: input.clientId, deletedAt: null } });
        if (!conversation || !client) throw new ConversationClientLinkError(404, "Диалог или клиент не найден");
        if (conversation.clientId && conversation.clientId !== client.id) {
          throw new ConversationClientLinkError(409, "Диалог уже связан с другим клиентом. Используйте объединение карточек");
        }
        const related = await tx.contactProfile.findMany({
          where: { mergedIntoId: null, OR: [
            ...(conversation.contactProfileId ? [{ id: conversation.contactProfileId }] : []),
            { clientId: client.id }, { botConversations: { some: { clientId: client.id } } },
            { telegramConversations: { some: { clientId: client.id } } },
            { telegramDirectConversations: { some: { clientId: client.id } } },
            { incomingCalls: { some: { clientId: client.id } } },
          ] },
          orderBy: [{ firstSeenAt: "asc" }, { id: "asc" }], take: 51,
        });
        if (related.length > 50) throw new ConversationClientLinkError(409, "Слишком много досье: требуется разбор дубликатов");
        const profileIds = related.map((p) => p.id);
        if (conversation.contactProfileId && !profileIds.includes(conversation.contactProfileId)) {
          throw new ConversationClientLinkError(409, "Досье изменилось. Обновите переписку и повторите");
        }
        // Never move another client's satellites, including those whose profile.clientId is empty.
        const foreignProfile = await tx.contactProfile.findFirst({ where: { id: { in: profileIds }, OR: [
          { clientId: { not: client.id } },
          { botConversations: { some: { clientId: { not: client.id } } } },
          { telegramConversations: { some: { clientId: { not: client.id } } } },
          { telegramDirectConversations: { some: { clientId: { not: client.id } } } },
          { incomingCalls: { some: { clientId: { not: client.id } } } },
          { jobApplications: { some: { clientId: { not: client.id } } } },
        ] } });
        if (foreignProfile) throw new ConversationClientLinkError(409, "Досье связано с другим клиентом. Сначала разберите дубликаты карточек");
        const target = related.find((p) => p.clientId === client.id) ?? related[0];
        if (target) {
          for (const source of related) {
            if (source.id === target.id) continue;
            await mergeContactProfilesInTransaction(tx, { targetId: target.id, sourceId: source.id,
              reason: "MANUAL_CLIENT_LINK", byId });
          }
          await tx.contactProfile.update({ where: { id: target.id }, data: { clientId: client.id } });
          const where = { contactProfileId: target.id, clientId: null };
          await tx.botConversation.updateMany({ where, data: { clientId: client.id } });
          await tx.telegramConversation.updateMany({ where, data: { clientId: client.id } });
          await tx.telegramDirectConversation.updateMany({ where, data: { clientId: client.id } });
          await tx.incomingCall.updateMany({ where, data: { clientId: client.id } });
          await tx.jobApplication.updateMany({ where, data: { clientId: client.id } });
        }
        // Чат уже этого клиента — ссылку на досье не дописываем: смена ссылки стирает память бота, а досье и так находится
        // по признаку канала (findConversationDossier). Слитое досье перепривязывает само слияние.
        const data = { clientId: client.id, ...(target && conversation.clientId !== client.id ? { contactProfileId: target.id } : {}) };
        if (telegram) await tx.telegramConversation.update({ where: { id }, data });
        else await tx.botConversation.update({ where: { id }, data });
        if (waPhone) {
          // Владелец ищется МИМО этой транзакции (26.12.2026): её снимок (Serializable) снят до ожидания замка и только
          // что записанный другой карточке номер не показал бы. Под замком номера ответ уже не устареет.
          const owners = await findPhoneOwners([waPhone], { exceptClientId: client.id, limit: 1 });
          if (owners.length) throw new ConversationClientLinkError(409, "Номер WhatsApp уже есть в другой карточке. Сначала объедините карточки");
          if (!client.whatsappPhone) {
            await tx.client.update({ where: { id: client.id }, data: { whatsappPhone: waPhone } });
          } else if (![client.phone, client.whatsappPhone, ...client.extraPhones].some((p) => phoneTail(p) === phoneTail(waPhone))) {
            await tx.client.update({ where: { id: client.id }, data: { extraPhones: { push: waPhone } } });
          }
        }
        // Audit belongs to the same transaction, so success always has a receipt.
        const actor = byId ? await tx.agent.findUniqueOrThrow({ where: { id: byId }, select: { fullName: true } }) : null;
        await tx.auditLog.create({ data: { agentId: byId, agentName: actor?.fullName ?? "Система (по поручению владельца)", action: "CONVERSATION_CLIENT_LINK", entityType: "Client",
          entityId: client.id, meta: { conversationId: rawId, profileId: target?.id ?? null, profileIds,
            source: byId ? "crm" : "owner-authorized-maintenance" } } });
        return { ok: true, clientId: client.id, clientShortId: String(client.shortId) };
      }, { isolationLevel: "Serializable", timeout: 20_000 });
      // Показы объектов этой переписки, отправленные до появления карточки (клиент смотрел объекты, потом дал номер),
      // переходят к клиенту: без этого они остаются невидимы в подборе, показах и активности объекта. Отказ не рвёт привязку.
      await linkConversationExposures(rawId, result.clientId);
      return result;
    } catch (err) {
      if (attempt < 2 && isTransactionConflict(err)) continue;
      throw err;
    }
  }
}

async function linkConversationExposures(rawId: string, clientId: string): Promise<void> {
  const telegram = rawId.startsWith(TG_PREFIX);
  if (telegram) {
    const tg = await prisma.telegramConversation.findUnique({ where: { id: rawId.slice(TG_PREFIX.length) }, select: { chatId: true } });
    if (tg) await linkExposuresToClient("TELEGRAM", tg.chatId, clientId);
    return;
  }
  const conv = await prisma.botConversation.findUnique({ where: { id: rawId }, select: { channel: true, subscriberId: true } });
  if (!conv) return;
  const transport = await loadCustomerTransportForConversation(rawId);
  await linkExposuresToClient(conv.channel, conv.subscriberId, clientId, transport ?? undefined);
}
