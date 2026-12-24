/**
 * КОД ВХОДА — ЕДИНСТВЕННЫЙ СПОСОБ ВОЙТИ БЕЗ КЛЮЧА УСТРОЙСТВА (19.10.2026).
 *
 * Владелец: «удали пароли полностью, вход только по СМС; если СМС не работает —
 * код через нашего Telegram-бота». Пароля в CRM больше нет: сотрудник вводит
 * свой номер, получает шесть цифр и входит. Тот же код подтверждает личность
 * перед Настройками (routes/auth.ts, /step-up).
 *
 * Куда уходит код (19.10.2026, второе решение владельца: «сначала пуш, он бесплатный»):
 *  - ПУШ на «живые» устройства сотрудника (подписка живого сеанса, не старше 30 дней,
 *    не больше трёх самых свежих; 23.12.2026 — подписка привязана к сеансу). Сервис-воркер подтверждает доставку (POST /auth/login/code-ack); если
 *    за 10 секунд подтверждения нет — тот же код уходит СМС (а при её отказе в
 *    Telegram). Нет живых устройств или пуш не принят ни одной подпиской — сразу СМС;
 *  - СМС на номер из учётки (провайдер из Настроек → Каналы → СМС);
 *  - не отправилось или сотрудник сам попросил — в личный чат с CRM-ботом
 *    Telegram, если он привязан (Agent.telegramChatId). Бот бесплатный и от
 *    баланса СМС не зависит.
 *
 * Правила кода:
 *  - шесть цифр из crypto.randomInt, живёт 5 минут, одноразовый;
 *  - в базе только HMAC кода — утечка таблицы не даёт войти;
 *  - 5 неверных попыток гасят код, нужен новый;
 *  - новый код — не чаще раза в минуту независимо от канала, не больше 5 за час: каждая
 *    СМС стоит денег, а кнопка «Отправить ещё раз» под пальцем;
 *  - действует только последний выданный код;
 *  - (23.12.2026) пауза, часовой предел и «последний код» считаются по источнику запроса:
 *    знакомое устройство — своим запасом, незнакомые — общим; плюс суточные пределы
 *    (UNTRUSTED_CODES_PER_DAY, UNTRUSTED_WRONG_PER_DAY, TRUSTED_WRONG_PER_DAY).
 *
 * Код получает только номер, записанный в АКТИВНОЙ учётке сотрудника: на чужой
 * номер не уходит ничего (routes/auth.ts отвечает ему так же, как своему, чтобы
 * по ответу нельзя было узнать, чей номер есть в CRM).
 */
import { createHash, createHmac, randomBytes, randomInt } from "node:crypto";
import { prisma } from "../db.js";
import { secretsMatch } from "./secretCompare.js";
import { sendSms } from "./sms/index.js";
import { toSmsPhone } from "./sms/phone.js";
import { sendMessage as sendTelegramMessage } from "../telegram/api.js";
import { sendLoginCodePush, type PushSubscriptionRow } from "../push.js";
import { logSystemError } from "./systemError.js";
import { noteLoginCodeDayLimit, noteLoginCodeRefusal } from "./loginCodeWatch.js";
import { SESSION_INACTIVITY_MS } from "./sessions.js";

export const LOGIN_SMS_CODE_TTL_MS = 5 * 60 * 1000;
export const LOGIN_SMS_MAX_ATTEMPTS = 5;
export const LOGIN_SMS_RESEND_MS = 60 * 1000;
export const LOGIN_SMS_PER_HOUR = 5;
const TELEGRAM_TIMEOUT_MS = 15_000;
const DAY_MS = 24 * 60 * 60 * 1000;

/**
 * СУТОЧНЫЕ ПРЕДЕЛЫ (23.12.2026). Счёт раздельный: знакомое устройство (с него уже входили в эту
 * учётку) — своим запасом, все незнакомые устройства и привязка Telegram — общим. Незнакомые
 * тормозятся первыми, а чужие запросы и ошибки не тратят запас устройства сотрудника.
 *  - кодов на незнакомые устройства за сутки (каждый может стоить СМС);
 *  - неверных кодов с незнакомых устройств за сутки, по всем кодам вместе;
 *  - неверных кодов с одного знакомого устройства за сутки.
 * Снимает блок директор («Сбросить блок входа по коду», resetLoginCodeBlock) или само время.
 */
export const UNTRUSTED_CODES_PER_DAY = 10;
export const UNTRUSTED_WRONG_PER_DAY = 10;
export const TRUSTED_WRONG_PER_DAY = 20;

/** Откуда запросили или вводят код: ключ счёта и знакомое ли это устройство. */
export type CodeSource = { key: string; trusted: boolean };

/** Незнакомое устройство (и всё, что не смогли опознать): самый строгий счёт. */
export const UNTRUSTED_SOURCE: CodeSource = Object.freeze({ key: "new", trusted: false });

/**
 * Источник по случайному id устройства (заголовок X-Device-Id, lib/deviceKey.ts::clientDeviceId):
 * знакомое — если с этого id уже был вход в эту учётку и сеанс не отозван удалённо (24.12.2026). id хранится
 * в браузере сотрудника и снаружи не виден; в базу кода пишется только его хеш.
 */
