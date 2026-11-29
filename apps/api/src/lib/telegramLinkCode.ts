import crypto from "node:crypto";
import { prisma } from "../db.js";
import { getBotUsername } from "../telegram/api.js";

/**
 * КОД ПРИВЯЗКИ TELEGRAM — ВЫДАЧА (вынесено из lib/telegramAgentLink.ts 29.11.2026). Отдельным модулем, чтобы
 * цепочка новичка (lib/newcomerChain.ts) выдавала код без круга импортов: привязка зовёт цепочку, цепочка — выдачу.
 * Разбор `/start <код>` и сама привязка остаются в telegramAgentLink.ts.
 */

const LINK_CODE_BYTES = 12;

/**
 * СРОК ЖИЗНИ КОДА (25.11.2026). Ссылку теперь выдаёт и администратор (Настройки →
 * Сотрудники → «Подключить к Шабнам»), а он пересылает её сотруднику мессенджером:
 * вечная ссылка, утёкшая из переписки, через месяц привязала бы чужой Telegram — канал
 * кода входа. Сутки — с запасом на «открою вечером». Кодам без срока (выданы до этой
 * правки) миграция 20261126100000 дала сутки от выката; пустой срок ниже ещё принимается
 * только ради кода, который старый процесс успел выдать в минуту выката.
 */
export const LINK_CODE_TTL_MS = 24 * 60 * 60_000;

/** Заводит новый код привязки для агента (или перезаписывает старый, если
 *  агент нажал кнопку второй раз, не завершив привязку первым кодом). */
export async function createTelegramLinkCode(
  agentId: string,
  ttlMs: number = LINK_CODE_TTL_MS
): Promise<{ code: string; deepLink: string | null }> {
  const code = crypto.randomBytes(LINK_CODE_BYTES).toString("base64url");
  await prisma.agent.update({
    where: { id: agentId },
    data: { telegramLinkCode: code, telegramLinkCodeExpiresAt: new Date(Date.now() + ttlMs) },
  });
  const username = await getBotUsername();
  return { code, deepLink: username ? `https://t.me/${username}?start=${code}` : null };
}
