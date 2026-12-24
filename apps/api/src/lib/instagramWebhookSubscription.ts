import { createHash } from "node:crypto";
import { automationSwitchOn } from "./automationSwitches.js";
import { prisma } from "../db.js";
import { decryptSecretSafe } from "../crypto.js";
import { describeError, GRAPH_VERSION, instagramApiUrl, instagramRequest, isFacebookLoginToken } from "../messengers/meta.js";
import { logSystemError } from "./systemError.js";
import { noteInstagramKeyRefused, isInstagramKeyRefusal } from "./instagramAccountAccess.js";
import { MANAGEMENT_ALARM_ROLES, raiseCriticalAlarm } from "./channelKeyAlarm.js";
import { autoLinkInstagramPages, instagramRouteForToken, pageMessagingSubscribed } from "./metaEternalTokens.js";

/**
 * ПОДПИСКА АККАУНТОВ INSTAGRAM НА НАШИ УВЕДОМЛЕНИЯ — ПРОВЕРКА И ПОЧИНКА (02.10.2026).
 *
 * Жалоба владельца: в «Диалогах» под фильтром «Royal Home Info» последние
 * переписки — 21 сентября, хотя в этот аккаунт пишут каждый день. Разбор базы
 * прода: с 17–21.09 по Royal Home Info не пришло НИ ОДНОГО события — ни личных
 * сообщений, ни комментариев, — а у Royal Home за те же дни 240 переписок. Ошибок
 * «неизвестный получатель» нет: письма не уходили в чужой аккаунт, они не
 * доходили до CRM вовсе. Так выглядит слетевшая у Meta подписка аккаунта на
 * уведомления приложения (`subscribed_apps`).
 *
 * Подписку CRM не ставила и не проверяла никогда: её включали руками в панели
 * Meta при подключении, и когда она пропала, этого не заметил никто, — клиенты
 * писали в пустоту одиннадцать дней. Теперь каждые несколько часов:
 *
 *   1. спрашиваем у Meta, на что подписан каждый включённый аккаунт;
 *   2. не хватает нужного (личные сообщения, комментарии) — подписываем заново,
 *      СОХРАНЯЯ всё, на что аккаунт уже был подписан (запрос заменяет список
 *      целиком, и урезать его нельзя);
 *   3. итог — в журнал: восстановили (чтобы владелец знал, что был пропуск) или
 *      не смогли (тогда нужно переподключить аккаунт в Настройках → Каналы).
 *
 * Отдельно — сторож тишины (findSilentInstagramAccounts): подписка может
 * числиться живой, а события всё равно не идти. Аккаунт, у которого раньше были
 * переписки, а за последние дни нет ни одной, пока соседний аккаунт работает, —
 * повод для строки в журнале, а не для одиннадцати дней тишины.
 */

/** Без этих событий аккаунт глух: личные сообщения, кнопки, переход с рекламы, комментарии. */
export const REQUIRED_INSTAGRAM_FIELDS = ["messages", "messaging_postbacks", "messaging_referral", "comments"] as const;
/**
 * Желательные поля (24.12.2026): правка сообщения клиентом (`message_edit`, lib/messageEdits.ts). Подписываются ТОЛЬКО
 * при включённом выключателе «Клиент исправил сообщение» (clientMessageEditsEnabled, по умолчанию ВЫКЛ): сам выкат и
 * обычный обход подписку у Meta не меняют. Отдельным запросом после обязательных: приложение, которому Meta это поле
 * не даёт, не должно ломать починку обязательных. Отказ — молча.
 */
export const OPTIONAL_INSTAGRAM_FIELDS = ["message_edit"] as const;

const CALL_TIMEOUT_MS = 10_000;

export type SubscriptionOutcome =
  | { status: "ok"; fields: string[]; appIds: string[] }
  | { status: "restored"; missing: string[]; fields: string[]; appIds: string[] }
  | { status: "failed"; error: string };

async function readJson(res: Response): Promise<unknown> {
  const text = await res.text();
  try {
    return JSON.parse(text);
  } catch {
    return text.slice(0, 300);
  }
}

function errorText(status: number, body: unknown): string {
  const message =
    typeof body === "object" && body && "error" in body
      ? (body as { error?: { message?: string } }).error?.message
      : typeof body === "string"
        ? body
        : undefined;
  return `Meta ответила ${status}${message ? `: ${message}` : ""}`;
}