const DEVICE_UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const TRUSTED_CLOSE_REASONS = new Set(["logout", "idle", "evicted"]);
/** Знакомое устройство, не работавшее дольше этого срока, снова считается незнакомым. */
export const TRUSTED_DEVICE_IDLE_MS = 90 * DAY_MS;

export async function codeSourceFor(agentId: string, deviceId: string | null | undefined): Promise<CodeSource> {
  const id = deviceId?.trim().slice(0, 100);
  if (!id) return UNTRUSTED_SOURCE;
  // Только случайный id формата UUID (lib/deviceId.ts на вебе): старые ключи по браузеру
  // («chrome|windows», «unknown») одинаковы у тысяч устройств и доверия не дают (24.12.2026).
  if (!DEVICE_UUID.test(id)) return UNTRUSTED_SOURCE;
  const known = await prisma.session.findUnique({
    where: { agentId_deviceKey: { agentId, deviceKey: id } },
    select: { revokedAt: true, revokeReason: true, lastSeenAt: true },
  });
  // Сеанс создаётся только завершённым входом (routes/auth.ts::issueSession). Доверие — пока он
  // жив или закрыт обычным путём (выход, неактивность, вытеснение новым устройством); отозванный
  // удалённо (потеря телефона, «выйти везде», увольнение) или старый закрытый без причины — нет.
  // И не дольше TRUSTED_DEVICE_IDLE_MS с последней работы.
  if (!known) return UNTRUSTED_SOURCE;
  if (known.revokedAt && !TRUSTED_CLOSE_REASONS.has(known.revokeReason ?? "")) return UNTRUSTED_SOURCE;
  if (Date.now() - known.lastSeenAt.getTime() > TRUSTED_DEVICE_IDLE_MS) return UNTRUSTED_SOURCE;
  return { key: `dev:${createHash("sha256").update(id).digest("hex").slice(0, 32)}`, trusted: true };
}

/** Привязка Telegram по номеру: устройства нет, счёт — с незнакомыми. */
export function telegramLinkCodeSource(telegramUserId: string): CodeSource {
  return { key: `tg:${telegramUserId.slice(0, 40)}`, trusted: false };
}

type DayRow = { createdAt: Date; attempts: number };
type CodeDb = Pick<typeof prisma, "loginSmsCode">;

/** Строки кодов за сутки в счёте источника: знакомое устройство — своё, незнакомые — все вместе. */
async function dayRows(db: CodeDb, agentId: string, source: CodeSource): Promise<DayRow[]> {
  const since = new Date(Date.now() - DAY_MS);
  return db.loginSmsCode.findMany({
    where: source.trusted
      ? { agentId, createdAt: { gte: since }, source: source.key }
      : { agentId, createdAt: { gte: since }, source: { not: null }, NOT: { source: { startsWith: "dev:" } } },
    orderBy: { createdAt: "asc" },
    select: { createdAt: true, attempts: true },
  });
}

/** Вверх до следующей минуты: экран показывает ЧЧ:ММ без секунд и не должен звать раньше срока. */
function ceilMinute(ms: number): number {
  return Math.floor(ms / 60_000) * 60_000 + 60_000;
}

export type DayBlock = { reason: "day-codes" | "day-wrong"; untilMs: number; error: string };

const DAY_WRONG_ERROR_UNTRUSTED =
  "Слишком много неверных кодов за сутки. Войдите с устройства, где вы уже входили, или обратитесь к директору";
const DAY_WRONG_ERROR_TRUSTED = "Слишком много неверных кодов за сутки на этом устройстве. Обратитесь к директору";
const DAY_CODES_ERROR =
  "С нового устройства сегодня запрашивали слишком много кодов. Войдите с устройства, где вы уже входили, или обратитесь к директору";

/**
 * Закрыт ли вход по коду для этого источника на сутки: неверных кодов набралось до предела
 * (по всем кодам вместе), а у незнакомых ещё и выданных кодов. Срок — когда самая ранняя
 * строка, державшая предел, выйдет из суточного окна.
 */
export async function loginCodeDayBlock(
  db: CodeDb,
  agentId: string,
  source: CodeSource,
  opts: { forIssue: boolean }
): Promise<DayBlock | null> {
  const rows = await dayRows(db, agentId, source);
  const wrongLimit = source.trusted ? TRUSTED_WRONG_PER_DAY : UNTRUSTED_WRONG_PER_DAY;
  let wrong = rows.reduce((sum, row) => sum + row.attempts, 0);
  if (wrong >= wrongLimit) {
    let i = 0;
    while (i < rows.length && wrong - rows[i].attempts >= wrongLimit) wrong -= rows[i++].attempts;
    return {
      reason: "day-wrong",
      untilMs: ceilMinute(rows[i].createdAt.getTime() + DAY_MS),
      error: source.trusted ? DAY_WRONG_ERROR_TRUSTED : DAY_WRONG_ERROR_UNTRUSTED,
    };
  }
  if (opts.forIssue && !source.trusted && rows.length >= UNTRUSTED_CODES_PER_DAY) {
    const holder = rows[rows.length - UNTRUSTED_CODES_PER_DAY];
    return { reason: "day-codes", untilMs: ceilMinute(holder.createdAt.getTime() + DAY_MS), error: DAY_CODES_ERROR };
  }
  return null;
}

export type LoginCodeChannel = "push" | "sms" | "telegram";
/** Шаг доставки: «push-legacy» — подписки без сеанса, последним (см. legacyPushLastResortEnabled). */
type DeliveryStep = LoginCodeChannel | "push-legacy";

