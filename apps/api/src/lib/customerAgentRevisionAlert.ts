import { prisma } from "../db.js";
import { enqueueDirectorAlert } from "./directorAlertQueue.js";
import { sendSilenceTelegram } from "./botSilenceWatch.js";
import { logSystemError } from "./systemError.js";

/** A stale core stays silent in every connected dialog until an administrator
 * presses «Обновить версию бота», so the stop must be loud. One journal line per
 * revision per process (this set) plus a long DB dedup window across processes
 * and restarts; the model/provider never see this path and nothing here refreshes
 * the revision: an ordinary code-only release is adopted by customerAgentAutoRefresh.ts,
 * and this alert fires only when that is not allowed (prompt/tools/limits/provider
 * changed, upgrade needs a decision) or the core stays busy past the grace. */
/** Owner 10.12.2026: while the core stays held, repeat the loud alert every 30 minutes (was once a day). */
export const REVISION_HELD_REPEAT_MS = 30 * 60_000;
const reported = new Map<string, number>();
const DAY = 24 * 60 * 60_000;
/** Заголовок пуша руководству — о ПРИЧИНЕ; у сторожа «бот замолчал» (lib/botSilenceWatch.ts) свой, о клиентах:
 * два одинаковых пуша подряд о том же простое читались бы как дубль. */
export const BOT_STOPPED_TITLE = "Бот остановился после обновления CRM";

export type CustomerAgentRevisionHeldReason = "current_artifact_revision_mismatch" | "current_artifact_verification_unavailable" |
  /** The automatic refresh is allowed but the core is not idle past the grace: the button would fail the same way. */
  "core_idle_blocked";

/** Plain words for each code of customer_agent_core_idle_blockers() (migration 20261126190000). */
const IDLE_BLOCKER_WORDS: Record<string, string> = {
  customer_turn: "сообщение клиента ещё в работе у бота",
  instagram_comment: "комментарий в Instagram ещё в работе",
  telegram_comment: "комментарий в Telegram ещё в работе",
  delivery: "ответ клиенту ещё отправляется или его доставка не подтверждена",
  public_effect: "действие с публичным комментарием ещё выполняется",
  provider_operation: "ещё идёт запрос к ИИ",
};
export function describeCustomerAgentIdleBlockers(codes: readonly string[]): string {
  const words = codes.map(code => IDLE_BLOCKER_WORDS[code] ?? code).slice(0, 6);
  return words.length ? words.join("; ") : "причину прочитать не удалось";
}

/** Error text only, never the stack or provider/customer data; bounded. */
function errorText(error: unknown): string {
  return (error instanceof Error ? `${error.name}: ${error.message}` : String(error)).replace(/\s+/g, " ").slice(0, 200);
}

/** Until this moment a post-deploy automatic refresh (customerAgentAutoRefresh.ts)
 * is still deciding or waiting for idle: a mismatch is expected and must not
 * page the director. Time-bounded, so a stuck attempt cannot mute the alert. */
let autoRefreshPendingUntil = 0;
export function setCustomerAgentAutoRefreshPending(pending: boolean, until = Date.now() + 15 * 60_000): void {
  autoRefreshPendingUntil = pending ? until : 0;
}

/** `detail`: the error for a verification failure, the blocker codes for `core_idle_blocked`. */
export async function reportCustomerAgentRevisionHeld(revisionId: string, reason: CustomerAgentRevisionHeldReason, detail?: unknown): Promise<void> {
  if (reason === "current_artifact_revision_mismatch" && Date.now() < autoRefreshPendingUntil) return;
  const key = `${reason}:${revisionId}`;
  const last = reported.get(key);
  if (last !== undefined && Date.now() - last < REVISION_HELD_REPEAT_MS) return;
  reported.set(key, Date.now());
  const short = revisionId.slice(0, 12);
  const idle = reason === "core_idle_blocked";
  const message = reason === "current_artifact_revision_mismatch"
    ? `Ядро нового бота остановлено: установленный код не совпадает с активной версией ${short}. Откройте Настройки → Новый бот → «Обновить версию бота». Пока это не сделано, бот не отвечает в подключённых диалогах`
    : idle
    ? `Ядро нового бота остановлено: после выката оно ждёт, когда закончится текущая работа, и ждёт уже больше 10 минут (версия ${short}). ` +
      `Мешает: ${describeCustomerAgentIdleBlockers(Array.isArray(detail) ? detail.map(String) : [])}. ` +
      "Кнопка «Обновить версию бота» сейчас не поможет — она ждёт того же. Если это держится больше часа, нужен разработчик. Пока бот не отвечает в подключённых диалогах"
    : `Ядро нового бота остановлено: не удалось проверить установленный код против активной версии ${short} (${errorText(detail)}). Откройте Настройки → Новый бот → «Обновить версию бота». Пока это не сделано, бот не отвечает в подключённых диалогах`;
  try {
    await logSystemError("ai", message, { dedupKey: `customer-agent-revision-held:${revisionId}`, dedupWindowMs: DAY });
  } catch {
    // The journal itself must never turn a held turn into an exception.
    reported.delete(key);
    return;
  }
  await alertDirectorsLoud(revisionId, idle);
}

