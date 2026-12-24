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
  /** Профиль Instagram/Messenger: имя, @ник и (Instagram) фото. Бросает или возвращает пусто — имени нет. */
  fetchProfile?: (subscriberId: string) => Promise<{ name?: string | null; username?: string | null; profilePic?: string | null } | undefined>;
  /** Миниатюра собеседника (lib/contactAvatar.ts); подменяется в тестах. */
  ensureAvatar?: (input: { profileId: string | null; channel: string; subscriberId: string; accountId: string | null;
    remoteUrl?: () => Promise<string | null | undefined> }) => Promise<unknown>;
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
 * ЯДРО: ИМЯ ПИШЕТСЯ, КОГДА ЧАТ УЖЕ ЕСТЬ (ревью 24.12.2026). Зовёт воркер ядра после FINAL, в отрыве от хода.
 * Имя WhatsApp приходит только в вебхуке, а вебхук (api) и воркер (worker) на проде — РАЗНЫЕ процессы, поэтому
 * берётся из сохранённого конверта приёма (`displayName`, lib/customerIngressPayload.ts), а не из памяти процесса.
 *
 * ФОТО СОБЕСЕДНИКА ОТСЮДА ЖЕ (24.12.2026, поток N2). ФАКТ (прод, 30 дней): Instagram 11 фото из 554 чатов — миниатюру
 * брал только старый путь, ядро её не звало. Теперь после имени — `ensureContactAvatar` к досье чата (оно заводится при
 * создании чата, lib/conversationDossier.ts), ключом аккаунта этого чата. Instagram отдаёт имя и фото ОДНИМ ответом
 * профиля: запрос делается один раз на оба (запомненный ответ). Messenger — отдельным запросом фото: поле фото Meta
 * может закрыть всем запросом, и тогда пропали бы и имена (они сейчас приходят). Фото — только досье, ни привязка чата,
 * ни ход не трогаются; занятие попытки и повтор раз в неделю — в самой двери фото.
 */
export async function rememberCorePeerNameForConversation(
  input: { conversationId: string; channel: string; subscriberId: string; accountId: string | null; webhookName?: string | null },
  deps: ChatPeerNameDeps = {},
): Promise<void> {
  try {
    const webhookName = input.channel === "WHATSAPP" ? input.webhookName?.trim() || null : null;
    const loader = deps.fetchProfile ?? (input.channel === "INSTAGRAM" || input.channel === "FACEBOOK"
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
    // Один запрос профиля на имя и фото: ответ запоминается на время этого вызова.
    let asked: ReturnType<NonNullable<ChatPeerNameDeps["fetchProfile"]>> | null = null;
    const fetchProfile = loader ? (id: string) => (asked ??= loader(id).catch(() => undefined)) : undefined;
    if (input.channel !== "WHATSAPP" || webhookName) {
      await rememberChatPeerName({ conversationId: input.conversationId, channel: input.channel, subscriberId: input.subscriberId, webhookName },
        { ...deps, ...(fetchProfile ? { fetchProfile } : {}) });
    }
    if (input.channel !== "INSTAGRAM" && input.channel !== "FACEBOOK") return;
    // Фото в досье из хода ядра — новое поведение потока N2: под рубильником «Досье собеседника из чатов».
    const { automationSwitchOn } = await import("./automationSwitches.js");
    if (!(await automationSwitchOn("chatDossierEnabled"))) return;
    // Досье — одной функцией читателей (своя ссылка чата или признак канала): у старого чата ссылки нет и не будет.
    const { findConversationDossier } = await import("./contactProfiles.js");
    const row = await prisma.botConversation.findUnique({ where: { id: input.conversationId },
      select: { contactProfileId: true, channel: true, subscriberId: true } });
    const profileId = row ? await findConversationDossier(row) : null;
    if (!profileId) return;
    const ensureAvatar = deps.ensureAvatar ?? (await import("./contactAvatar.js")).ensureContactAvatar;
    await ensureAvatar({ profileId, channel: input.channel, subscriberId: input.subscriberId,
      accountId: input.accountId,
      // Instagram: фото из того же ответа профиля. Messenger: дверь фото спросит его сама (отдельное поле).
      ...(input.channel === "INSTAGRAM" && fetchProfile
        ? { remoteUrl: async () => (await fetchProfile(input.subscriberId))?.profilePic ?? null } : {}) });
  } catch {
    // Имя — украшение переписки: ни ошибка, ни отказ Meta не доходят до хода.
  }
}

/**
 * Запуск из хода ядра «в отрыве». Под Vitest молчит, как `scheduleContactAvatar` (lib/contactAvatar.ts): фоновый запрос
 * профиля иначе уходит в подменённую сеть ЧУЖИХ тестов бота (ship #640: 8 наборов красные, «лишний запрос наружу»).
 * Сама дверь `rememberCorePeerNameForConversation` проверяется тестами напрямую.
 */
export function scheduleCorePeerName(input: Parameters<typeof rememberCorePeerNameForConversation>[0]): void {
  if (process.env.VITEST && process.env.CONTACT_AVATAR_IN_TESTS !== "1") return;
  void rememberCorePeerNameForConversation(input).catch(() => undefined);
}