/** Сколько ждём подтверждения доставки пуша, прежде чем слать запасную СМС. Тесты подменяют.
 *  30 с, а не 10 (владелец 20.10.2026): отсчёт на экране читался как срок на ввод кода. */
export const pushFallback = { delayMs: 30_000 };
export const PUSH_FALLBACK_SEC = 30;
export const LIVE_SUBSCRIPTION_MAX_AGE_MS = 30 * 24 * 60 * 60 * 1000;
export const LIVE_SUBSCRIPTIONS_MAX = 3;

function hashAck(token: string): string {
  return createHash("sha256").update(token).digest("hex");
}

/**
 * Подписки без сеанса (зарегистрированы до 23.12.2026) — последний запасной путь для кода входа:
 * только если СМС и Telegram не доставили код. Так переход не оставляет без кода того, у кого
 * пуш — единственная дорога, а сам путь закрывается сам: подтверждение доставки больше не продлевает
 * подписку без живого сеанса, и через 30 дней без открытия CRM она перестаёт считаться живой.
 * Выключить раньше: LOGIN_PUSH_LEGACY_LAST_RESORT=0 в окружении сервера.
 */
export function legacyPushLastResortEnabled(): boolean {
  return process.env.LOGIN_PUSH_LEGACY_LAST_RESORT !== "0";
}

export type CodeSubscriptions = {
  /** Подписки живых сеансов этого сотрудника: на них код уходит первым. */
  bound: PushSubscriptionRow[];
  /** Подписки без сеанса (до 23.12.2026): только последний запасной путь. */
  legacy: PushSubscriptionRow[];
};

/**
 * Куда можно прислать код пушем. Подписка с сеансом годится, только пока жив сам сеанс
 * (не отозван, не протух по неактивности): устройство, с которого вышли, кодов не получает.
 * В каждой группе — свежие по coalesce(lastSeenAt, createdAt) не старше 30 дней, не больше трёх.
 */
export async function loadCodeSubscriptions(agentId: string): Promise<CodeSubscriptions> {
  const agent = await prisma.agent.findUnique({ where: { id: agentId }, select: { pushDisabled: true } });
  if (!agent || agent.pushDisabled) return { bound: [], legacy: [] };
  const subs = await prisma.pushSubscription.findMany({ where: { agentId } });
  const sessionIds = [...new Set(subs.map((sub) => sub.sessionId).filter((id): id is string => !!id))];
  const liveSessions = sessionIds.length
    ? await prisma.session.findMany({
        where: { id: { in: sessionIds }, agentId, revokedAt: null, lastSeenAt: { gte: new Date(Date.now() - SESSION_INACTIVITY_MS) } },
        select: { id: true },
      })
    : [];
  const live = new Set(liveSessions.map((row) => row.id));
  const edge = Date.now() - LIVE_SUBSCRIPTION_MAX_AGE_MS;
  const freshest = (list: typeof subs) =>
    list
      .map((sub) => ({ sub, seen: (sub.lastSeenAt ?? sub.createdAt).getTime() }))
      .filter((x) => x.seen >= edge)
      .sort((a, b) => b.seen - a.seen)
      .slice(0, LIVE_SUBSCRIPTIONS_MAX)
      .map((x) => x.sub);
  return {
    bound: freshest(subs.filter((sub) => !!sub.sessionId && live.has(sub.sessionId))),
    legacy: freshest(subs.filter((sub) => !sub.sessionId)),
  };
}

/** «Живые» подписки для кода входа: только подписки живых сеансов. */
export async function loadLiveSubscriptions(agentId: string): Promise<PushSubscriptionRow[]> {
  return (await loadCodeSubscriptions(agentId)).bound;
}

function hashCode(agentId: string, code: string): string {
  return createHmac("sha256", process.env.JWT_ACCESS_SECRET ?? "")
    .update(`${agentId}:${code}`)
    .digest("hex");
}

/** Номер для подсказки на экране: •• ••• 06 61. */
/** Код не найден в источнике этого устройства (24.12.2026): одинаково для сотрудника и номера без учётки. */
export const OTHER_DEVICE_CODE_ERROR =
  "Код истёк или запрошен на другом устройстве. Введите его там, где запрашивали, или запросите новый код здесь";

const TOO_MANY_ATTEMPTS_ERROR = "Слишком много неверных попыток. Запросите новый код";
const RESEND_ERROR = "Код уже отправлен. Дождитесь окончания таймера перед повторной отправкой.";

/** Блок «5 кодов за час»: снимется, когда самый ранний из пяти выйдет из окна; вверх до минуты. */
function hourBlock(fifthNewestMs: number) {
  const rawUntil = fifthNewestMs + 60 * 60 * 1000;
  return {
    ok: false as const,
    error: "Слишком много кодов за час. Попробуйте позже или обратитесь к директору",
    blockedUntilMs: Math.floor(rawUntil / 60_000) * 60_000 + 60_000,
    blockReason: "hour" as const,
  };
}

