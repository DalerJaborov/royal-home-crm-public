import { prisma } from "../db.js";
import { decryptSecretSafe, encryptSecret } from "../crypto.js";
import { fetchWithRetry } from "../messengers/meta.js";
import { describeError } from "./describeError.js";
import { logSystemError } from "./systemError.js";
import { loadSafetySettings, resumeAccount } from "./socialVideoSafety.js";
import { THREADS_GRAPH_BASE, graphErrorMessage, readJson } from "./socialPublish.js";

/**
 * НЕСКОЛЬКО АККАУНТОВ THREADS (16.12.2026, этап 2 безопасной публикации).
 *
 * Основной аккаунт — Settings.threads* (адрес `THREADS`, accountId = null): так публикуют ролики объектов и
 * старые свободные ролики, это не меняется. Второй и далее — таблица ThreadsAccount (адрес `THREADS:<id>`),
 * как второй Instagram в MessengerAccount. Ключи шифруются; наружу (на экран, в журнал) не отдаются.
 */

export interface ThreadsTarget {
  key: string;
  userId: string;
  accessToken: string;
  label: string;
}

export interface ThreadsAccountSummary {
  id: string;
  title: string;
  username: string | null;
  avatarUrl: string | null;
  enabled: boolean;
  connectedAt: Date;
  tokenExpiresAt: Date | null;
}

/** Ключ и данные Threads для публикатора. `accountId: null` — основной аккаунт из Настроек. */
export async function resolveThreadsTarget(
  accountId: string | null,
  /** Снятие уже вышедшего поста разрешено и у выключенного аккаунта. */
  opts: { allowDisabled?: boolean } = {}
): Promise<ThreadsTarget | { error: string }> {
  if (!accountId) {
    const s = await prisma.settings.findUnique({ where: { id: "singleton" }, select: { threadsUserId: true, threadsAccessToken: true } });
    const token = decryptSecretSafe(s?.threadsAccessToken ?? null);
    return token && s?.threadsUserId
      ? { key: "THREADS", userId: s.threadsUserId, accessToken: token, label: "основной аккаунт" }
      : { error: "Основной аккаунт Threads не подключён" };
  }
  const row = await prisma.threadsAccount.findUnique({ where: { id: accountId } });
  if (!row) return { error: "Аккаунт Threads больше не подключён — выберите другой" };
  if (!row.enabled && !opts.allowDisabled) return { error: "Аккаунт Threads отключён в Настройках → Каналы связи" };
  const token = decryptSecretSafe(row.token);
  if (!token) return { error: "Не удалось прочитать ключ аккаунта Threads — подключите его заново" };
  return { key: `THREADS:${row.id}`, userId: row.externalId, accessToken: token, label: row.title };
}

export async function listThreadsAccounts(): Promise<ThreadsAccountSummary[]> {
  const rows = await prisma.threadsAccount.findMany({ orderBy: { createdAt: "asc" } });
  return rows.map((r) => ({
    id: r.id,
    title: r.title,
    username: r.username,
    avatarUrl: r.avatarUrl,
    enabled: r.enabled,
    connectedAt: r.connectedAt,
    tokenExpiresAt: r.tokenExpiresAt,
  }));
}

/**
 * Сохранить аккаунт после входа через Threads. Тот же аккаунт, что основной, ключ основного обновляет (одна запись
 * на человека); тот же, что уже есть среди дополнительных — обновляет его; новый — становится дополнительным,
 * а если основного ещё нет — основным.
 */
