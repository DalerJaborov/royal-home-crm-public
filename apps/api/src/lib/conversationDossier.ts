import { prisma } from "../db.js";
import { detectClientLanguage } from "../ai/clientLanguage.js";
import { enqueueBackgroundJob } from "../jobs/enqueue.js";
import { automationSwitchOn } from "./automationSwitches.js";
import {
  attachContactProfile,
  identitiesForMessengerChannel,
  resolveContactProfile,
  resolveMergedInto,
  seedContactHistory,
} from "./contactProfiles.js";
import { rememberChatMemory } from "./contactProfileMemory.js";
import { customerConversationSettled } from "./customerTurnSettled.js";
import { lockCustomerNative } from "./customerNativeLock.js";
import { describeError } from "./describeError.js";
import { logSystemError } from "./systemError.js";

/**
 * ДОСЬЕ СОБЕСЕДНИКА У ЧАТОВ БОТА — ОДНА ДВЕРЬ (24.12.2026, поток N2; владелец: «почини досье»).
 *
 * ФАКТ (прод, 30 дней до 24.12): досье заводил только старый путь (messengers/conversationStore.ts); из 317 карточек с
 * перепиской досье было у 17, у 1 123 новых чатов ядра его не было, хотя у 1 072 из них бот уже знал роль, район и бюджет
 * (`BotConversation.leadOnlyPending`). Язык и касания ядро считало (lib/inboundSideEffects.ts), но только при досье.
 *
 * ОПАСНОЕ МЕСТО. `BotConversation.contactProfileId` входит в привязку чата: его смена поднимает ревизию привязки (триггер
 * customer_native_revisions), а ход ядра сверяет `knownContact` (customerAgentClaim / customerAgentContinuation). Запись
 * посреди хода — ход удержан (HELD), клиент без ответа. Триггер и сверки НЕ ослаблены; вместо этого:
 *  1. НОВЫЙ ЧАТ получает досье ПРИ СОЗДАНИИ: `profileForNewConversation` (lib/conversationDossierAtCreate.ts) до вставки строки (lib/customerConversationScope.ts,
 *     `ensureScopedBotConversation`), ссылка ложится в саму вставку. Вставка ревизию привязки не двигает, снимка хода ещё
 *     нет. Сбой досье — чат без досье, ответ идёт как обычно (досье догонит задание после хода).
 *  2. СТАРЫЙ ЧАТ без досье — только когда ход закончен и ответ отправлен (lib/customerTurnSettled.ts): под замком строки
 *     чата (тот же порядок замков, что у приёма хода: сначала чат), с повторной проверкой «досье всё ещё нет» и «хода нет».
 *     Идёт ход — «busy», задание повторит позже.
 *  3. ПОСЛЕ ХОДА в досье ложится то, что бот узнал: роль, район, комнаты, бюджет со слов, имя из профиля канала, история
 *     касаний и языка (при первой привязке), фото профиля. Пишут только функции lib/contactProfiles.ts и
 *     lib/contactProfileMemory.ts (второй копии правил нет). Номер телефона и чужие данные в досье не пишутся.
 *
 * Отвечающий бот ядра досье по-прежнему НЕ читает (lib/customerState.ts, решение о приватности): досье — для людей в CRM.
 * Рубильник «Досье собеседника из чатов» (`chatDossierEnabled`, ВКЛ): выключен — новых досье и записей нет.
 * Ничего здесь не бросает в ход: досье — память, а не условие разговора.
 */
export const CONVERSATION_DOSSIER_JOB = "conversation-dossier";
/** Ход обычно заканчивается за секунды: первая проверка чуть позже, чтобы не ловить его на середине. */
const FIRST_CHECK_DELAY_MS = 15_000;

/**
 * Досье для чата, которого ещё нет (зовётся ДО вставки строки). null — рубильник выключен, канал не даёт признака или
 * досье завести не удалось (журнал пишет сама дверь досье). Никогда не бросает.
 */

type LinkOutcome = { status: "busy" } | { status: "missing" } | { status: "linked" | "current"; profileId: string };

/**
 * ПРИВЯЗАТЬ ДОСЬЕ К СТАРОМУ ЧАТУ — единственное место, где у существующего чата меняется `contactProfileId` автоматически
 * (сторож apps/api/tests/conversation-dossier-one-door.test.ts). Замок строки чата, затем: досье уже есть — его и вернуть;
 * ход идёт или ответ не отправлен — «busy», ничего не пишем.
 */