/** На что подписан аккаунт — список полей из ответа `GET /me/subscribed_apps`. */
export function parseSubscribedFields(body: unknown): string[] {
  const data = (body as { data?: Array<{ subscribed_fields?: unknown }> } | null)?.data;
  if (!Array.isArray(data)) return [];
  const fields = new Set<string>();
  for (const entry of data) {
    const list = entry?.subscribed_fields;
    if (!Array.isArray(list)) continue;
    for (const f of list) {
      // Встречаются оба вида: строка и {name: "..."} — принимаем оба.
      const name = typeof f === "string" ? f : (f as { name?: unknown })?.name;
      if (typeof name === "string" && name) fields.add(name);
    }
  }
  return [...fields];
}

/** Идентификаторы подписок `data[].id`; сами по себе не доказывают адрес доставки событий. */
export function parseSubscribedAppIds(body: unknown): string[] {
  const data = (body as { data?: Array<{ id?: unknown }> } | null)?.data;
  if (!Array.isArray(data)) return [];
  return [...new Set(data.map((d) => d?.id).filter((id): id is string => typeof id === "string" && id.length > 0))];
}

/** Добавить желательные поля к уже подписанным. Любой отказ — вернуть прежний список: на обязательные это не влияет. */
const optionalRefusedUntil = new Map<string, number>();
async function addOptionalInstagramFields(token: string, current: string[]): Promise<string[]> {
  const missing = OPTIONAL_INSTAGRAM_FIELDS.filter((f) => !current.includes(f));
  if (!missing.length) return current;
  if (!(await automationSwitchOn("clientMessageEditsEnabled"))) return current;
  // Meta отказала в желательном поле — не дёргаем её каждый обход: повтор через сутки.
  const key = createHash("sha256").update(token).digest("hex").slice(0, 16);
  if ((optionalRefusedUntil.get(key) ?? 0) > Date.now()) return current;
  optionalRefusedUntil.set(key, Date.now() + 24 * 60 * 60_000);
  const fields = [...new Set([...current, ...REQUIRED_INSTAGRAM_FIELDS, ...missing])];
  try {
    const req = instagramRequest(instagramApiUrl(`/${GRAPH_VERSION}/me/subscribed_apps?subscribed_fields=${encodeURIComponent(fields.join(","))}`), token);
    const res = await fetch(req.url, { method: "POST", headers: req.headers, signal: AbortSignal.timeout(CALL_TIMEOUT_MS) });
    const body = await readJson(res);
    if (!res.ok || (body as { success?: unknown } | null)?.success === false) return current;
    optionalRefusedUntil.delete(key);
    return fields;
  } catch {
    return current;
  }
}

/** Проверить подписку одного маркера и, если чего-то не хватает, подписать заново. */
export async function ensureInstagramSubscription(token: string): Promise<SubscriptionOutcome> {
  try {
    const getReq = instagramRequest(instagramApiUrl(`/${GRAPH_VERSION}/me/subscribed_apps`), token);
    const getRes = await fetch(getReq.url, { headers: getReq.headers, signal: AbortSignal.timeout(CALL_TIMEOUT_MS) });
    const getBody = await readJson(getRes);
    if (!getRes.ok) return { status: "failed", error: errorText(getRes.status, getBody) };

    const current = parseSubscribedFields(getBody);
    const appIds = parseSubscribedAppIds(getBody);
    const missing = REQUIRED_INSTAGRAM_FIELDS.filter((f) => !current.includes(f));
    if (missing.length === 0) return { status: "ok", fields: await addOptionalInstagramFields(token, current), appIds };

    const fields = [...new Set([...current, ...REQUIRED_INSTAGRAM_FIELDS])];
    const postReq = instagramRequest(
      instagramApiUrl(`/${GRAPH_VERSION}/me/subscribed_apps?subscribed_fields=${encodeURIComponent(fields.join(","))}`),
      token
    );
    const postRes = await fetch(postReq.url, {
      method: "POST",
      headers: postReq.headers,
      signal: AbortSignal.timeout(CALL_TIMEOUT_MS),
    });
    const postBody = await readJson(postRes);
    const success = (postBody as { success?: unknown } | null)?.success;
    if (!postRes.ok || success === false) return { status: "failed", error: errorText(postRes.status, postBody) };
    return { status: "restored", missing: [...missing], fields: await addOptionalInstagramFields(token, fields), appIds };
  } catch (err) {
    return { status: "failed", error: describeError(err) };
  }
}

/**
 * Пройти все включённые аккаунты Instagram. Каждый — сам по себе: отказ одного
 * не мешает проверить и починить второй.
 */
