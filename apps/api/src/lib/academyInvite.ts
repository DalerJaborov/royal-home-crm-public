import { academyHomeLink, normalizeAcademyBot } from "@royal-home/shared";
import { describeError } from "./describeError.js";
import { logSystemError } from "./systemError.js";

/**
 * ЛИЧНАЯ ССЫЛКА В АКАДЕМИЮ ДЛЯ СОТРУДНИКА (24.12.2026, владелец: «стажёра… добавить в Академию — это бот, а потом в
 * группу Royal Home; Шабнам должна уметь всё сама»).
 *
 * Академия — отдельный бот (@royalhomeacademy_bot) со своей базой учеников; пускает по одноразовым приглашениям.
 * Её дверь для CRM — POST <ACADEMY_SERVICE_URL>/api/service/invite с общим секретом в заголовке
 * X-Academy-Service-Key: {crmRef: id сотрудника, name} → {result, link}. Одна ссылка на сотрудника: повтор отдаёт
 * ту же (дверь идемпотентна по crmRef), поэтому повторная отправка не плодит приглашения.
 *
 * ОДНА ДВЕРЬ: цепочка новичка (lib/newcomerChain.ts) и Шабнам («пришли N ссылку в Академию») зовут только её.
 * Отказ Академии, нет ключа или адреса, сбой сети — не ошибка цепочки: уходит общая ссылка (academyHomeLink),
 * где человек жмёт «Подать заявку», а руководитель подтверждает в Академии. Заблокированного в Академии не зовём.
 *
 * В Академию уходят только id сотрудника и его имя (без телефона). Ключ не пишется ни в журнал, ни в ошибку.
 */

export type AcademyInvite =
  | { kind: "personal"; link: string; state: "created" | "existing" | "joined" }
  | { kind: "public"; link: string; reason: string }
  | { kind: "blocked" };

export const ACADEMY_SERVICE_TIMEOUT_MS = 8_000;
const MIN_KEY_LENGTH = 32;
/**
 * Ссылку от Академии берём только такого вида: НАШ бот Академии (ACADEMY_BOT_USERNAME, тот же, что у общей ссылки)
 * и код приглашения, ничего больше. Ссылка на любого другого бота — как сбой: уходит общая ссылка.
 */
export function isOurAcademyInviteLink(link: string): boolean {
  const m = /^https:\/\/t\.me\/([A-Za-z0-9_]{5,32})\?start=[A-Za-z0-9_-]{6,64}$/.exec(link);
  return !!m && m[1]!.toLowerCase() === normalizeAcademyBot(process.env.ACADEMY_BOT_USERNAME).toLowerCase();
}

function serviceConfig(): { url: string; key: string } | { error: string } {
  const rawUrl = process.env.ACADEMY_SERVICE_URL?.trim();
  const key = process.env.ACADEMY_SERVICE_KEY?.trim();
  if (!rawUrl || !key) return { error: "связь с Академией не настроена" };
  if (key.length < MIN_KEY_LENGTH) return { error: "ключ связи с Академией слишком короткий" };
  let url: URL;
  try {
    url = new URL("/api/service/invite", rawUrl);
  } catch {
    return { error: "адрес Академии записан неверно" };
  }
  // Секрет уходит только по https; http — лишь на этот же компьютер (тесты, стенд).
  const local = url.hostname === "127.0.0.1" || url.hostname === "localhost";
  if (url.protocol !== "https:" && !(url.protocol === "http:" && local)) return { error: "адрес Академии должен начинаться с https://" };
  return { url: url.toString(), key };
}

function publicInvite(reason: string): AcademyInvite {
  return { kind: "public", link: academyHomeLink(process.env.ACADEMY_BOT_USERNAME), reason };
}