export async function linkConversationProfile(conversationId: string, profileId: string): Promise<LinkOutcome> {
  return prisma.$transaction(async tx => {
    if (!(await lockCustomerNative(tx, { kind: "bot", id: conversationId }))) return { status: "missing" } as const;
    const [row] = await tx.$queryRaw<Array<{ contactProfileId: string | null }>>`
      SELECT "contactProfileId" FROM "BotConversation" WHERE "id" = ${conversationId}`;
    if (row?.contactProfileId) return { status: "current", profileId: row.contactProfileId } as const;
    if (!(await customerConversationSettled(conversationId, tx))) return { status: "busy" } as const;
    await tx.botConversation.update({ where: { id: conversationId }, data: { contactProfileId: profileId } });
    return { status: "linked", profileId } as const;
  }, { maxWait: 5000, timeout: 10000 });
}

export type DossierSyncOutcome =
  | { status: "busy" }
  | { status: "linked" | "current"; profileId: string }
  | { status: "skipped"; reason: "switch_off" | "conversation_missing" | "no_identity" | "profile_unavailable" };

export interface DossierSyncOptions {
  /** Фото профиля (запрос к каналу). Массовое заполнение его не делает: сотни запросов к Meta разом. */
  avatar?: boolean;
}

/**
 * Привязать (если нужно) и пополнить досье чата. Идемпотентно: повтор даёт ту же привязку, факты с тем же значением не
 * переписываются. «busy» — ход ещё идёт, повторить позже.
 */
export async function syncConversationDossier(conversationId: string, opts: DossierSyncOptions = {}): Promise<DossierSyncOutcome> {
  if (!(await automationSwitchOn("chatDossierEnabled").catch(() => true))) return { status: "skipped", reason: "switch_off" };
  const conversation = await prisma.botConversation.findUnique({ where: { id: conversationId },
    select: { id: true, channel: true, subscriberId: true, accountId: true, name: true, contactProfileId: true,
      leadOnlyPending: true, leadDraft: true, messages: true, createdAt: true, lastMessageAt: true } });
  if (!conversation) return { status: "skipped", reason: "conversation_missing" };
  const identities = identitiesForMessengerChannel(conversation.channel, conversation.subscriberId);
  let profileId = conversation.contactProfileId;
  let linked = false;
  if (!profileId) {
    if (identities.length === 0) return { status: "skipped", reason: "no_identity" };
    // Сначала дешёвая проверка без записи: идёт ход — даже досье не заводим.
    if (!(await customerConversationSettled(conversation.id))) return { status: "busy" };
    const resolved = await resolveContactProfile({ identities });
    if (!resolved) return { status: "skipped", reason: "profile_unavailable" };
    const outcome = await linkConversationProfile(conversation.id, resolved.profileId);
    if (outcome.status === "busy") return outcome;
    if (outcome.status === "missing") return { status: "skipped", reason: "conversation_missing" };
    profileId = outcome.profileId;
    linked = outcome.status === "linked";
  }
  const survivor = await resolveMergedInto(profileId);
  // Имя из профиля канала (WhatsApp, Instagram): слабее названного самим человеком и имени из карточки — их не перебивает.
  await attachContactProfile({ existingProfileId: survivor, identities, name: conversation.name, nameSource: "profile",
    link: async () => undefined });
  if (linked) {
    // Сообщения до привязки досье не считало: переносим их один раз (нижняя граница — переписка хранит последние реплики).
    const inbound = inboundTexts(conversation.messages);
    await seedContactHistory(survivor, { messagesIn: inbound.length,
      languages: inbound.map(text => detectClientLanguage(text)),
      firstSeenAt: conversation.createdAt, lastSeenAt: conversation.lastMessageAt ?? conversation.createdAt });
  }
  await rememberChatMemory({ profileId: survivor, conversationId: conversation.id, operator: conversation.leadOnlyPending,
    draft: conversation.leadDraft });
  // Фото: только при первой привязке. Дальше его берёт ход ядра тем же запросом профиля, что и имя (lib/chatPeerName.ts).
  if (linked && opts.avatar !== false) {
    const { scheduleContactAvatar } = await import("./contactAvatar.js");
    scheduleContactAvatar({ profileId: survivor, channel: conversation.channel, subscriberId: conversation.subscriberId,
      accountId: conversation.accountId });
  }
  return { status: linked ? "linked" : "current", profileId: survivor };
}

/** Тексты входящих реплик сохранённой переписки (форме в Json не доверяем). */
function inboundTexts(raw: unknown): string[] {
  if (!Array.isArray(raw)) return [];
  const out: string[] = [];
  for (const item of raw) {
    if (!item || typeof item !== "object" || Reflect.get(item, "role") !== "user") continue;
    const content = Reflect.get(item, "content");
    out.push(typeof content === "string" ? content : "");
  }
  return out;
}

/**
 * Из хода ядра (lib/customerDmCoreContext.ts), когда сообщение клиента записано: поставить пополнение досье после хода.
 * Ничего не бросает и ход не задерживает: одна вставка (повтор того же чата в очереди — без второй строки).
 */
