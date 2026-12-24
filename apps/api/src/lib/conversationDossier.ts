import { prisma } from "../db.js";
import { detectClientLanguage } from "../ai/clientLanguage.js";
import { enqueueBackgroundJob } from "../jobs/enqueue.js";
import { automationSwitchOn } from "./automationSwitches.js";
import {
  attachContactProfile,
  findConversationDossier,
  identitiesForMessengerChannel,
  resolveContactProfile,
  seedContactHistory,
} from "./contactProfiles.js";
import { rememberChatMemory } from "./contactProfileMemory.js";
import { customerConversationSettled } from "./customerTurnSettled.js";
import { describeError } from "./describeError.js";
import { logSystemError } from "./systemError.js";

/**
 * ДОСЬЕ СОБЕСЕДНИКА У ЧАТОВ БОТА — ОДНА ДВЕРЬ (24.12.2026, поток N2; владелец: «почини досье»).
 *
 * ФАКТ (прод, 30 дней до 24.12): досье заводил только старый путь (messengers/conversationStore.ts); из 317 карточек с
 * перепиской досье было у 17, у 1 123 новых чатов ядра его не было, хотя у 1 072 из них бот уже знал роль, район и бюджет
 * (`BotConversation.leadOnlyPending`). Язык и касания ядро считало (lib/inboundSideEffects.ts), но только при досье.
 *
 * ГЛАВНОЕ ПРАВИЛО (ревью 24.12): `BotConversation.contactProfileId` СУЩЕСТВУЮЩЕГО чата не меняется никогда — ни заданием, ни
 * командой заполнения, ни старым путём. Ссылка входит в привязку чата ядра: её смена поднимает `bindingRevision` (триггер
 * customer_native_revisions), а ревизия сверяется не только в текущем ходе, но и для прошлых реплик бота, выбора «второй»,
 * перезвона, имени и продолжения заявки — бот терял бы историю разговора. Триггер и сверки НЕ ослаблены. Поэтому:
 *  1. НОВЫЙ ЧАТ: ссылка ложится в саму вставку строки (досье найдено ДО транзакции приёма, lib/conversationDossierAtCreate.ts).
 *  2. СТАРЫЙ ЧАТ: досье находится и заводится по признаку канала (ContactIdentity), ссылка чата остаётся пустой. Все читатели
 *     (панель, список, имя, фото, касания) ищут досье одной функцией `findConversationDossier` (lib/contactProfiles.ts).
 *  3. ПОСЛЕ ХОДА в досье ложится то, что бот узнал: роль, район, комнаты, бюджет словами клиента, имя из профиля канала, фото,
 *     история касаний и языка (один раз — когда досье заведено этим чатом). Пишут только функции lib/contactProfiles.ts и
 *     lib/contactProfileMemory.ts (второй копии правил нет). Номер телефона и чужие данные в досье не пишутся.
 * Сторож: apps/api/tests/conversation-dossier-one-door.test.ts.
 *
 * КТО ЧИТАЕТ ФАКТЫ: отвечающий бот ядра — нет (lib/customerState.ts, решение о приватности); люди в CRM — да; старый бот
 * (messengers/conversation.ts) и телефонный робот (telephony/liveVoiceConsultant.ts) — да, через `contactProfileForPrompt`.
 * Поэтому пишется только уверенно разобранное (lib/chatInterest.ts: сумма без единиц и «500-700» без «тыс» не пишутся).
 *
 * Рубильник «Досье собеседника из чатов» (`chatDossierEnabled`, ВКЛ): выключен — нового (ссылка при создании, задание после
 * хода, команда заполнения, фото из хода ядра) нет; старый путь старого бота работает как до 24.12.
 * Ничего здесь не бросает в ход: досье — память, а не условие разговора.
 */
export const CONVERSATION_DOSSIER_JOB = "conversation-dossier";
/** Ход обычно заканчивается за секунды: задание чуть позже, чтобы склеить несколько сообщений подряд в одну запись. */
const FIRST_CHECK_DELAY_MS = 15_000;

export type DossierSyncOutcome =
  | { status: "created" | "current"; profileId: string }
  | { status: "skipped"; reason: "switch_off" | "conversation_missing" | "no_identity" | "profile_unavailable" };

export interface DossierSyncOptions {
  /** Фото профиля (запрос к каналу). Массовое заполнение его не делает: сотни запросов к Meta разом. */
  avatar?: boolean;
}

/**
 * Найти (или завести по признаку канала) досье чата и пополнить его. Строку чата не трогает вовсе — поэтому можно в любой
 * момент, в том числе посреди хода. Идемпотентно: повтор находит то же досье, факты с тем же значением не переписываются,
 * касания засеваются только когда досье заведено этим вызовом.
 */