export async function checkInstagramSubscriptions(): Promise<{ ok: number; restored: number; failed: number }> {
  const rows = await prisma.messengerAccount.findMany({
    // Аккаунт, к которому Meta закрыла доступ (lib/instagramAccountAccess.ts), не дёргаем:
    // о нём уже сказано один раз, а каждые три часа «не удалось проверить» — шум.
    where: { channel: "INSTAGRAM", enabled: true, accessLostAt: null },
    select: { id: true, title: true, token: true },
    take: 50,
  });
  const totals = { ok: 0, restored: 0, failed: 0 };
  const appsByAccount: Array<{ id: string; title: string; appIds: string[] }> = [];
  for (const row of rows) {
    const token = decryptSecretSafe(row.token);
    if (!token) continue;
    // Маркер Страницы (вход через Facebook, 13.11.2026): сообщения такого
    // аккаунта приходят по подписке СТРАНИЦЫ (её ставит подключение), а
    // `/me/subscribed_apps` на graph.instagram.com этот маркер не примет —
    // проверка здесь дала бы ложное «не удалось проверить подписку».
    if (isFacebookLoginToken(token)) continue;
    const outcome = await ensureInstagramSubscription(token);
    if (outcome.status !== "failed") appsByAccount.push({ id: row.id, title: row.title, appIds: outcome.appIds });
    if (outcome.status === "ok") {
      totals.ok++;
    } else if (outcome.status === "restored") {
      totals.restored++;
      await logSystemError(
        "meta",
        `Instagram «${row.title}»: подписка на уведомления дополнена (добавлено: ${outcome.missing.join(", ")}).`,
        { dedupKey: `ig-subscription-restored:${row.id}` }
      );
    } else {
      // Личный ключ не принят, а аккаунт работает через Страницу (16.12.2026): события идут по подписке СТРАНИЦЫ —
      // спрашиваем о ней ключом компании (только чтение). Отметку о личном ключе ставим как раньше.
      const route = await instagramRouteForToken(token, { ignoreBench: true });
      // Только отказ КЛЮЧА: при живом ключе сбой сети или прав остаётся предупреждением, как раньше.
      if (isInstagramKeyRefusal(undefined, outcome.error) && route.kind === "page" && (await pageMessagingSubscribed(route.pageId)) === true) {
        await noteInstagramKeyRefused({ accountId: row.id, text: outcome.error, detail: outcome.error.slice(0, 200) });
        totals.ok++;
        continue;
      }
      totals.failed++;
      // «Meta закрыла доступ» — одна отметка через общую дверь, строка ниже не нужна (21.11.2026).
      if ((await noteInstagramKeyRefused({ accountId: row.id, text: outcome.error, detail: outcome.error.slice(0, 200) })).locked) continue;
      await logSystemError(
        "meta",
        `Instagram «${row.title}»: не удалось проверить подписку на сообщения (${outcome.error}). ` +
          `Если письма в этот аккаунт не появляются в CRM — переподключите его в Настройках → Каналы.`,
        { dedupKey: `ig-subscription-failed:${row.id}` }
      );
    }
  }

  /**
   * Разные идентификаторы остаются поводом сверить настройки (04.11.2026).
   * Этот ответ не содержит callback URL и не подтверждает, что события уходят
   * в другое приложение. Сохраняем диагностику, но не советуем переподключение
   * и не объявляем потерю сообщений только по сравнению ID разных аккаунтов.
   */
  const allApps = new Set(appsByAccount.flatMap((a) => a.appIds));
  if (allApps.size > 1) {
    const list = appsByAccount.map((a) => `«${a.title}» — ${a.appIds.join(", ") || "нет"}`).join("; ");
    await logSystemError(
      "meta",
      `Meta вернула разные идентификаторы подписок Instagram (${list}). Это само по себе не доказывает разные приложения ` +
        `или потерю сообщений. Сверьте адрес вебхука в Meta и настройки аккаунтов в Настройках → Каналы. ` +
        `Не переподключайте аккаунт только из-за этого предупреждения.`,
      { dedupKey: "ig-subscription-app-mismatch" }
    );
  }
  return totals;
}

/** Сколько дней тишины у аккаунта считаем подозрительными. */
export const SILENCE_DAYS = 3;
/**
 * У живого аккаунта хватает суток (21.11.2026, Arvan: входящие встали 17.11, а журнал
 * сказал об этом только 20.11). Живой — за последнюю неделю переписок не меньше этого.
 */