/**
 * НОМЕР БЕЗ УЧЁТКИ ОТВЕЧАЕТ ТЕМИ ЖЕ ПРЕДЕЛАМИ, ЧТО СОТРУДНИК С НЕЗНАКОМОГО УСТРОЙСТВА (23–24.12.2026):
 * пауза до повтора, 5 кодов за час, суточные пределы кодов и неверных вводов, 5 попыток на код, «код
 * истёк» через 5 минут. Иначе по ответам видно, есть ли учётка. Код никуда не уходит.
 * Токен входа подписан на «подставной id» — UUID из HMAC номера (unknownPhoneSubject): он не отличается
 * от id сотрудника, постоянен для номера (потолок частоты ввода в app.ts считается так же, как у
 * сотрудника), и по нему проверка ввода находит счёт этого номера. Счёт — в памяти процесса,
 * не больше UNKNOWN_PHONE_KEYS_MAX номеров; перезапуск сервера его обнуляет (как и потолки в app.ts).
 */
type UnknownPhoneState = { phone: string; issues: number[]; wrong: number[]; attempts: number; expiresAt: number };
const unknownPhones = new Map<string, UnknownPhoneState>();
const UNKNOWN_PHONE_KEYS_MAX = 5000;

export function unknownPhoneSubject(phone: string): string {
  const hex = createHmac("sha256", process.env.JWT_ACCESS_SECRET ?? "")
    .update(`unknown-phone:${phone.replace(/\D/g, "").slice(-9)}`)
    .digest("hex");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-4${hex.slice(13, 16)}-${"89ab"[parseInt(hex[16], 16) % 4]}${hex.slice(17, 20)}-${hex.slice(20, 32)}`;
}

function unknownPhoneState(subject: string, now: number): UnknownPhoneState | undefined {
  const state = unknownPhones.get(subject);
  if (!state) return undefined;
  state.issues = state.issues.filter((t) => now - t < DAY_MS && t <= now);
  state.wrong = state.wrong.filter((t) => now - t < DAY_MS && t <= now);
  return state;
}

function rememberUnknownPhone(subject: string, state: UnknownPhoneState, now: number): void {
  unknownPhones.delete(subject);
  if (unknownPhones.size >= UNKNOWN_PHONE_KEYS_MAX) {
    for (const [k, s] of unknownPhones) {
      if (Math.max(s.issues[0] ?? 0, s.wrong.at(-1) ?? 0) <= now - DAY_MS) unknownPhones.delete(k);
    }
    while (unknownPhones.size >= UNKNOWN_PHONE_KEYS_MAX) unknownPhones.delete(unknownPhones.keys().next().value!);
  }
  unknownPhones.set(subject, state);
}

/** Суточный блок номера без учётки — те же правила и тексты, что loginCodeDayBlock для незнакомых устройств. */
function unknownPhoneDayBlock(state: UnknownPhoneState, forIssue: boolean): DayBlock | null {
  if (state.wrong.length >= UNTRUSTED_WRONG_PER_DAY) {
    const holder = state.wrong[state.wrong.length - UNTRUSTED_WRONG_PER_DAY];
    return { reason: "day-wrong", untilMs: ceilMinute(holder + DAY_MS), error: DAY_WRONG_ERROR_UNTRUSTED };
  }
  if (forIssue && state.issues.length >= UNTRUSTED_CODES_PER_DAY) {
    const holder = state.issues[UNTRUSTED_CODES_PER_DAY - 1];
    return { reason: "day-codes", untilMs: ceilMinute(holder + DAY_MS), error: DAY_CODES_ERROR };
  }
  return null;
}

export function issueUnknownPhoneCode(
  phone: string,
  now = Date.now()
):
  | { ok: true; subject: string }
  | { ok: false; error: string; retryAfterSec?: number; blockedUntilMs?: number; blockReason?: "hour" | DayBlock["reason"] } {
  const subject = unknownPhoneSubject(phone);
  const state = unknownPhoneState(subject, now) ?? { phone, issues: [], wrong: [], attempts: 0, expiresAt: 0 };
  const latest = state.issues[0];
  if (latest !== undefined && now - latest < LOGIN_SMS_RESEND_MS) {
    return { ok: false, error: RESEND_ERROR, retryAfterSec: Math.ceil((LOGIN_SMS_RESEND_MS - (now - latest)) / 1000) };
  }
  const hour = state.issues.filter((t) => now - t < 60 * 60 * 1000);
  if (hour.length >= LOGIN_SMS_PER_HOUR) return hourBlock(hour[LOGIN_SMS_PER_HOUR - 1]);
  const dayBlock = unknownPhoneDayBlock(state, true);
  if (dayBlock) return { ok: false, error: dayBlock.error, blockedUntilMs: dayBlock.untilMs, blockReason: dayBlock.reason };
  state.issues.unshift(now);
  state.attempts = 0;
  state.expiresAt = now + LOGIN_SMS_CODE_TTL_MS;
  rememberUnknownPhone(subject, state, now);
  return { ok: true, subject };
}

/** Ввод кода по токену номера без учётки: тот же порядок отказов, что у verifyLoginCode. phone — для потолка неудач. */
export function verifyUnknownPhoneCode(subject: string, now = Date.now()): { error: string; phone?: string } {
  const state = unknownPhoneState(subject, now);
  if (!state) return { error: "Неверный код" };
  const dayBlock = unknownPhoneDayBlock(state, false);
  if (dayBlock) return { error: dayBlock.error, phone: state.phone };
  if (now > state.expiresAt) return { error: OTHER_DEVICE_CODE_ERROR, phone: state.phone };
  if (state.attempts >= LOGIN_SMS_MAX_ATTEMPTS) return { error: TOO_MANY_ATTEMPTS_ERROR, phone: state.phone };
  state.attempts += 1;
  state.wrong.push(now);
  return { error: "Неверный код", phone: state.phone };
}

export function maskPhoneForHint(phone: string): string {
  const d = phone.replace(/\D/g, "");
  return d.length >= 4 ? `•• ••• ${d.slice(-4, -2)} ${d.slice(-2)}` : "••••";
}

/**
 * Код в ответе сервера — только на локальном стенде и в e2e, чтобы войти без
 * провайдера. На проде запрещено дважды: здесь (NODE_ENV) и в env-check.ts,
 * который не даёт серверу стартовать с этой переменной в production.
 */
export function devCodeEchoEnabled(): boolean {
  return process.env.LOGIN_CODE_DEV_ECHO === "1" && process.env.NODE_ENV !== "production";
}

export type IssueResult =
  | { ok: true; channel: LoginCodeChannel; devCode?: string; fallbackAfterSec?: number; resendAfterSec?: number }
  | { ok: false; error: string; retryAfterSec?: number; blockedUntilMs?: number; blockReason?: "hour" | DayBlock["reason"] };

export type CodeAgent = { id: string; phone: string; telegramChatId: string | null };

export type CodePurpose = "login" | "step-up" | "telegram-link";

/** Назначение в базе (LoginSmsCode.purpose): вход и подтверждение личности — одно «login», привязка — своё. */
function codeKind(purpose: CodePurpose): "login" | "telegram-link" {
  return purpose === "telegram-link" ? "telegram-link" : "login";
}

/** Текст кода по назначению. Код привязки Telegram вводят в чате с ботом — ему своя строка, без «никогда не спрашивают». */
export function codeText(purpose: CodePurpose, code: string): { text: string; journal: string; pushTitle: string } {
  if (purpose === "telegram-link") {
    return {
      text: `Royal Home CRM: код привязки Telegram ${code}. Никому его не сообщайте.`,
      journal: "Royal Home CRM: код привязки Telegram ••••••",
      pushTitle: "Код привязки Telegram",
    };
  }
  // Текст у входа и подтверждения один (одна часть СМС), а в журнале СМС они различимы: по нему видно, сколько
  // денег уходит на вход, а сколько на подтверждение личности перед Настройками (разбор 24.12.2026, п.6 потока R).
  return {
    text: `Royal Home CRM: код ${code}. Никому его не сообщайте.`,
    journal: purpose === "step-up" ? "Royal Home CRM: код подтверждения ••••••" : "Royal Home CRM: код входа ••••••",
    pushTitle: "Код входа Royal Home CRM",
  };
}

async function deliver(
  agent: CodeAgent,
  channel: "sms" | "telegram",
  code: string,
  purpose: CodePurpose = "login"
): Promise<{ ok: true } | { ok: false; error: string }> {
  const { text, journal } = codeText(purpose, code);
  if (channel === "sms") {
    const sent = await sendSms({
      phone: agent.phone,
      text,
      journalText: journal,
      purpose: "LOGIN_CODE",
      agentId: agent.id,
    });
    return sent.ok ? { ok: true } : { ok: false, error: sent.error };
  }
  if (!agent.telegramChatId) return { ok: false, error: "Telegram не привязан к учётке" };
  if (process.env.VITEST) return { ok: true };
  let timer: NodeJS.Timeout | undefined;
  try {
    await Promise.race([
      sendTelegramMessage(agent.telegramChatId, text),
      new Promise((_, reject) => {
        timer = setTimeout(() => reject(new Error("бот не ответил за 15 с")), TELEGRAM_TIMEOUT_MS);
      }),
    ]);
    return { ok: true };
  } catch (err) {
    return { ok: false, error: `Telegram: ${err instanceof Error ? err.message : String(err)}` };
  } finally {
    clearTimeout(timer);
  }
}

export interface IssueOptions {
  /**
   * «step-up» — код подтверждения личности перед Настройками (routes/auth.ts).
   * Он защищает ровно от «чужого у открытой сессии», поэтому пушем — на те же
   * устройства, где сессия и открыта, — не уходит (аудит безопасности 17.11.2026, S2).
   */
  purpose?: CodePurpose;
  /** Подписка устройства, которое просит код (для step-up без других каналов). */
  excludePushEndpoint?: string;
  /**
   * Откуда запрос (codeSourceFor). Пределы выдачи, пауза перед повтором и «действует только
   * последний код» считаются в своём источнике: запрос с чужого устройства не гасит код,
   * выданный сотруднику на его устройстве. Не задан — незнакомое устройство.
   */
  source?: CodeSource;
}

/**
 * Куда можно прислать код, кроме пуша: СМС (номер таджикский — провайдер шлёт
 * только по Таджикистану, lib/sms/phone.ts) или привязанный Telegram.
 */
export function hasNonPushCodeChannel(agent: CodeAgent): boolean {
  return toSmsPhone(agent.phone) !== null || !!agent.telegramChatId;
}

/**
 * Выдать код. `channel` не задан — пуш (если есть живые устройства), затем СМС, затем
 * Telegram; повторный запрос без канала после пуша — сразу СМС, не второй пуш.
 * Задан — только в этот канал (кнопка «Прислать в Telegram»).
 *
 * Подтверждение личности (`purpose: "step-up"`) — без пуша: СМС, затем Telegram.
 * Исключение — у сотрудника нет ни таджикского номера, ни Telegram: тогда пуш
 * остаётся единственной дорогой, но не на устройство, которое код просит
 * (`excludePushEndpoint`), — иначе человек остался бы вовсе без кода.
 */
export async function issueLoginCode(agent: CodeAgent, channel?: LoginCodeChannel, options: IssueOptions = {}): Promise<IssueResult> {
  const code = String(randomInt(0, 1_000_000)).padStart(6, "0");
  const purpose: CodePurpose = options.purpose ?? "login";
  const source = options.source ?? UNTRUSTED_SOURCE;
  // Код привязки Telegram (ревью 25.11.2026) — как подтверждение личности: доказать нужно владение номером
  // (СМС), а не открытую сессию, поэтому пушем — только если другого пути нет.
  const stepUp = purpose === "step-up" || purpose === "telegram-link";
  const pushAllowed = !channel && !(stepUp && hasNonPushCodeChannel(agent));
  const candidates: CodeSubscriptions = pushAllowed ? await loadCodeSubscriptions(agent.id) : { bound: [], legacy: [] };
  if (stepUp && options.excludePushEndpoint) {
    candidates.bound = candidates.bound.filter((sub) => sub.endpoint !== options.excludePushEndpoint);
    candidates.legacy = candidates.legacy.filter((sub) => sub.endpoint !== options.excludePushEndpoint);
  }
  const candidateSubs = candidates.bound;
  const lastResortSubs = !channel && legacyPushLastResortEnabled() ? candidates.legacy : [];
  // Reserve before any provider call, under a per-agent database lock. Two tabs
  // (or API processes) must not both pass the cooldown and issue different codes.
  const reserved = await prisma.$transaction(async (tx) => {
    await tx.$queryRaw`SELECT id FROM "Agent" WHERE id = ${agent.id} FOR UPDATE`;
    const now = Date.now();
    const recent = await tx.loginSmsCode.findMany({
      where: { agentId: agent.id, source: source.key, createdAt: { gte: new Date(now - 60 * 60 * 1000) } },
      orderBy: { createdAt: "desc" },
      select: { createdAt: true, channel: true },
    });
    // После общей паузы повтор доставляем сразу СМС, а не вторым пушем.
    const afterPush = recent[0]?.channel === "push" && now - recent[0].createdAt.getTime() < LOGIN_SMS_CODE_TTL_MS;
    const liveSubs = channel || afterPush ? [] : candidateSubs;
    const wanted: LoginCodeChannel = channel ?? (liveSubs.length > 0 ? "push" : "sms");
    const latest = recent[0];
    if (latest && now - latest.createdAt.getTime() < LOGIN_SMS_RESEND_MS) {
      const retryAfterSec = Math.ceil((LOGIN_SMS_RESEND_MS - (now - latest.createdAt.getTime())) / 1000);
      return { ok: false as const, error: RESEND_ERROR, retryAfterSec };
    }
    if (recent.length >= LOGIN_SMS_PER_HOUR) {
      // Блок снимется, когда самый ранний из пяти кодов выйдет из часового окна
      // (recent — от новых к старым, пятый с краю и есть «самый ранний из пяти»).
      // Вверх до следующей минуты: экран показывает ЧЧ:ММ без секунд и не должен звать раньше срока.
      return hourBlock(recent[LOGIN_SMS_PER_HOUR - 1].createdAt.getTime());
    }
    const dayBlock = await loginCodeDayBlock(tx, agent.id, source, { forIssue: true });
    if (dayBlock) {
      return { ok: false as const, error: dayBlock.error, blockedUntilMs: dayBlock.untilMs, blockReason: dayBlock.reason };
    }

    const order: DeliveryStep[] = channel
      ? [channel]
      : [
          ...(liveSubs.length > 0 ? (["push"] as const) : []),
          "sms",
          ...(agent.telegramChatId ? (["telegram"] as const) : []),
          ...(lastResortSubs.length > 0 ? (["push-legacy"] as const) : []),
        ];
    const ackToken = wanted === "push" || order.includes("push-legacy") ? randomBytes(24).toString("base64url") : null;
    const row = await tx.loginSmsCode.create({
      data: {
        agentId: agent.id,
        codeHash: hashCode(agent.id, code),
        purpose: codeKind(purpose),
        source: source.key,
        channel: wanted,
        expiresAt: new Date(now + LOGIN_SMS_CODE_TTL_MS),
        ...(ackToken ? { ackTokenHash: hashAck(ackToken) } : {}),
      },
      select: { id: true },
    });
    return { ok: true as const, rowId: row.id, order, liveSubs, wanted, ackToken, reservedAt: now };
  });
  if (!reserved.ok) {
    if (reserved.blockReason === "hour") noteLoginCodeRefusal(agent.id, "hour-limit");
    else if (reserved.blockReason) noteLoginCodeRefusal(agent.id, "day-limit");
    return reserved;
  }
  const { rowId, order, liveSubs, wanted, ackToken } = reserved;
  const resendAfterSec = () => Math.max(0, Math.ceil((reserved.reservedAt + LOGIN_SMS_RESEND_MS - Date.now()) / 1000));
  const errors: string[] = [];
  try {
    for (const ch of order) {
      await prisma.loginSmsCode.updateMany({ where: { id: rowId }, data: { channel: ch === "push-legacy" ? "push" : ch } });
      if (ch === "push" || ch === "push-legacy") {
        const accepted = await sendLoginCodePush(ch === "push" ? liveSubs : lastResortSubs, {
          kind: "login-code",
          code,
          ackToken,
          title: codeText(purpose, code).pushTitle,
          body: `${code} — никому не сообщайте`,
          tag: "login-code",
        }).catch((err) => {
          void logSystemError("api", `Код входа пушем не отправлен: ${err instanceof Error ? err.message : String(err)}`);
          return 0;
        });
        if (accepted > 0) {
          scheduleSmsFallback(agent, rowId, code, purpose);
          return {
            ok: true,
            channel: "push",
            fallbackAfterSec: PUSH_FALLBACK_SEC,
            resendAfterSec: resendAfterSec(),
            ...(devCodeEchoEnabled() ? { devCode: code } : {}),
          };
        }
        errors.push("пуш не принят устройствами");
        continue;
      }
      const sent = await deliver(agent, ch, code, purpose);
      if (sent.ok) return { ok: true, channel: ch, resendAfterSec: resendAfterSec(), ...(devCodeEchoEnabled() ? { devCode: code } : {}) };
      errors.push(sent.error);
    }
    // Стенд без провайдера: код всё равно действует, его отдаёт ответ сервера.
    if (devCodeEchoEnabled()) {
      await prisma.loginSmsCode.updateMany({
        where: { id: rowId }, data: { channel: wanted === "push" ? "sms" : wanted },
      });
      return { ok: true, channel: wanted === "push" ? "sms" : wanted, devCode: code, resendAfterSec: resendAfterSec() };
    }
    // All transports refused: release the reservation, allowing a real retry.
    await prisma.loginSmsCode.deleteMany({ where: { id: rowId } });
    noteLoginCodeRefusal(agent.id, "send-failed");
    return { ok: false, error: `Не удалось отправить код: ${errors.join("; ")}` };
  } catch (err) {
    await prisma.loginSmsCode.deleteMany({ where: { id: rowId } });
    throw err;
  }
}

/**
 * Запасная СМС: через pushFallback.delayMs, если доставку пуша никто не подтвердил и
 * код ещё не использован, тот же код уходит СМС, при её отказе — в Telegram. Таймер
 * живёт в процессе: перезапуск сервера его теряет — это допустимо, у человека есть
 * «Отправить ещё раз».
 */
export function scheduleSmsFallback(agent: CodeAgent, rowId: string, code: string, purpose: CodePurpose = "login"): void {
  const timer = setTimeout(() => {
    void runSmsFallback(agent, rowId, code, purpose).catch((err) =>
      logSystemError("api", `Запасная СМС с кодом входа не отправлена: ${err instanceof Error ? err.message : String(err)}`)
    );
  }, pushFallback.delayMs);
  timer.unref?.();
}

export async function runSmsFallback(agent: CodeAgent, rowId: string, code: string, purpose: CodePurpose = "login"): Promise<void> {
  const row = await prisma.loginSmsCode.findUnique({ where: { id: rowId } });
  if (!row || row.ackedAt || row.consumedAt || row.fallbackSentAt || row.expiresAt.getTime() < Date.now()) return;
  // «Последний» — в своём источнике: чужой запрос с другого устройства не отменяет запасную СМС сотруднику.
  const latest = await prisma.loginSmsCode.findFirst({ where: { agentId: agent.id, purpose: row.purpose, source: row.source }, orderBy: { createdAt: "desc" }, select: { id: true } });
  if (latest?.id !== rowId) return;
  // Условно: два срабатывания подряд не отправят две СМС.
  const claimed = await prisma.loginSmsCode.updateMany({
    where: { id: rowId, ackedAt: null, consumedAt: null, fallbackSentAt: null },
    data: { fallbackSentAt: new Date() },
  });
  if (claimed.count === 0) return;
  const errors: string[] = [];
  for (const ch of ["sms", ...(agent.telegramChatId ? (["telegram"] as const) : [])] as const) {
    // A newer request/verification may finish while the previous provider waits.
    const current = await prisma.loginSmsCode.findFirst({ where: { agentId: agent.id, purpose: row.purpose, source: row.source }, orderBy: { createdAt: "desc" } });
    if (current?.id !== rowId || current.ackedAt || current.consumedAt || current.expiresAt.getTime() < Date.now()) return;
    const sent = await deliver(agent, ch, code, purpose);
    if (sent.ok) {
      await prisma.loginSmsCode.updateMany({ where: { id: rowId }, data: { channel: ch } });
      return;
    }
    errors.push(sent.error);
  }
  void logSystemError("api", `Запасная доставка кода входа не удалась: ${errors.join("; ")}`);
}

/**
 * Подтверждение доставки пуша (вызывает сервис-воркер без токена доступа). Ничего не
 * раскрывает: неверный, чужой или просроченный токен просто ничего не меняет.
 * Дополнительно отмечает подписку устройства живой, но только подписку живого сеанса
 * (23.12.2026): подписка вышедшего устройства или без сеанса этим не продлевается.
 */
export async function ackLoginCodePush(ackToken: string, endpoint?: string): Promise<void> {
  const row = await prisma.loginSmsCode.findFirst({
    where: {
      ackTokenHash: hashAck(ackToken),
      ackedAt: null,
      consumedAt: null,
      expiresAt: { gt: new Date() },
    },
    select: { id: true, agentId: true },
  });
  if (!row) return;
  await prisma.loginSmsCode.updateMany({ where: { id: row.id, ackedAt: null }, data: { ackedAt: new Date() } });
  if (endpoint) {
    const sub = await prisma.pushSubscription.findFirst({
      where: { endpoint, agentId: row.agentId, sessionId: { not: null } },
      select: { id: true, sessionId: true },
    });
    if (!sub?.sessionId) return;
    const alive = await prisma.session.count({
      where: { id: sub.sessionId, agentId: row.agentId, revokedAt: null, lastSeenAt: { gte: new Date(Date.now() - SESSION_INACTIVITY_MS) } },
    });
    if (alive > 0) await prisma.pushSubscription.updateMany({ where: { id: sub.id }, data: { lastSeenAt: new Date() } });
  }
}

export type VerifyResult = { ok: true } | { ok: false; error: string };

/**
 * Проверка кода. `purpose` — для чего его вводят (повторное ревью 25.11.2026): код привязки Telegram не
 * пускает в CRM и не подтверждает личность, код входа не привязывает Telegram. «Последний» считается в
 * своём назначении: выдача кода привязки не гасит код входа, а неверные догадки в боте не тратят его попытки.
 * Вход и подтверждение личности по-прежнему одно назначение («login»): так было и раньше.
 */
export async function verifyLoginCode(
  agentId: string,
  code: string,
  purpose: CodePurpose = "login",
  source: CodeSource = UNTRUSTED_SOURCE
): Promise<VerifyResult> {
  // ПОД БЛОКИРОВКОЙ СОТРУДНИКА (24.12.2026), той же, что у выдачи кода: суточный предел, поиск кода и
  // занятие попытки идут одной транзакцией, попытка занимается ДО сравнения условным UPDATE. Без этого
  // параллельные вводы читали одно и то же «попыток 0» и проходили мимо предела десятками.
  const outcome = await prisma.$transaction(async (tx) => {
    await tx.$queryRaw`SELECT id FROM "Agent" WHERE id = ${agentId} FOR UPDATE`;
    // Суточный предел неверных кодов (23.12.2026): после него не принимается даже верный код —
    // иначе предел ничего бы не ограничивал. Знакомое устройство считает свои ошибки отдельно.
    const block = await loginCodeDayBlock(tx, agentId, source, { forIssue: false });
    if (block) return { result: { ok: false as const, error: block.error }, wrongNow: false };
    // Последний код — в своём источнике (23.12.2026); коды до правки (source null) действуют свои 5 минут.
    const latest = await tx.loginSmsCode.findFirst({
      where: { agentId, purpose: codeKind(purpose), OR: [{ source: source.key }, { source: null }] },
      orderBy: { createdAt: "desc" },
    });
    if (latest?.consumedAt) return { result: { ok: false as const, error: "Код уже использован. Запросите новый" }, wrongNow: false };
    if (!latest || latest.expiresAt.getTime() < Date.now()) {
      // В этом источнике живого кода нет: истёк или запрошен на другом устройстве (24.12.2026).
      return { result: { ok: false as const, error: OTHER_DEVICE_CODE_ERROR }, wrongNow: false };
    }
    const claimed = await tx.loginSmsCode.updateMany({
      where: { id: latest.id, consumedAt: null, attempts: { lt: LOGIN_SMS_MAX_ATTEMPTS } },
      data: { attempts: { increment: 1 } },
    });
    if (claimed.count === 0) {
      return { result: { ok: false as const, error: TOO_MANY_ATTEMPTS_ERROR }, wrongNow: false };
    }
    if (!secretsMatch(hashCode(agentId, code), latest.codeHash)) {
      return { result: { ok: false as const, error: "Неверный код" }, wrongNow: true };
    }
    // Верный код неверной попыткой не считается: занятую попытку возвращаем и гасим код.
    await tx.loginSmsCode.update({ where: { id: latest.id }, data: { attempts: { decrement: 1 }, consumedAt: new Date() } });
    return { result: { ok: true as const }, wrongNow: false };
  });
  if (outcome.wrongNow) {
    noteLoginCodeRefusal(agentId, "wrong-code");
    // Предел только что достигнут — тревога руководству сразу (одна в сутки на сотрудника).
    if (await loginCodeDayBlock(prisma, agentId, source, { forIssue: false })) noteLoginCodeDayLimit(agentId, source.trusted);
  }
  return outcome.result;
}

/**
 * Директор снимает блок входа по коду: «5 кодов за час» и суточные пределы (23.12.2026) —
 * строки кодов этого сотрудника за последние сутки удаляются, счётчики обнуляются.
 * Лимиты для остальных не меняются. Возвращает, сколько строк убрано.
 */
export async function resetLoginCodeBlock(agentId: string): Promise<number> {
  // Под той же блокировкой Agent, что и выдача кода: сброс не вклинивается между
  // резервом строки и её обновлением.
  return prisma.$transaction(async (tx) => {
    await tx.$queryRaw`SELECT id FROM "Agent" WHERE id = ${agentId} FOR UPDATE`;
    const removed = await tx.loginSmsCode.deleteMany({
      where: { agentId, createdAt: { gte: new Date(Date.now() - DAY_MS) } },
    });
    return removed.count;
  });
}
