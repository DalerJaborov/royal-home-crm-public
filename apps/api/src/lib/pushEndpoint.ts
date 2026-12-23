/**
 * АДРЕС ПОДПИСКИ НА УВЕДОМЛЕНИЯ — ТОЛЬКО ПУШ-СЕРВИСЫ БРАУЗЕРОВ (23.12.2026).
 *
 * Подписку присылает браузер сотрудника, а сервер потом сам ходит по её адресу. Без списка
 * сервер ходил бы по любому адресу из запроса. Разрешены https и узлы Google (Chrome, Edge на
 * Android, Samsung, Opera), Apple (Safari), Mozilla (Firefox), Microsoft (Edge на Windows):
 * узел целиком или его поддомен. Рубильник: PUSH_ENDPOINT_ALLOWLIST=0 — проверка выключена.
 * Новый законный сервис виден в журнале ошибок (routes/push.ts пишет узел отказа) — добавить сюда.
 */
export const PUSH_SERVICE_HOSTS = [
  "fcm.googleapis.com",
  "android.googleapis.com",
  "push.apple.com",
  "push.services.mozilla.com",
  "notify.windows.com",
] as const;

export function pushEndpointAllowlistEnabled(): boolean {
  return process.env.PUSH_ENDPOINT_ALLOWLIST !== "0";
}

/** Узел адреса подписки, если это корректная ссылка; иначе null. */
export function pushEndpointHost(endpoint: string): string | null {
  try {
    return new URL(endpoint).hostname.toLowerCase();
  } catch {
    return null;
  }
}

export function isAllowedPushEndpoint(endpoint: string): boolean {
  let url: URL;
  try {
    url = new URL(endpoint);
  } catch {
    return false;
  }
  if (url.protocol !== "https:" || url.username || url.password) return false;
  const host = url.hostname.toLowerCase();
  return PUSH_SERVICE_HOSTS.some((allowed) => host === allowed || host.endsWith(`.${allowed}`));
}