export async function saveThreadsLogin(input: {
  userId: string;
  token: string;
  expiresAt: Date;
  username: string | null;
  avatarUrl: string | null;
}): Promise<{ target: "primary" | "extra"; id: string | null }> {
  const settings = await prisma.settings.findUnique({ where: { id: "singleton" }, select: { threadsUserId: true, threadsAccessToken: true } });
  const hasPrimary = Boolean(settings?.threadsUserId && settings.threadsAccessToken);
  // Аккаунт, уже записанный дополнительным, не должен стать ещё и основным: иначе один человек окажется в выборе
  // дважды и ролик выйдет в него два раза подряд.
  const existingExtra = await prisma.threadsAccount.findUnique({ where: { externalId: input.userId }, select: { id: true } });
  if (!existingExtra && (!hasPrimary || settings?.threadsUserId === input.userId)) {
    // Переподключили ключ — пауза «Meta отозвала ключ» больше не нужна.
    await liftRevokedKeyPause("THREADS");
    await prisma.settings.update({
      where: { id: "singleton" },
      data: {
        threadsAccessToken: encryptSecret(input.token),
        threadsTokenExpiresAt: input.expiresAt,
        threadsUserId: input.userId,
        threadsUsername: input.username,
        threadsAvatarUrl: input.avatarUrl,
        threadsConnectedAt: new Date(),
      },
    });
    return { target: "primary", id: null };
  }
  const title = input.username ? `@${input.username}` : `Threads ${input.userId.slice(-4)}`;
  const row = await prisma.threadsAccount.upsert({
    where: { externalId: input.userId },
    create: { externalId: input.userId, title, username: input.username, avatarUrl: input.avatarUrl, token: encryptSecret(input.token), tokenExpiresAt: input.expiresAt },
    update: { title, username: input.username, avatarUrl: input.avatarUrl, token: encryptSecret(input.token), tokenExpiresAt: input.expiresAt, connectedAt: new Date(), enabled: true },
  });
  await liftRevokedKeyPause(`THREADS:${row.id}`);
  return { target: "extra", id: row.id };
}

/**
 * Переподключение снимает только паузу «Meta отозвала ключ» (190). Паузу за спам (368) не трогаем: новый ключ не
 * отменяет ограничение Meta, и следующий ролик в такой аккаунт может кончиться блокировкой посерьёзнее.
 */
async function liftRevokedKeyPause(key: string): Promise<void> {
  if ((await loadSafetySettings()).pauses[key]?.code === 190) await resumeAccount(key);
}

const REFRESH_BEFORE_EXPIRY_MS = 30 * 24 * 60 * 60 * 1000;
const MIN_TOKEN_AGE_MS = 24 * 60 * 60 * 1000;

/** Продлить ключи дополнительных аккаунтов (60 дней без продления — и ключ умирает). Зовётся тем же шагом cron, что и основной. */
export async function refreshExtraThreadsTokensIfDue(): Promise<{ refreshed: number; failed: number }> {
  let refreshed = 0;
  let failed = 0;
  const rows = await prisma.threadsAccount.findMany();
  for (const row of rows) {
    const token = decryptSecretSafe(row.token);
    if (!token || !row.tokenExpiresAt) continue;
    const expires = row.tokenExpiresAt.getTime();
    if (expires - Date.now() > REFRESH_BEFORE_EXPIRY_MS) continue;
    if (Date.now() - row.connectedAt.getTime() < MIN_TOKEN_AGE_MS) continue;
    if (Date.now() >= expires) continue;
    try {
      const res = await fetchWithRetry(`${THREADS_GRAPH_BASE}/refresh_access_token?grant_type=th_refresh_token&access_token=${encodeURIComponent(token)}`, {}, 20_000);
      const body = await readJson(res);
      const next = body.access_token as string | undefined;
      if (!res.ok || !next) throw new Error(graphErrorMessage(body, `HTTP ${res.status}`));
      await prisma.threadsAccount.update({
        where: { id: row.id },
        data: { token: encryptSecret(next), tokenExpiresAt: new Date(Date.now() + ((body.expires_in as number | undefined) ?? 60 * 24 * 60 * 60) * 1000) },
      });
      refreshed += 1;
    } catch (err) {
      failed += 1;
      void logSystemError("threads", `Ключ Threads «${row.title}» не продлён: ${describeError(err)}`, { dedupKey: `threads-refresh:${row.id}` });
    }
  }
  return { refreshed, failed };
}
