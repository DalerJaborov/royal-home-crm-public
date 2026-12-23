import { randomUUID } from "node:crypto";
import { prisma } from "../../src/db.js";
import { encryptSecret } from "../../src/crypto.js";
import { resetAccountsCache } from "../../src/messengers/accounts.js";
import { resetMetaAccountCredsCache } from "../../src/messengers/meta.js";
import { ensureScopedBotConversation } from "../../src/lib/customerConversationScope.js";
import { cleanupScopeConversations, identityKindFor } from "./customerMessengerFixture.js";

/**
 * ПОДКЛЮЧЕНИЕ ЧЕРЕЗ НАСТРОЙКИ, БЕЗ СТРОКИ MessengerAccount (ревью 23.12.2026, блокер 2).
 *
 * На проде это основной путь: номер WhatsApp и Страница Facebook Royal Home подключены полями Settings
 * (metaWaPhoneId/metaPageId), у разговоров accountId = NULL и заполненный endpointScopeId. Заготовка
 * createCustomerMessengerFixture заводит строку MessengerAccount, и на ней ошибка «account_unknown» не видна.
 *
 * Поля Settings запоминаются и возвращаются в dispose(); номер и Страница — синтетические.
 */
export async function createSettingsMessengerFixture(channel: "WHATSAPP" | "FACEBOOK") {
  const externalId = `settings-${channel.toLowerCase()}-${randomUUID()}`;
  const fields = channel === "WHATSAPP"
    ? { id: "metaWaPhoneId", token: "metaWaToken" } as const
    : { id: "metaPageId", token: "metaPageToken" } as const;
  const before = await prisma.settings.findUniqueOrThrow({ where: { id: "singleton" },
    select: { [fields.id]: true, [fields.token]: true } as Record<string, true> }) as Record<string, string | null>;
  await prisma.settings.update({ where: { id: "singleton" },
    data: { [fields.id]: externalId, [fields.token]: encryptSecret(`synthetic-settings-token-${externalId}`) } });
  resetAccountsCache();
  resetMetaAccountCredsCache();
  const transportKey = `settings:${channel}:${externalId}`;
  const peers = new Set<string>(), profileIds = new Set<string>();
  const scopeId = async () => (await prisma.customerEndpointScope.findFirst({ where: { channel, transportKey }, select: { id: true } }))?.id ?? null;

  return {
    externalId,
    transportKey,
    scopeId,
    turnInput(subscriberId: string) {
      peers.add(subscriberId);
      return { channel, subscriberId, accountExternalId: externalId };
    },
    async ensureConversation(subscriberId: string) {
      peers.add(subscriberId);
      return prisma.$transaction(tx => ensureScopedBotConversation(tx, { channel, subscriberId, accountExternalId: externalId }));
    },
    async cleanupConversations() {
      const id = await scopeId();
      if (id) await cleanupScopeConversations(id, peers, profileIds, identityKindFor(channel));
    },
    async dispose() {
      const id = await scopeId();
      if (id) {
        await cleanupScopeConversations(id, peers, profileIds, identityKindFor(channel));
        await prisma.customerPropertyIngressTicket.deleteMany({ where: { endpointScopeId: id } });
        await prisma.propertyExposure.deleteMany({ where: { endpointScopeId: id } });
        await prisma.shownProperty.deleteMany({ where: { endpointScopeId: id } });
        await prisma.customerEndpointScope.delete({ where: { id } });
      }
      await prisma.settings.update({ where: { id: "singleton" }, data: { [fields.id]: before[fields.id], [fields.token]: before[fields.token] } });
      resetAccountsCache();
      resetMetaAccountCredsCache();
    },
  };
}

export type SettingsMessengerFixture = Awaited<ReturnType<typeof createSettingsMessengerFixture>>;
