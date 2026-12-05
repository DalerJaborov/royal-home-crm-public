import { prisma } from "../db.js";

/** Запоминает, каким сообщением ушла карточка связки (последним, если карточку показали повторно). */
export async function rememberAssistantCard(bundleId: string, chatId: string, messageId: number | undefined, isPhoto = false): Promise<void> {
  if (!Number.isInteger(messageId)) return;
  await prisma.assistantAction.updateMany({
    where: { bundleId },
    data: { cardChatId: chatId, cardMessageId: messageId, cardIsPhoto: isPhoto, cardExpiryNotedAt: null },
  }).catch(() => undefined);
}
