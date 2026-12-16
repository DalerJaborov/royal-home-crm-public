import { loadChannelInfos, resolveInstagramTarget, scrub } from "./socialVideoChannels.js";
import { prisma } from "../db.js";
import { fetchWithRetry, loadCredentials, GRAPH_VERSION } from "../messengers/meta.js";
import { resolveInstagramPublisher } from "./instagramPublisher.js";
import { THREADS_GRAPH_BASE, checkInstagramPublishingQuota, readJson, graphErrorInfo, graphErrorMessage } from "./socialPublish.js";
import { resolveThreadsTarget } from "./threadsAccounts.js";
import { describeError } from "./describeError.js";
import { loadSafetySettings, pauseText } from "./socialVideoSafety.js";
import { destinationKey } from "@royal-home/shared";

/**
 * ПРОВЕРКА «МОЖНО ЛИ ПУБЛИКОВАТЬ» ДЛЯ МАСТЕРА «ПОДКЛЮЧИТЬ META» (16.12.2026).
 * Только ЧТЕНИЕ: ничего не публикуем и не меняем. Каждый шаг — простыми словами: что с ним и что сделать.
 * Ключи наружу не выходят: тексты ошибок площадок чистятся `scrub`, а до экрана доходит только готовая фраза.
 */

export type MetaCheckState = "ok" | "warn" | "fail" | "skip";

export interface MetaCheckItem {
  /** Что проверяли: «Instagram · Royal Home», «Threads · @arvan.tj». */
  label: string;
  state: MetaCheckState;
  /** Что видит человек, простыми словами. */
  text: string;
}

export interface MetaCheckStep {
  id: "server" | "instagram" | "facebook" | "threads";
  title: string;
  state: MetaCheckState;
  /** Что сделать, если не «ok»; null — делать нечего. */
  fix: string | null;
  items: MetaCheckItem[];
}

export interface MetaCheckResult {
  checkedAt: string;
  steps: MetaCheckStep[];
  /** Можно ли сейчас публиковать хотя бы куда-то без ошибок. */
  canPublish: boolean;
}

const CALL_TIMEOUT_MS = 10_000;

/** Отказ Meta — понятной фразой. Номера кодов оставляем в скобках: по ним можно искать. */
export function plainMetaError(message: string, code?: number): string {
  if (code === 190 || /access token|session has expired|invalid oauth/i.test(message)) return "Meta не принимает ключ: он истёк или отозван (смена пароля, выход из аккаунта). Подключите аккаунт заново.";
  if (code === 368 || /spam|temporarily blocked|action blocked/i.test(message)) return "Meta временно ограничила аккаунт (похоже на спам-защиту). Пусть отдохнёт сутки.";
  if (code === 10 || code === 200 || /permission/i.test(message)) return "Ключу не хватает прав. Подключите аккаунт заново и согласитесь на все разрешения.";
  if (/timeout|не ответила|timed out|abort/i.test(message)) return "Meta не ответила вовремя. Попробуйте проверить ещё раз через минуту.";
  return `Meta ответила ошибкой: ${scrub(message).slice(0, 160)}`;
}

function stepState(items: MetaCheckItem[]): MetaCheckState {
  if (items.length === 0) return "skip";
  if (items.some((i) => i.state === "fail")) return "fail";
  if (items.some((i) => i.state === "warn")) return "warn";
  return items.every((i) => i.state === "skip") ? "skip" : "ok";
}

async function checkInstagram(): Promise<MetaCheckItem[]> {
  const infos = await loadChannelInfos();
  const info = infos.find((i) => i.channel === "INSTAGRAM");
  const accounts = info?.accounts ?? [];
  const out = await Promise.all(
    accounts.slice(0, 8).map(async (a): Promise<MetaCheckItem> => {
      const label = `Instagram · ${a.label}`;
      if (!a.ready) return { label, state: "fail", text: a.problem ?? "Аккаунт недоступен" };
      try {
        const target = await resolveInstagramTarget(a.id);
        if ("error" in target) return { label, state: "fail", text: target.error };
        const publisher = await resolveInstagramPublisher(target.token, { timeoutMs: CALL_TIMEOUT_MS });
        if (!publisher.ok) return { label, state: "fail", text: plainMetaError(publisher.error) };
        const quota = await checkInstagramPublishingQuota(publisher.igUserId, publisher.token);
        if (!quota.ok) return { label, state: "fail", text: plainMetaError(quota.error) };
        return { label, state: "ok", text: `Публикация возможна. Сегодня осталось ${quota.remaining} из ${quota.total}.` };
      } catch (err) {
        return { label, state: "fail", text: plainMetaError(describeError(err)) };
      }
    })
  );
  return out;
}