export async function scheduleConversationDossier(conversationId: string): Promise<void> {
  try {
    if (!(await automationSwitchOn("chatDossierEnabled"))) return;
    await enqueueBackgroundJob({ type: CONVERSATION_DOSSIER_JOB, payload: { version: 1, conversationId }, maxAttempts: 30,
      dedupeKey: `${CONVERSATION_DOSSIER_JOB}:${conversationId}`, runAt: new Date(Date.now() + FIRST_CHECK_DELAY_MS) });
  } catch (err) {
    void logSystemError("background-jobs", `Досье чата: задание после хода не поставлено (переписка ${conversationId}): ${describeError(err)}`,
      { dedupKey: "conversation-dossier-schedule", silent: true, quietPult: true });
  }
}

export interface ChatDossierBackfillStats {
  /** Чатов без досье, просмотрено. */
  scanned: number;
  /** Канал не даёт признака человека (досье заводить не на чем). */
  noIdentity: number;
  /** Идёт ход или ответ не отправлен — пропущено, следующий запуск возьмёт. */
  busy: number;
  /** У чата есть что перенести (память оператора или черновик заявки). */
  withChatData: number;
  /** Привязано (только запись). */
  linked: number;
  /** Не удалось (журнал ошибок). */
  failed: number;
}

/**
 * ЗАПОЛНЕНИЕ ДОСЬЕ СТАРЫХ ЧАТОВ (команда scripts/backfill-chat-dossiers.ts). По умолчанию только считает (ничего не пишет);
 * `apply` — через ту же дверь `syncConversationDossier`, порциями, без фото. Чат с открытым ходом пропускается. Повторный
 * запуск безопасен: берёт только чаты без досье, привязанные уже не трогает.
 */
export async function backfillChatDossiers(opts: { apply?: boolean; batch?: number; limit?: number; pauseMs?: number;
  onBatch?: (stats: ChatDossierBackfillStats) => void } = {}): Promise<ChatDossierBackfillStats> {
  const batch = Math.min(Math.max(opts.batch ?? 100, 1), 500);
  const stats: ChatDossierBackfillStats = { scanned: 0, noIdentity: 0, busy: 0, withChatData: 0, linked: 0, failed: 0 };
  let cursor: string | undefined;
  for (;;) {
    const left = opts.limit !== undefined ? opts.limit - stats.scanned : batch;
    if (left <= 0) break;
    const rows = await prisma.botConversation.findMany({ where: { contactProfileId: null, ...(cursor ? { id: { gt: cursor } } : {}) },
      select: { id: true, channel: true, subscriberId: true, leadOnlyPending: true, leadDraft: true },
      orderBy: { id: "asc" }, take: Math.min(batch, left) });
    if (rows.length === 0) break;
    cursor = rows[rows.length - 1]!.id;
    for (const row of rows) {
      stats.scanned += 1;
      if (identitiesForMessengerChannel(row.channel, row.subscriberId).length === 0) { stats.noIdentity += 1; continue; }
      if (hasChatData(row.leadOnlyPending) || hasChatData(row.leadDraft)) stats.withChatData += 1;
      if (!opts.apply) {
        if (!(await customerConversationSettled(row.id))) stats.busy += 1;
        continue;
      }
      try {
        const outcome = await syncConversationDossier(row.id, { avatar: false });
        if (outcome.status === "busy") stats.busy += 1;
        else if (outcome.status === "linked") stats.linked += 1;
        else if (outcome.status === "skipped" && outcome.reason === "switch_off") return stats;
        else if (outcome.status === "skipped" && outcome.reason !== "conversation_missing") stats.failed += 1;
      } catch (err) {
        stats.failed += 1;
        void logSystemError("contact-profile", `Заполнение досье старых чатов: ${describeError(err)}`,
          { dedupKey: "conversation-dossier-backfill", silent: true, quietPult: true });
      }
    }
    opts.onBatch?.(stats);
    if (opts.pauseMs) await new Promise(resolve => setTimeout(resolve, opts.pauseMs));
  }
  return stats;
}

/** Есть ли в памяти оператора или черновике хоть одно непустое поле (без чтения самих значений в отчёт). */
function hasChatData(raw: unknown): boolean {
  if (!raw || typeof raw !== "object") return false;
  const details = Reflect.get(raw, "details");
  const role = Reflect.get(raw, "role");
  if (typeof role === "string" && role !== "unknown") return true;
  if (details && typeof details === "object" && Object.values(details).some(value => typeof value === "string" && value.trim())) return true;
  return ["intent", "rooms", "districtName", "budgetMax", "budgetMin"].some(key => Reflect.get(raw, key) != null);
}