/**
 * Пуш директору и администратору — один на версию (05.11.2026).
 *
 * Общая рассылка об ошибках убрана владельцем 02.10.2026 как спам, и строка в
 * журнале попадала к нему только утренним отчётом: 03–05.11 бот молчал двое
 * суток во всех каналах ядра (комментарии и директ Instagram, WhatsApp, Facebook),
 * пока владелец не заметил сам. Остановленное ядро — это «теряем клиента», а не
 * шум: тревога уровня CRITICAL со ссылкой прямо на кнопку. Повтор гасит метка за
 * сутки (api и worker проверяют версию при старте оба); отказ очереди ход не роняет.
 */
async function alertDirectorsLoud(revisionId: string, idleBlocked = false): Promise<void> {
  const tag = `customer-agent-held:${revisionId.slice(0, 12)}`;
  try {
    // 10.12.2026: не раз в сутки, а каждые 30 минут, пока бот стоит; звонит и ночью (`realtime`),
    // тот же текст — в Telegram со звуком. 09–10.12 первая тревога ушла в 01:32, но телефон
    // зазвонил только в 08:00 (тихие часы), а повтора не было вовсе.
    const already = await prisma.pendingDirectorAlert.findFirst({
      where: { tag, createdAt: { gte: new Date(Date.now() - REVISION_HELD_REPEAT_MS) } }, select: { id: true },
    });
    if (already) return;
    // Ночью звонит только ПЕРВАЯ за сутки (ревью #602): дальше громкие напоминания ведёт сторож «бот замолчал»,
    // и только пока клиенты правда ждут; иначе две тревоги звонили бы по очереди всю ночь.
    const first = !(await prisma.pendingDirectorAlert.findFirst({
      where: { tag, createdAt: { gte: new Date(Date.now() - DAY) } }, select: { id: true },
    }));
    const text = { title: BOT_STOPPED_TITLE, body: idleBlocked ? IDLE_BODY : BUTTON_BODY };
    const queued = await enqueueDirectorAlert({
      // Те же люди и тот же язык, что у сторожа «бот замолчал» (lib/botSilenceWatch.ts, владелец 27.11.2026: «по-человечески,
      // а не по-технически»): что случилось для клиентов и что делать сейчас, без версий и кодов.
      title: BOT_STOPPED_TITLE,
      // Idle-blocked: the button hits the same wait, so do not send the owner to it (prod 26.11.2026).
      body: text.body,
      url: "/settings?tab=bot&task=rollout",
      level: "CRITICAL",
      severity: "critical",
      realtime: first,
      tag,
      recipientRoles: ["DIRECTOR", "ADMIN"],
    });
    if (queued) await sendSilenceTelegram({ ...text, loud: first }, new Date());
  } catch {
    // Строка в журнале уже есть; пуш — второй канал, ход из-за него не падает.
  }
}
const IDLE_BODY = "После обновления CRM бот остановился и не отвечает клиентам: ждёт окончания текущей работы дольше 10 минут. " +
  "Кнопка «Обновить версию бота» сейчас не поможет, сообщите разработчику. Пока бот молчит, отвечайте клиентам вручную в CRM → Чаты.";
const BUTTON_BODY = "После обновления CRM бот остановился и не отвечает клиентам. Чтобы запустить: Настройки → Новый бот → «Обновить версию бота». " +
  "Пока бот молчит, отвечайте клиентам вручную в CRM → Чаты.";

/** Test seam: the per-process memo is module state. */
export function resetCustomerAgentRevisionAlertMemo(): void { reported.clear(); autoRefreshPendingUntil = 0; }

/**
 * «Бот обновлён» — уведомление, а не решение (владелец 10.12.2026). Автообновление
 * само перешло на версию с новыми правилами/знаниями; директору и администратору
 * одна тихая запись в колокольчике на версию, без звонка телефона.
 */
export const BOT_UPDATED_TITLE = "Бот обновлён";
export async function notifyCustomerAgentAutoAdopted(revisionId: string): Promise<void> {
  const tag = `customer-agent-updated:${revisionId.slice(0, 12)}`;
  try {
    if (await prisma.pendingDirectorAlert.findFirst({ where: { tag }, select: { id: true } })) return;
    await enqueueDirectorAlert({
      title: BOT_UPDATED_TITLE,
      body: "После обновления CRM бот сам перешёл на новую версию: изменились его правила или знания. Он продолжает отвечать клиентам, ничего нажимать не нужно.",
      url: "/settings?tab=bot&task=rollout",
      level: "OTHER",
      tag,
      recipientRoles: ["DIRECTOR", "ADMIN"],
    });
  } catch {
    // Уведомление — не условие работы бота: версия уже переключена.
  }
}