async function checkFacebook(): Promise<MetaCheckItem[]> {
  const creds = await loadCredentials();
  if (!creds.pageToken || !creds.pageId) return [];
  const label = "Facebook · Страница";
  try {
    const res = await fetchWithRetry(`https://graph.facebook.com/${GRAPH_VERSION}/${creds.pageId}?fields=id,name&access_token=${encodeURIComponent(creds.pageToken)}`, {}, CALL_TIMEOUT_MS);
    const body = await readJson(res);
    if (!res.ok) return [{ label, state: "fail", text: plainMetaError(graphErrorMessage(body, `HTTP ${res.status}`), graphErrorInfo(body).code) }];
    return [{ label, state: "ok", text: `Страница «${String(body.name ?? "без названия")}» отвечает, публиковать можно.` }];
  } catch (err) {
    return [{ label, state: "fail", text: plainMetaError(describeError(err)) }];
  }
}

async function checkThreads(): Promise<MetaCheckItem[]> {
  const extras = await prisma.threadsAccount.findMany({ orderBy: { createdAt: "asc" }, select: { id: true, title: true, enabled: true, tokenExpiresAt: true } });
  const targets: Array<{ accountId: string | null; name: string; enabled: boolean; expires: Date | null }> = [];
  const main = await prisma.settings.findUnique({ where: { id: "singleton" }, select: { threadsUserId: true, threadsAccessToken: true, threadsTokenExpiresAt: true } });
  if (main?.threadsUserId && main.threadsAccessToken) targets.push({ accountId: null, name: "основной аккаунт", enabled: true, expires: main.threadsTokenExpiresAt });
  for (const e of extras) targets.push({ accountId: e.id, name: e.title, enabled: e.enabled, expires: e.tokenExpiresAt });
  const safety = await loadSafetySettings();
  return Promise.all(
    targets.map(async (t): Promise<MetaCheckItem> => {
      const target = await resolveThreadsTarget(t.accountId);
      const baseLabel = `Threads · ${t.name}`;
      if ("error" in target) return { label: baseLabel, state: t.enabled ? "fail" : "skip", text: target.error };
      const pause = safety.pauses[destinationKey("THREADS", t.accountId)];
      try {
        const res = await fetchWithRetry(`${THREADS_GRAPH_BASE}/v1.0/me?fields=id,username&access_token=${encodeURIComponent(target.accessToken)}`, {}, CALL_TIMEOUT_MS);
        const body = await readJson(res);
        if (!res.ok) return { label: baseLabel, state: "fail", text: plainMetaError(graphErrorMessage(body, `HTTP ${res.status}`), graphErrorInfo(body).code) };
        const days = t.expires ? Math.floor((t.expires.getTime() - Date.now()) / 86_400_000) : null;
        if (pause) return { label: baseLabel, state: "warn", text: `Ключ рабочий, но аккаунт на паузе: ${pauseText(pause)}` };
        if (days !== null && days < 7) return { label: baseLabel, state: "warn", text: `Ключ рабочий, но истекает через ${Math.max(days, 0)} дн. CRM продлевает его сама; если не вышло — подключите заново.` };
        return { label: baseLabel, state: "ok", text: `Аккаунт @${String(body.username ?? "—")} отвечает, публиковать можно.` };
      } catch (err) {
        return { label: baseLabel, state: "fail", text: plainMetaError(describeError(err)) };
      }
    })
  );
}

export async function runMetaConnectCheck(): Promise<MetaCheckResult> {
  const { publicUploadUrl } = await import("./crmPublicUrl.js");
  const publicOk = publicUploadUrl("/uploads/handoff/check.mp4") !== null;
  const [ig, fb, th] = await Promise.all([checkInstagram(), checkFacebook(), checkThreads()]);
  const serverItems: MetaCheckItem[] = [
    publicOk
      ? { label: "Адрес CRM для Meta", state: "ok", text: "Адрес задан: Meta сможет скачать видео." }
      : { label: "Адрес CRM для Meta", state: "fail", text: "На сервере не задан CRM_PUBLIC_URL: Meta не сможет скачать видео." },
  ];
  const steps: MetaCheckStep[] = [
    { id: "server", title: "Адрес сервера", state: stepState(serverItems), fix: publicOk ? null : "Попросите администратора сервера задать CRM_PUBLIC_URL.", items: serverItems },
    { id: "instagram", title: "Instagram", state: stepState(ig), fix: ig.length === 0 ? "Подключите аккаунт: «Войти через Facebook» ниже или ключ вручную." : null, items: ig },
    { id: "facebook", title: "Facebook-страница", state: stepState(fb), fix: fb.length === 0 ? "Страница не подключена — «Войти через Facebook» ниже." : null, items: fb },
    { id: "threads", title: "Threads", state: stepState(th), fix: th.length === 0 ? "Заполните App ID и App Secret в блоке Threads и нажмите «Подключить аккаунт»." : null, items: th },
  ];
  for (const s of steps) if (s.state === "fail" || s.state === "warn") s.fix = s.fix ?? "Откройте нужный блок ниже и подключите аккаунт заново.";
  const canPublish = publicOk && steps.some((s) => s.id !== "server" && s.items.some((i) => i.state === "ok"));
  return { checkedAt: new Date().toISOString(), steps, canPublish };
}