export const BUSY_WEEK_CONVERSATIONS = 10;
export const BUSY_SILENCE_DAYS = 1;
/** Меньше переписок за всё время — аккаунт слишком тихий, чтобы судить по паузе. */
const SILENCE_MIN_HISTORY = 10;

/**
 * Аккаунты Instagram, которые замолчали, пока соседний работает.
 *
 * Условие нарочно трусливое: судим, только если у аккаунта было хотя бы
 * `SILENCE_MIN_HISTORY` переписок, а у другого аккаунта за те же дни новые
 * письма есть, — иначе тихие выходные выглядели бы поломкой.
 */
export async function findSilentInstagramAccounts(now: Date = new Date()): Promise<Array<{ id: string; title: string; lastAt: Date | null }>> {
  const DAY = 24 * 60 * 60 * 1000;
  const weekAgo = new Date(now.getTime() - 7 * DAY);
  const accounts = await prisma.messengerAccount.findMany({
    where: { channel: "INSTAGRAM", enabled: true, accessLostAt: null },
    select: { id: true, title: true },
    take: 50,
  });
  if (accounts.length < 2) return [];
  const stats = await Promise.all(
    accounts.map(async (a) => {
      const week = await prisma.botConversation.count({ where: { accountId: a.id, lastMessageAt: { gte: weekAgo } } });
      const since = new Date(now.getTime() - (week >= BUSY_WEEK_CONVERSATIONS ? BUSY_SILENCE_DAYS : SILENCE_DAYS) * DAY);
      const [total, recent, last] = await Promise.all([
        prisma.botConversation.count({ where: { accountId: a.id } }),
        prisma.botConversation.count({ where: { accountId: a.id, lastMessageAt: { gte: since } } }),
        prisma.botConversation.findFirst({
          where: { accountId: a.id, lastMessageAt: { not: null } },
          orderBy: { lastMessageAt: "desc" },
          select: { lastMessageAt: true },
        }),
      ]);
      return { ...a, total, recent, lastAt: last?.lastMessageAt ?? null };
    })
  );
  const someoneActive = stats.some((s) => s.recent > 0);
  if (!someoneActive) return [];
  return stats
    .filter((s) => s.total >= SILENCE_MIN_HISTORY && s.recent === 0)
    .map((s) => ({ id: s.id, title: s.title, lastAt: s.lastAt }));
}

/** Тик крона: подписка + сторож тишины, итог — в журнал. */
export async function runInstagramSubscriptionWatch(): Promise<{ ok: number; restored: number; failed: number; silent: number }> {
  // Страницу для пути через постоянный ключ CRM ищет сама (21.11.2026); сбой поиска
  // не мешает остальной проверке.
  await autoLinkInstagramPages().catch((err) => console.warn("[ig-subscription] поиск Страниц не удался:", describeError(err)));
  const totals = await checkInstagramSubscriptions();
  const silent = await findSilentInstagramAccounts();
  for (const s of silent) {
    const last = s.lastAt ? s.lastAt.toISOString().slice(0, 10) : "давно";
    await logSystemError(
      "meta",
      `Instagram «${s.title}»: диалоги в CRM не обновлялись с ${last}, хотя у другого аккаунта есть обновления. ` +
        `Причина паузы неизвестна: сравните с входящими в Instagram и проверьте доставку событий в Настройках → Каналы.`,
      { dedupKey: `ig-account-silent:${s.id}` }
    );
    /**
     * Руководству — один раз на эпизод тишины (21.11.2026): Arvan молчал с 17.11, а знал
     * об этом только журнал. Метка с датой последнего диалога: новая тишина — новая тревога,
     * та же — не повторяется. Переключатель «Подписка на Webhooks» в кабинете Meta через API
     * не виден (ФАКТ 17–20.11: /me/subscribed_apps отвечал «подписан»), поэтому шаг — про кабинет.
     */
    await raiseCriticalAlarm({
      tag: `ig-account-silent:${s.id}:${last}`,
      title: "Instagram: в аккаунт не приходят сообщения",
      // Тело тревоги режется на 220 знаках (channelKeyAlarm.ts) — главное действие в начале.
      body:
        `«${s.title}»: сообщений нет с ${last}. Если клиенты пишут, а в CRM пусто — включите «Подписка на Webhooks» ` +
        "у аккаунта: кабинет Meta → Royal Home Reels → Instagram → настройка API, шаг 1.",
      url: "/settings?tab=channels",
      quiet: true,
      recipientRoles: MANAGEMENT_ALARM_ROLES,
      everyMs: 30 * 24 * 60 * 60_000,
    });
  }
  return { ...totals, silent: silent.length };
}
