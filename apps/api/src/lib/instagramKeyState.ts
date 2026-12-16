/**
 * ЛИЧНЫЙ КЛЮЧ INSTAGRAM НЕ ПРИНЯТ — ЧТО ДЕЛАТЬ (16.12.2026).
 *
 * @royal.home.tj прошёл проверку Meta, пароль сменён, личный ключ (IGAA…) отвечает 401/190, а ключ
 * компании и маркер Страницы живы. Здесь две вещи, общие для всех, кто раньше ходил только личным:
 *  - чтение (статистика, тепловая карта) — личный ключ не принят, значит через Страницу (metaEternalTokens.ts);
 *  - запись с ОДНОЙ физической попыткой (управляемый ответ и модерация комментариев ядром) — путь
 *    выбирается ДО отправки по пробе «жив ли личный ключ», второй отправки не бывает.
 * Переписку, публикацию и обычные ответы на комментарии это не трогает: у них свои двери.
 */
import { createHash } from "node:crypto";
import { prisma } from "../db.js";
import { decryptSecretSafe } from "../crypto.js";
import { fetchWithRetry } from "../messengers/meta.js";
import { GRAPH_VERSION, instagramApiUrl, instagramRequest, isFacebookLoginToken } from "../messengers/metaGraph.js";
import { instagramPageTokenFor, instagramReadRequest } from "./metaEternalTokens.js";
import { isInstagramKeyRefusal } from "./instagramAccountAccess.js";

const PROBE_TIMEOUT_MS = 5_000;
const ANSWER_TTL_MS = 10 * 60_000;
/** Сеть или 5xx — «не узнали»: спрашиваем снова скоро, а до тех пор считаем ключ живым (прежний путь). */
const NO_ANSWER_TTL_MS = 60_000;

const probes = new Map<string, { until: number; refused: Promise<boolean> }>();

export function resetInstagramKeyStateCache(): void {
  probes.clear();
}

/** Meta отвергла личный ключ аккаунта (401 / 190 / 102). Ключ Страницы (EAA) личным не считается. */
export function instagramPersonalKeyIsRefused(token: string): Promise<boolean> {
  if (!token || isFacebookLoginToken(token)) return Promise.resolve(false);
  const key = createHash("sha256").update(token).digest("hex");
  const hit = probes.get(key);
  if (hit && Date.now() < hit.until) return hit.refused;
  const entry = { until: Date.now() + ANSWER_TTL_MS, refused: Promise.resolve(false) };
  entry.refused = (async () => {
    try {
      const req = instagramRequest(instagramApiUrl(`/${GRAPH_VERSION}/me?fields=id`), token);
      const res = await fetch(req.url, { headers: req.headers, signal: AbortSignal.timeout(PROBE_TIMEOUT_MS) });
      if (res.ok) return false;
      const refused = isInstagramKeyRefusal(res.status, await res.text());
      if (!refused) entry.until = Date.now() + NO_ANSWER_TTL_MS;
      return refused;
    } catch {
      entry.until = Date.now() + NO_ANSWER_TTL_MS;
      return false;
    }
  })();
  probes.set(key, entry);
  return entry.refused;
}

/**
 * Маркер Страницы вместо личного — только если у аккаунта есть путь через Страницу И личный ключ не
 * принят. null — идти прежним путём. Без пути через Страницу проба не делается вовсе.
 */
export async function instagramPageTokenForRefusedKey(token: string): Promise<string | null> {
  const pageToken = await instagramPageTokenFor(token);
  if (!pageToken) return null;
  return (await instagramPersonalKeyIsRefused(token)) ? pageToken : null;
}

/**
 * Для Настроек → Каналы: у каких аккаунтов Instagram личный ключ не принят. "page" — работа идёт через
 * Страницу ключом компании; "silent" — пути через Страницу нет, аккаунт молчит. Живых и закрытых с отметкой
 * (о них экран говорит сам) в ответе нет. Никогда не бросает.
 */
export async function instagramRefusedPersonalKeys(): Promise<Map<string, "page" | "silent">> {
  const out = new Map<string, "page" | "silent">();
  try {
    const rows = await prisma.messengerAccount.findMany({ where: { channel: "INSTAGRAM", enabled: true, accessLostAt: null },
      select: { id: true, token: true }, take: 50 });
    await Promise.all(rows.map(async (row) => {
      const token = decryptSecretSafe(row.token);
      if (!token || !(await instagramPersonalKeyIsRefused(token))) return;
      out.set(row.id, (await instagramPageTokenFor(token)) ? "page" : "silent");
    }));
  } catch (err) {
    console.warn("[instagram] состояние личных ключей не прочитано:", err instanceof Error ? err.message : String(err));
  }
  return out;
}

/**
 * Чтение по Instagram. Личный ключ жив — прежний личный запрос, без изменений. Не принят и есть путь
 * через Страницу — читаем Страницей ключом компании.
 */
export async function fetchInstagramRead(path: string, token: string, timeoutMs?: number): Promise<Response> {
  const req = (await instagramPageTokenForRefusedKey(token))
    ? await instagramReadRequest(path, token)
    : instagramRequest(instagramApiUrl(path), token);
  return fetchWithRetry(req.url, { headers: req.headers }, timeoutMs);
}
