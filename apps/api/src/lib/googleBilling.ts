import jwt from "jsonwebtoken";

/**
 * РАСХОДЫ GOOGLE ИЗ БИЛЛИНГА (23.12.2026).
 *
 * Владелец: «чтобы из кабинета биллинга прям вся сумма должна была пойти, а не считать сами».
 * Google сам выгружает расходы платёжного счёта в BigQuery (стандартная выгрузка, все проекты
 * счёта); CRM раз в сутки читает оттуда сумму месяца. Google Ads в Cloud Billing не входит, фильтр
 * ниже — страховка: реклама ведётся отдельно.
 *
 * Выключатель — окружение: без ключа или имени таблицы модуль молчит, работает прежняя оценка ИИ.
 * Ключ — сервисный аккаунт только на чтение этой таблицы (JSON целиком в base64).
 */

const TOKEN_URL = "https://oauth2.googleapis.com/token";
const SCOPE = "https://www.googleapis.com/auth/bigquery";
const TIMEOUT_MS = 30_000;
/** Потолок чтения одного запроса — 1 ГБ: месячный бесплатный объём BigQuery 1 ТБ. */
const MAX_BYTES_BILLED = "1000000000";
/** Имя таблицы уходит в текст запроса — принимаем только project.dataset.table. */
const TABLE_RE = /^([a-z][a-z0-9-]{4,62})\.([A-Za-z0-9_]{1,200})\.([A-Za-z0-9_]{1,200})$/;

export interface GoogleBillingConfig { clientEmail: string; privateKey: string; project: string; table: string; location?: string }
export interface GoogleMonthCost {
  /** «2026-12» — месяц счёта Google (invoice.month). */
  month: string;
  amount: number;
  currency: string;
  /** Когда Google последний раз дописал строки этого месяца. */
  exportedAt: Date | null;
  /** Первый расход месяца в выгрузке: по нему видно, что прошлые дни ещё не догружены. */
  startedAt: Date | null;
}

/** null — выгрузка не подключена. Подключена, но испорчена — ошибка (без содержимого ключа). */
export function readGoogleBillingConfig(env: NodeJS.ProcessEnv = process.env): GoogleBillingConfig | null {
  const key = env.GOOGLE_BILLING_SA_B64?.trim();
  const table = env.GOOGLE_BILLING_TABLE?.trim();
  if (!key || !table) return null;
  const parts = TABLE_RE.exec(table);
  if (!parts) throw new Error("GOOGLE_BILLING_TABLE: нужен вид project.dataset.table");
  let parsed: { client_email?: unknown; private_key?: unknown };
  try {
    parsed = JSON.parse(Buffer.from(key, "base64").toString("utf8")) as typeof parsed;
  } catch {
    // Текст ошибки JSON.parse цитирует начало файла, то есть ключ, — в журнал его не пускаем.
    throw new Error("GOOGLE_BILLING_SA_B64: не читается, нужен JSON ключа в base64");
  }
  if (typeof parsed?.client_email !== "string" || typeof parsed.private_key !== "string") {
    throw new Error("GOOGLE_BILLING_SA_B64: в ключе нет client_email или private_key");
  }
  return { clientEmail: parsed.client_email, privateKey: parsed.private_key, project: parts[1]!, table, location: env.GOOGLE_BILLING_LOCATION?.trim() || undefined };
}

async function googleError(res: Response, what: string): Promise<Error> {
  const body = (await res.json().catch(() => null)) as { error?: { message?: string } | string; error_description?: string } | null;
  const reason = typeof body?.error === "object" ? body.error?.message : body?.error_description ?? body?.error;
  return new Error(`${what}: ${res.status}${reason ? ` ${String(reason).slice(0, 300)}` : ""}`);
}

async function accessToken(config: GoogleBillingConfig): Promise<string> {
  const assertion = jwt.sign({ scope: SCOPE }, config.privateKey, {
    algorithm: "RS256", issuer: config.clientEmail, audience: TOKEN_URL, expiresIn: "10m",
  });
  const res = await fetch(TOKEN_URL, {
    method: "POST",
    body: new URLSearchParams({ grant_type: "urn:ietf:params:oauth:grant-type:jwt-bearer", assertion }),
    signal: AbortSignal.timeout(TIMEOUT_MS),
  });
  if (!res.ok) throw await googleError(res, "Google не выдал доступ к биллингу");
  const body = (await res.json()) as { access_token?: string };
  if (!body.access_token) throw new Error("Google не выдал доступ к биллингу: пустой ответ");
  return body.access_token;
}

/** Суммы по месяцам счёта: расход плюс скидки (скидки у Google отрицательные), как в кабинете. */
export async function fetchGoogleMonthCosts(config: GoogleBillingConfig, months: readonly string[]): Promise<GoogleMonthCost[]> {
  if (!months.length) return [];
  const token = await accessToken(config);
  const query = `SELECT invoice.month AS m, currency,
  CAST(ROUND(SUM(CAST(cost AS NUMERIC)) + SUM(IFNULL((SELECT SUM(CAST(c.amount AS NUMERIC)) FROM UNNEST(credits) c), 0)), 2) AS STRING) AS total,
  UNIX_MILLIS(MAX(export_time)) AS exported, UNIX_MILLIS(MIN(usage_start_time)) AS started
FROM \`${config.table}\`
WHERE invoice.month IN UNNEST(@months) AND LOWER(IFNULL(service.description, '')) NOT LIKE '%google ads%'
GROUP BY m, currency`;
  const res = await fetch(`https://bigquery.googleapis.com/bigquery/v2/projects/${config.project}/queries`, {
    method: "POST",
    headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
    body: JSON.stringify({
      query, useLegacySql: false, location: config.location, timeoutMs: 20_000, maximumBytesBilled: MAX_BYTES_BILLED,
      parameterMode: "NAMED",
      queryParameters: [{
        name: "months",
        parameterType: { type: "ARRAY", arrayType: { type: "STRING" } },
        parameterValue: { arrayValues: months.map((m) => ({ value: m.replace("-", "") })) },
      }],
    }),
    signal: AbortSignal.timeout(TIMEOUT_MS),
  });
  if (!res.ok) throw await googleError(res, "Биллинг Google не ответил");
  const body = (await res.json()) as { jobComplete?: boolean; rows?: { f: { v: string | null }[] }[] };
  if (!body.jobComplete) throw new Error("Биллинг Google не успел посчитать сумму за 20 секунд");
  return (body.rows ?? []).map(({ f }) => {
    const [m, currency, total, exported, started] = f.map((cell) => cell.v);
    const amount = Number(total);
    if (!m || !/^\d{6}$/.test(m) || !currency || total == null || !Number.isFinite(amount)) throw new Error("Биллинг Google прислал непонятную строку");
    return { month: `${m.slice(0, 4)}-${m.slice(4)}`, amount, currency, exportedAt: exported ? new Date(Number(exported)) : null, startedAt: started ? new Date(Number(started)) : null };
  });
}
