import { prisma } from "../db.js";
import { normalizeClientName } from "../ai/replyGuards.js";
import { isOwnAccountSender } from "./ownAccountGuard.js";

/**
 * ИМЯ СОБЕСЕДНИКА — ОДНА ДВЕРЬ ДЛЯ ЧАТОВ ЯДРА (владелец 24.12.2026: «почему чаты приходят без имени»).
 *
 * ФАКТ (прод, 30 дней до 24.12): 908 чатов без имени. Имя писал только старый путь вебхука (`processMessengerTurn` с
 * `name`), а сообщения, которые берёт ядро (`lib/customerDmAgentTurn.ts`), туда не доходят. WhatsApp присылает имя
 * прямо в вебхуке (`value.contacts[].profile.name`), Instagram и Messenger — только запросом профиля.
 *
 * Правила:
 *  - пишется ТОЛЬКО `BotConversation.name` и только в пустое поле: исправленное человеком не перетирается. Ни
 *    `contactProfileId`, ни другие поля привязки не трогаются: их смена посреди хода останавливает ответ клиенту
 *    (триггер customer_native_revisions);
 *  - отвечающий бот `name` не читает: имя только для людей в CRM, ответы клиенту не меняются;
 *  - Instagram/Messenger — один запрос на чат за жизнь процесса (отказ Meta не повторяется на каждом сообщении;
 *    у профиля Instagram есть и свой суточный стоп, messengers/meta.ts);
 *  - наш собственный аккаунт не записывается (lib/ownAccountGuard.ts);
 *  - ничего не бросает: имя — украшение переписки, а не условие ответа.
 */
export interface ChatPeerNameInput {
  conversationId: string;
  channel: string;
  subscriberId: string;
  /** Имя из самого вебхука (WhatsApp). */
  webhookName?: string | null;
}

export interface ChatPeerNameDeps {
  /** Профиль Instagram/Messenger: имя и @ник. Бросает или возвращает пусто — имени нет. */
  fetchProfile?: (subscriberId: string) => Promise<{ name?: string | null; username?: string | null } | undefined>;
  isOwnAccount?: (input: { senderId: string; senderName: string; channel: string }) => Promise<boolean>;
}

const ATTEMPT_TTL_MS = 24 * 60 * 60 * 1000;
const MAX_ATTEMPTS_REMEMBERED = 5000;
const attempted = new Map<string, number>();

/** Для тестов: забыть, у кого уже спрашивали профиль. */
export function resetChatPeerNameAttempts(): void {
  attempted.clear();
}

function firstAttempt(key: string, now: number): boolean {
  const at = attempted.get(key);
  if (at !== undefined && now - at < ATTEMPT_TTL_MS) return false;
  if (attempted.size >= MAX_ATTEMPTS_REMEMBERED) attempted.delete(attempted.keys().next().value as string);
  attempted.set(key, now);
  return true;
}

/** Ник Instagram — как его пишет сам Instagram (буквы, цифры, точка, подчёркивание). */
function handle(username: string | null | undefined): string | null {
  const nick = (username ?? "").trim().replace(/^@/, "");
  return /^[A-Za-z0-9._]{1,30}$/.test(nick) ? `@${nick}` : null;
}

export async function rememberChatPeerName(input: ChatPeerNameInput, deps: ChatPeerNameDeps = {}): Promise<void> {
  try {
    const row = await prisma.botConversation.findUnique({ where: { id: input.conversationId }, select: { name: true } });
    if (!row || row.name?.trim()) return;
    let name: string | null = null;
    if (input.channel === "WHATSAPP") {
      name = normalizeClientName(input.webhookName);
    } else if ((input.channel === "INSTAGRAM" || input.channel === "FACEBOOK") && deps.fetchProfile) {
      if (!firstAttempt(`${input.channel}:${input.subscriberId}`, Date.now())) return;
      const profile = await deps.fetchProfile(input.subscriberId).catch(() => undefined);
      name = normalizeClientName(profile?.name) ?? handle(profile?.username);
    }
    if (!name) return;
    const own = await (deps.isOwnAccount ?? isOwnAccountSender)({ senderId: input.subscriberId, senderName: name, channel: input.channel })
      .catch(() => true);
    if (own) return;
    // Только пустое поле: человек мог вписать имя, пока шёл запрос профиля.
    await prisma.botConversation.updateMany({ where: { id: input.conversationId, OR: [{ name: null }, { name: "" }] }, data: { name } });
  } catch {
    // Имя не узнали или не записали — чат работает без него; следующее сообщение попробует снова (WhatsApp).
  }
}

/**
 * ЯДРО: ИМЯ ПИШЕТСЯ, КОГДА ЧАТ УЖЕ ЕСТЬ (ревью 24.12.2026). Раньше вебхук сам искал строку чата и аккаунт
 * (`resolveIncomingAccount`, а тот умеет записать получателя за аккаунтом) и приходил раньше воркера: у чата из
 * одного сообщения строки ещё не было, имя терялось. Теперь вебхук кладёт только подсказку в память (имя WhatsApp из
 * самого вебхука), а воркер ядра после FINAL, когда `conversationId` известен, зовёт дверь в отрыве от хода.
 * ОЦЕНКА: вебхук и воркер — один процесс API; в другом процессе подсказки нет, и WhatsApp-имя придёт со следующим
 * сообщением, если оно попадёт в тот же процесс.
 */
const HINT_TTL_MS = 10 * 60 * 1000;
const hints = new Map<string, { name: string; at: number }>();

export function notePeerNameHint(channel: string, subscriberId: string, name: string | null | undefined): void {
  if (!name?.trim() || channel !== "WHATSAPP") return;
  const key = `${channel}:${subscriberId}`;
  if (hints.size >= MAX_ATTEMPTS_REMEMBERED && !hints.has(key)) hints.delete(hints.keys().next().value as string);
  hints.set(key, { name: name.trim(), at: Date.now() });
}

function takeHint(channel: string, subscriberId: string): string | null {
  const key = `${channel}:${subscriberId}`;
  const hint = hints.get(key);
  if (!hint) return null;
  hints.delete(key);
  return Date.now() - hint.at < HINT_TTL_MS ? hint.name : null;
}

export async function rememberCorePeerNameForConversation(
  input: { conversationId: string; channel: string; subscriberId: string; accountId: string | null },
  deps: ChatPeerNameDeps = {},
): Promise<void> {
  try {
    const webhookName = input.channel === "WHATSAPP" ? takeHint(input.channel, input.subscriberId) : null;
    if (input.channel === "WHATSAPP" && !webhookName) return;
    const fetchProfile = deps.fetchProfile ?? (input.channel === "INSTAGRAM" || input.channel === "FACEBOOK"
      ? async (id: string) => {
        // Только чтение: токен аккаунта этого чата, без поиска получателя (accountTokenById не пишет базу).
        const [{ accountTokenById }, meta] = await Promise.all([import("../messengers/accounts.js"), import("../messengers/meta.js")]);
        const account = await accountTokenById(input.accountId, input.channel);
        if (account.disabled) return undefined;
        return input.channel === "FACEBOOK"
          ? { name: await meta.fetchMessengerName(id, account.token ?? undefined) }
          : meta.fetchInstagramProfile(id, account.token ?? undefined);
      }
      : undefined);
    await rememberChatPeerName({ conversationId: input.conversationId, channel: input.channel, subscriberId: input.subscriberId, webhookName },
      { ...deps, ...(fetchProfile ? { fetchProfile } : {}) });
  } catch {
    // Имя — украшение переписки: ни ошибка, ни отказ Meta не доходят до хода.
  }
}