export async function syncConversationDossier(conversationId: string, opts: DossierSyncOptions = {}): Promise<DossierSyncOutcome> {
  if (!(await automationSwitchOn("chatDossierEnabled").catch(() => true))) return { status: "skipped", reason: "switch_off" };
  const conversation = await prisma.botConversation.findUnique({ where: { id: conversationId },
    select: { id: true, channel: true, subscriberId: true, accountId: true, name: true, contactProfileId: true,
      leadOnlyPending: true, leadDraft: true, messages: true, createdAt: true, lastMessageAt: true } });
  if (!conversation) return { status: "skipped", reason: "conversation_missing" };
  const identities = identitiesForMessengerChannel(conversation.channel, conversation.subscriberId);
  let profileId = await findConversationDossier(conversation);
  let created = false;
  if (!profileId) {
    if (identities.length === 0) return { status: "skipped", reason: "no_identity" };
    const resolved = await resolveContactProfile({ identities });
    if (!resolved) return { status: "skipped", reason: "profile_unavailable" };
    profileId = resolved.profileId;
    created = resolved.created;
  }
  // Имя из профиля канала (WhatsApp, Instagram): слабее названного самим человеком и имени из карточки — их не перебивает.
  // Ссылку чата не ставим: `link` пустой (главное правило выше).
  await attachContactProfile({ existingProfileId: profileId, identities, name: conversation.name, nameSource: "profile",
    link: async () => undefined });
  if (created) {
    // Досье заведено из этого чата: его прошлые входящие никто не считал — переносим один раз (нижняя граница: переписка
    // хранит последние реплики). Найденное готовым досье уже считало своё — второй раз не складываем.
    const inbound = inboundTexts(conversation.messages);
    await seedContactHistory(profileId, { messagesIn: inbound.length,
      languages: inbound.map(text => detectClientLanguage(text)),
      firstSeenAt: conversation.createdAt, lastSeenAt: conversation.lastMessageAt ?? conversation.createdAt });
  }
  await rememberChatMemory({ profileId, conversationId: conversation.id, operator: conversation.leadOnlyPending,
    draft: conversation.leadDraft });
  // Фото: только когда досье заведено здесь. Дальше его берёт ход ядра тем же запросом профиля, что и имя (lib/chatPeerName.ts).
  if (created && opts.avatar !== false) {
    const { scheduleContactAvatar } = await import("./contactAvatar.js");
    scheduleContactAvatar({ profileId, channel: conversation.channel, subscriberId: conversation.subscriberId,
      accountId: conversation.accountId });
  }
  return { status: created ? "created" : "current", profileId };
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
    await enqueueBackgroundJob({ type: CONVERSATION_DOSSIER_JOB, payload: { version: 1, conversationId },
      maxAttempts: CONVERSATION_DOSSIER_ATTEMPTS, dedupeKey: `${CONVERSATION_DOSSIER_JOB}:${conversationId}`,
      runAt: new Date(Date.now() + FIRST_CHECK_DELAY_MS) });
  } catch (err) {
    void logSystemError("background-jobs", `Досье чата: задание после хода не поставлено (переписка ${conversationId}): ${describeError(err)}`,
      { dedupKey: "conversation-dossier-schedule", silent: true, quietPult: true });
  }
}
/** Попыток у задания досье: последняя сдаётся тихо (jobs/conversationDossier.ts), без уведомления руководству. */
export const CONVERSATION_DOSSIER_ATTEMPTS = 5;

export interface ChatDossierBackfillStats {
  /** Чатов без своей ссылки на досье, просмотрено. */
  scanned: number;
  /** Канал не даёт признака человека (досье заводить не на чем). */
  noIdentity: number;
  /** Идёт ход или ответ не отправлен — пропущено, следующий запуск возьмёт. */
  busy: number;
  /** Досье уже есть по признаку канала (только пополнение фактами). */
  found: number;
  /** У чата есть что перенести (память оператора или черновик заявки). */
  withChatData: number;
  /** Досье заведено (только запись). */
  created: number;
  /** Не удалось (журнал ошибок). */
  failed: number;
}

/**
 * ЗАПОЛНЕНИЕ ДОСЬЕ СТАРЫХ ЧАТОВ (команда lib/backfillChatDossiers.ts). По умолчанию только считает (ничего не пишет);
 * `apply` — через ту же дверь `syncConversationDossier`, порциями, без фото. Строку чата не меняет НИКОГДА (главное правило
 * выше), поэтому память бота и видимость чата у агентов (ownBotConversationScope.ts читает ссылку чата) остаются прежними.
 * Чат с открытым ходом всё равно пропускается: досье дописывается после хода, как у задания. Повторный запуск безопасен:
 * досье находится по признаку канала, второе не заводится, касания второй раз не складываются.
 */
export async function backfillChatDossiers(opts: { apply?: boolean; batch?: number; limit?: number; pauseMs?: number;
  /** Только эти чаты (проверка и точечный повтор); по умолчанию — все без своей ссылки. */
  conversationIds?: readonly string[];
  onBatch?: (stats: ChatDossierBackfillStats) => void } = {}): Promise<ChatDossierBackfillStats> {
  const batch = Math.min(Math.max(opts.batch ?? 100, 1), 500);
  const stats: ChatDossierBackfillStats = { scanned: 0, noIdentity: 0, busy: 0, found: 0, withChatData: 0, created: 0, failed: 0 };
  let cursor: string | undefined;
  for (;;) {
    const left = opts.limit !== undefined ? opts.limit - stats.scanned : batch;
    if (left <= 0) break;
    const rows = await prisma.botConversation.findMany({ where: { contactProfileId: null, ...(opts.conversationIds ? { id: { in: [...opts.conversationIds], ...(cursor ? { gt: cursor } : {}) } }
      : cursor ? { id: { gt: cursor } } : {}) },
      select: { id: true, channel: true, subscriberId: true, contactProfileId: true, leadOnlyPending: true, leadDraft: true },
      orderBy: { id: "asc" }, take: Math.min(batch, left) });
    if (rows.length === 0) break;
    cursor = rows[rows.length - 1]!.id;
    for (const row of rows) {
      stats.scanned += 1;
      if (identitiesForMessengerChannel(row.channel, row.subscriberId).length === 0) { stats.noIdentity += 1; continue; }
      if (hasChatData(row.leadOnlyPending) || hasChatData(row.leadDraft)) stats.withChatData += 1;
      if (await findConversationDossier(row)) stats.found += 1;
      if (!(await customerConversationSettled(row.id))) { stats.busy += 1; continue; }
      if (!opts.apply) continue;
      try {
        const outcome = await syncConversationDossier(row.id, { avatar: false });
        if (outcome.status === "created") stats.created += 1;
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
