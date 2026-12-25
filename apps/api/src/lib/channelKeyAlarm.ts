import { prisma } from "../db.js";
import { logSystemError, type SystemErrorSource } from "./systemError.js";

/**
 * СТОРОЖ МЁРТВЫХ КЛЮЧЕЙ КАНАЛОВ (12.11.2026).
 *
 * Случай: 11.11 владелец сменил пароль Instagram, личный маркер ответил 401
 * «session has been invalidated», и бот сутки молчал всем клиентам. В журнале
 * ошибок легла 91 строка — и тишина: пуш «Новая проблема» уходит только на
 * ПЕРВЫЙ в истории текст (systemError.ts, everSeen), а «Сообщение в INSTAGRAM
 * не отправлено…» видели и раньше. Журнал никто не читает.
 *
 * Класс: ключ канала умер — узнают по жалобе клиента. Поэтому отказ ключа
 * (HTTP 401, код Meta 190/102, Telegram 401) — отдельная тревога директору:
 * CRITICAL, своя метка на ключ, не чаще раза в ALERT_EVERY_MS, пока поломка
 * живёт. Одна дверь для всех каналов: Meta (callGraph, проверки), реклама,
 * Telegram-бот.
 *
 * Никогда не бросает: сторож не должен ронять то, о чём сторожит.
 */

/** Пока ключ мёртв, напоминаем не чаще: чаще — шум, реже — забудут. */
export const ALERT_EVERY_MS = 12 * 60 * 60_000;
const LOG_EVERY_MS = 60 * 60_000;
export const CHANNEL_KEY_ALERT_TAG_PREFIX = "channel-key-dead:";

/**
 * Признаки «ключ не принят» в ответе Meta Graph (HTTP или тело). ОДНА ДВЕРЬ на вердикт «ключ»: тревога руководству,
 * забыть маркер Страницы, остановка повтора ответа бота (messengers/meta.ts → MetaGraphCallError.channelKeyDead).
 *
 * Код 190/102 — только вместе с текстом про маркер или сессию (ревью #423): 190 бывает и не про ключ (например «окно
 * ответа на комментарий истекло»), и такой отказ не должен поднимать тревогу «ключ канала перестал работать».
 */
const TOKEN_REFUSAL_TEXT = /access token|session|authoriz/i;
export function isMetaAuthFailure(status: number | undefined, bodyText: string | undefined): boolean {
  if (status === 401) return true;
  const text = bodyText ?? "";
  try {
    const parsed = JSON.parse(text) as { error?: { code?: number; type?: string; message?: string } };
    const code = parsed.error?.code;
    if (code === 190 || code === 102) return TOKEN_REFUSAL_TEXT.test(parsed.error?.message ?? "");
  } catch {
    // Не JSON — смотрим текстом ниже.
  }
  // Текстом — для мест, где от ответа Meta остался только `error.message` (публикация:
  // socialPublish.ts::graphErrorMessage). Все фразы ниже — сообщения кода 190 про маркер (22.11.2026).
  if (/session has been invalidated|Error validating access token|access token has expired|Invalid OAuth access token|Malformed access token|access token could not be decrypted/i.test(text)) return true;
  return /"code"\s*:\s*(190|102)\b|(code|код) (190|102)(?!\d)/i.test(text) && TOKEN_REFUSAL_TEXT.test(text);
}

/** То же по тексту ошибки, которую уже бросил транспорт («Graph API HTTP 401: …»). */
export function isMetaAuthFailureText(message: string): boolean {
  const status = /HTTP (\d{3})/.exec(message)?.[1];
  return isMetaAuthFailure(status ? Number(status) : undefined, message);
}