export async function issueAcademyInvite(agent: { id: string; fullName: string }): Promise<AcademyInvite> {
  const cfg = serviceConfig();
  if ("error" in cfg) return publicInvite(cfg.error);
  let status = 0;
  type ServiceBody = { result?: unknown; link?: unknown; error?: unknown };
  let body = null as ServiceBody | null;
  try {
    const res = await fetch(cfg.url, {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-Academy-Service-Key": cfg.key },
      body: JSON.stringify({ crmRef: agent.id, name: agent.fullName.replace(/\s+/g, " ").trim().slice(0, 100) }),
      signal: AbortSignal.timeout(ACADEMY_SERVICE_TIMEOUT_MS),
      redirect: "error",
    });
    status = res.status;
    body = (await res.json().catch(() => null)) as ServiceBody | null;
  } catch (err) {
    const reason = `Академия не ответила: ${describeError(err)}`;
    void logSystemError("api", `Ссылка в Академию: ${reason}. Новичку ушла общая ссылка`, { dedupKey: "academy-invite-unreachable", dedupWindowMs: 6 * 60 * 60_000 });
    return publicInvite(reason);
  }
  if (status === 409 && body?.error === "blocked") return { kind: "blocked" };
  const result = body?.result;
  const link = typeof body?.link === "string" ? body.link : "";
  if (status === 200 && (result === "created" || result === "existing" || result === "joined") && isOurAcademyInviteLink(link)) {
    return { kind: "personal", link, state: result };
  }
  const reason = status === 401 ? "Академия не приняла ключ связи" : status === 404 ? "у Академии выключена дверь для CRM" : `Академия ответила ${status}`;
  void logSystemError("api", `Ссылка в Академию: ${reason}. Новичку ушла общая ссылка`, { dedupKey: `academy-invite-${status}`, dedupWindowMs: 6 * 60 * 60_000 });
  return publicInvite(reason);
}

/** Текст сообщения сотруднику со ссылкой (RU + TJ, на «вы» и «шумо»). `first` — это первое сообщение цепочки. */
export function academyInviteDm(invite: Exclude<AcademyInvite, { kind: "blocked" }>, name: string, first: boolean): { ru: string; tg: string } {
  const hello = first
    ? { ru: `Здравствуйте, ${name}! Я Шабнам, помощница Royal Home. `, tg: `Ассалому алейкум, ${name}! Ман Шабнам, ёрдамчии Royal Home. ` }
    : { ru: "", tg: "" };
  const step = first
    ? { ru: "Первый шаг: Академия, наши уроки по продажам и CRM.", tg: "Қадами аввал: Академия, дарсҳои мо оид ба фурӯш ва CRM." }
    : { ru: "Академия Royal Home, наши уроки по продажам и CRM.", tg: "Академияи Royal Home, дарсҳои мо оид ба фурӯш ва CRM." };
  if (invite.kind === "public") {
    // Кнопка в Академии подписана по-таджикски («Дархост фиристодан», src/miniapp/texts.ts Академии) — так и называем.
    return {
      ru: `${hello.ru}${step.ru} Откройте её и нажмите «Дархост фиристодан» (подать заявку), руководитель подтвердит:`,
      tg: `${hello.tg}${step.tg} Онро кушоед ва «Дархост фиристодан»-ро пахш кунед, роҳбар тасдиқ мекунад:`,
    };
  }
  if (invite.state === "joined") {
    return {
      ru: `${hello.ru}Вы уже в Академии. Уроки ждут вас здесь:`,
      tg: `${hello.tg}Шумо аллакай дар Академия ҳастед. Дарсҳо шуморо дар ин ҷо интизоранд:`,
    };
  }
  // Кнопку запуска бота Telegram подписывает сам и по-разному на разных языках — её не называем.
  return {
    ru: `${hello.ru}${step.ru} Откройте ссылку, она только для вас и сработает один раз:`,
    tg: `${hello.tg}${step.tg} Ссылкаро кушоед, он танҳо барои шумо ва як бор кор мекунад:`,
  };
}