export interface ChannelKeyAlarmInput {
  /** Стабильный НЕсекретный ключ: «ig-account:<id>», «fb-page-settings», «meta-ads»… */
  key: string;
  /** Как ключ называется для человека: «Instagram «Royal Home» (личный маркер)». */
  label: string;
  /** Что ответил сервис — без маркера. */
  detail: string;
  /** Что делать — одной строкой. По умолчанию — Настройки → Каналы. */
  fix?: string;
  source?: SystemErrorSource;
  now?: Date;
  /**
   * Кому и как (21.11.2026, владелец: «тревога руководству — РОП, директор, несрочно,
   * одна на сутки на аккаунт»). "director" (по умолчанию) — прежнее: срочно директору и
   * администратору раз в 12 ч. "management" — каналы клиентов Instagram: директору, РОПу
   * и администратору, «к сведению» (без звонка ночью), не чаще раза в сутки.
   */
  audience?: ChannelKeyAudience;
  /**
   * Одна тревога на метку, без повтора по сроку (22.11.2026, ревью PR #391): для поломок, которые
   * не мешают работе и не уйдут сами (ключу компании не выданы необязательные права — публикация
   * идёт личным ключом). Повторяет только новая метка — в неё вызывающий кладёт отпечаток ключа.
   * Предел честный: запись тревоги живёт в очереди до уборки (cron.ts, 90 дней после отправки).
   */
  once?: boolean;
}

/** «Без повтора» для `once`: дольше, чем живёт запись тревоги в очереди (cron.ts — 90 дней). */
const ONCE_EVERY_MS = 10 * 365 * 24 * 60 * 60_000;

export type ChannelKeyAudience = "director" | "management";
/** Руководство для тревог каналов клиентов: директор, РОП и администратор. */
export const MANAGEMENT_ALARM_ROLES = ["DIRECTOR", "HEAD_OF_SALES", "ADMIN"] as const;
/** «Раз в сутки на аккаунт» для тревог руководству. */
export const MANAGEMENT_ALERT_EVERY_MS = 24 * 60 * 60_000;

/**
 * ОБЩАЯ ДВЕРЬ СРОЧНОЙ ТРЕВОГИ ДИРЕКТОРУ (14.11.2026, охота на «внезапно и молча», №3).
 *
 * Тот же приём, что у мёртвого ключа, но для любой тихой поломки: крон замолчал,
 * внешний доступ перешёл в «сломан», кончились кредиты озвучки, не пришла копия
 * базы, оборвался Telegram-бот. С 02.10 общий пуш «Новая проблема» отключён
 * (владелец: спам) и возвращать его НЕЛЬЗЯ; вместо него такая поломка идёт сюда:
 * CRITICAL (мимо часов алармов, см. directorAlertQueue.ts), одна метка на
 * поломку, не чаще `everyMs` (по умолчанию 12 ч), пока она живёт.
 *
 * Метка — стабильная и несекретная: «cron-silent:<тик>», «integration:<имя>»,
 * «backup:<вид>», «telegram-poller», «elevenlabs-quota». Журнал ошибок вызывающий
 * код ведёт сам (своим источником и текстом); дверь только доставляет тревогу.
 * Замок на метку внутри транзакции: проверка и запись идут по очереди и между
 * процессами (api и worker). Никогда не бросает.
 */
export interface CriticalAlarmInput {
  /** Метка поломки (до 160 знаков). */
  tag: string;
  title: string;
  body: string;
  /** Куда ведёт нажатие; по умолчанию Настройки, вкладка «Система». */
  url?: string;
  /** Повтор по той же метке не чаще; по умолчанию ALERT_EVERY_MS. */
  everyMs?: number;
  /** «К сведению»: колокольчик сразу, звонок телефона только в часы алармов (не срочно). */
  quiet?: boolean;
  /**
   * Вместе с quiet: запись остаётся в разделе срочных колокольчика (не серая «к сведению»), а звонок — всё так же только
   * в часы алармов. Для поломок, которые чинит только человек и которые нельзя потерять в сером (23.12.2026).
   */
  pinned?: boolean;
  /** Кому; по умолчанию директор и администратор. */
  recipientRoles?: ReadonlyArray<"DIRECTOR" | "ADMIN" | "HEAD_OF_SALES">;
  now?: Date;
}

export const SILENT_FAILURE_URL = "/settings?tab=system";
/** Метка тревоги «кончились кредиты ElevenLabs»: озвучка, робозвонок и суточная проверка остатка делят её (не чаще раза в 12 ч). */
export const ELEVENLABS_QUOTA_ALARM_TAG = "elevenlabs-quota";

export async function raiseCriticalAlarm(input: CriticalAlarmInput): Promise<{ alerted: boolean }> {
  try {
    const tag = input.tag.slice(0, 160);
    const now = input.now ?? new Date();
    const everyMs = input.everyMs ?? ALERT_EVERY_MS;
    const { enqueueDirectorAlert } = await import("./directorAlertQueue.js");
    /**
     * БЕЗ ГОНКИ (ревью #161): десять одновременных отказов одной метки иначе все
     * видят «тревоги ещё нет» и ставят десять.
     */
    const alerted = await prisma.$transaction(async (tx) => {
      await tx.$queryRaw`SELECT pg_advisory_xact_lock(hashtext(${tag}))::text AS locked`;
      const already = await tx.pendingDirectorAlert.findFirst({
        where: { tag, createdAt: { gte: new Date(now.getTime() - everyMs) } },
        select: { id: true },
      });
      if (already) return false;
      const urgency = input.quiet
        ? { level: input.pinned ? "CRITICAL" as const : undefined, severity: "info" as const }
        : { level: "CRITICAL" as const, severity: "critical" as const };
      const params = {
        title: input.title,
        body: input.body.replace(/\s+/g, " ").slice(0, 220),
        url: input.url ?? SILENT_FAILURE_URL,
        ...urgency,
        tag,
        recipientRoles: input.recipientRoles ? [...input.recipientRoles] : ["DIRECTOR" as const, "ADMIN" as const],
      };
      return enqueueDirectorAlert(params, tx);
    });
    return { alerted };
  } catch (err) {
    console.error("[criticalAlarm] тревога не поставлена:", err instanceof Error ? err.message : String(err));
    return { alerted: false };
  }
}

/**
 * ПОЛОМКА ПРОШЛА САМА: тревогу закрываем молча (25.12.2026, аудит CRM часть 5, №4). Ещё не ушедшая строка снимается с
 * очереди (звонить о починенном не нужно), колокольчик гаснет. «Всё снова работает» отдельным сообщением не шлём.
 * Никогда не бросает.
 */
export async function resolveCriticalAlarm(rawTag: string, now: Date = new Date()): Promise<void> {
  const tag = rawTag.slice(0, 160);
  try {
    await prisma.$transaction((tx) => resolveCriticalAlarmInTransaction(tx, tag, now));
  } catch (err) {
    console.error("[criticalAlarm] тревога не закрыта:", err instanceof Error ? err.message : String(err));
  }
}

export async function resolveCriticalAlarmInTransaction(
  tx: Pick<typeof prisma, "pendingDirectorAlert" | "notification">, tag: string, now: Date, reason = "Снова работает"
): Promise<void> {
  await tx.pendingDirectorAlert.updateMany({ where: { tag, sentAt: null }, data: { sentAt: now, deliveredVia: "resolved" } });
  await tx.notification.updateMany({ where: { tag, read: false }, data: { read: true, retiredAt: now, retiredReason: reason } });
}

export async function raiseChannelKeyAlarm(input: ChannelKeyAlarmInput): Promise<{ alerted: boolean }> {
  try {
    const tag = `${CHANNEL_KEY_ALERT_TAG_PREFIX}${input.key}`.slice(0, 160);
    const now = input.now ?? new Date();
    const fix = input.fix ?? "Настройки → Каналы: проверьте ключ или включите вечный ключ через Страницу.";
    const detail = input.detail.replace(/\s+/g, " ").slice(0, 300);
    await logSystemError(input.source ?? "meta", `Ключ не работает: ${input.label} — ${detail}. ${fix}`, {
      dedupKey: tag,
      dedupWindowMs: LOG_EVERY_MS,
      // Директору уходит своя тревога ниже — пуш «Новая проблема» был бы дублем.
      silent: true,
    });
    const management = input.audience === "management";
    return await raiseCriticalAlarm({
      tag,
      title: "Ключ канала перестал работать",
      body: `${input.label}: ${detail.slice(0, 160)}. ${fix}`,
      url: "/settings?tab=channels",
      now,
      ...(management ? { recipientRoles: MANAGEMENT_ALARM_ROLES, quiet: true, everyMs: MANAGEMENT_ALERT_EVERY_MS } : {}),
      ...(input.once ? { everyMs: ONCE_EVERY_MS } : {}),
    });
  } catch (err) {
    console.error("[channelKeyAlarm] тревога о ключе не поставлена:", err instanceof Error ? err.message : String(err));
    return { alerted: false };
  }
}
