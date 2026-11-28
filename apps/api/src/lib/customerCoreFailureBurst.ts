// «БОТ СБОИТ» — ТРЕВОГА ПО ЧИСЛУ ТЕХНИЧЕСКИХ СБОЕВ ХОДА (Б5, 29.11.2026, docs/bot-core-retry-29-11.md).
//
// ЗАЧЕМ. 26.11.2026 с 11:31 до 14:45 UTC (16:31–19:45 по Душанбе) 45 сообщений клиентов в 32 переписках закончились
// `current_artifact_revision_mismatch`: 3 ч 14 мин бот не ответил никому, и руководство об этом не узнало (в очереди
// тревог руководству за то окно — ни одной строки, ФАКТ прод). Тот же день, 14:17–01:01 UTC: 19 сообщений 13 человек на
// WhatsApp удержаны `own_phone_identity_unavailable` (второй номер ещё не был известен цифрами), в CRM ни чата, ни ответа.
//
// ЧЕМ ОТЛИЧАЕТСЯ ОТ СТОРОЖА «БОТ ЗАМОЛЧАЛ» (lib/botSilenceWatch.ts). Тот смотрит на признак: трое ждут дольше 10 минут
// И бот в этой группе не ответил никому. Он ловит полный простой, но молчит при частичном (бот отвечает половине, а
// половину роняет). Этот сторож смотрит на причину: сколько сообщений за последние 10 минут ядро удержало по
// ТЕХНИЧЕСКОЙ причине (список ниже, не решения продукта). Три и больше — одна тревога директору и администратору.
// Если эпизод «бот замолчал» уже открыт, второй пуш о том же не шлём (только строка в журнал).
//
// ПОРОГ — ПО ДАННЫМ. ФАКТ прод, 14 дней до 29.11.2026: окна «три и больше сбоев из списка за 10 минут» были только
// 26.11 (оба инцидента выше), ни одного ложного; в обычные дни — не больше одного сбоя за 10 минут.
//
// Клиенту ничего не пишет и ничего не повторяет: только журнал (logSystemError) и тревога руководству. Рубильник —
// тот же, что у сторожа «бот замолчал» (`botSilenceWatchEnabled`): одна возможность «бот сломался — сказать директору».
import { randomUUID } from "node:crypto";
import { pluralizeRu } from "@royal-home/shared";
import { prisma } from "../db.js";
import { automationSwitchOn } from "./automationSwitches.js";
import { enqueueDirectorAlert } from "./directorAlertQueue.js";
import { logSystemError } from "./systemError.js";

/** Технические причины удержания хода: поломка, а не решение бота молчать. Намеренное молчание
 *  (customerIntendedSilence.ts), пауза у человека (`original_context_changed`), спам и «не пишите» — не здесь. */
export const CUSTOMER_CORE_FAILURE_REASONS: readonly string[] = [
  "current_artifact_revision_mismatch", // код и активная версия бота разошлись после выката (26.11)
  "current_artifact_verification_unavailable",
  "customer_core_unavailable", // исключение внутри хода
  "original_final_stale", // принятый вход не читается
  "input_record_unavailable", // сообщение не легло в переписку CRM
  "storage_unavailable",
  "consume_job_gave_up", // очередь сдалась
  "recovery_unavailable",
  "classification_unavailable",
  "pending_unavailable",
  "own_phone_identity_unavailable", // наш второй номер WhatsApp неизвестен (26.11)
  "revision_unavailable",
  "pins_inconsistent",
  "operation_closed",
  "runtime_credentials_or_context",
];

/** Окно подсчёта и порог (см. «порог — по данным» выше). */
export const CORE_FAILURE_WINDOW_MINUTES = 10;
export const CORE_FAILURE_THRESHOLD = 3;
/** Пока сбои продолжаются — напоминание руководству не чаще. */
export const CORE_FAILURE_REMIND_MS = 60 * 60_000;
export const CORE_FAILURE_ALERT_TAG = "bot-core-failures";
/** Отметка «за этот час уже сказали» (ProcessedMessage): два процесса в одну минуту не шлют две тревоги. */
const CLAIM_CHANNEL = "customer-core-failure-burst";

export const CORE_FAILURE_TITLE = "Бот сбоит: клиенты остаются без ответа";

/** Текст руководству простыми словами, без кодов. Чистая функция. */
export function coreFailureAlertBody(count: number, people: number): string {
  return `За последние ${CORE_FAILURE_WINDOW_MINUTES} минут бот из-за технической ошибки не ответил на ` +
    `${count} ${pluralizeRu(count, ["сообщение", "сообщения", "сообщений"])} от ${people} ${pluralizeRu(people, ["клиента", "клиентов", "клиентов"])}. ` +
    "Чаще всего бот сам на них уже не ответит. Проверьте и ответьте вручную в CRM → Чаты; если сбои продолжаются, сообщите разработчику.";
}

export interface CoreFailureSnapshot { count: number; people: number; reasons: string[] }

export interface CoreFailureBurstDeps {
  switchOn(): Promise<boolean>;
  snapshot(): Promise<CoreFailureSnapshot>;
  /** Открыт эпизод «бот замолчал» — руководство уже знает. */
  silenceIncidentOpen(): Promise<boolean>;
  /** Атомарно: true — этот вызов первым занял слот напоминания. */
  claimAlertSlot(now: Date): Promise<boolean>;
  alert(snapshot: CoreFailureSnapshot): Promise<boolean>;
  log(snapshot: CoreFailureSnapshot): Promise<void>;
}

const defaultDeps: CoreFailureBurstDeps = {
  switchOn: () => automationSwitchOn("botSilenceWatchEnabled"),
  async snapshot() {
    const [row] = await prisma.$queryRaw<Array<{ count: bigint; people: bigint; reasons: string[] | null }>>`
      SELECT count(*) AS "count", count(DISTINCT COALESCE(t."conversationId", t."scopeKey")) AS "people",
        array_agg(DISTINCT t."errorCode") AS "reasons"
      FROM "CustomerPropertyIngressTicket" t
      WHERE t."processingState" = 'HELD' AND t."tombstonedAt" IS NULL
        AND t."errorCode" = ANY(${[...CUSTOMER_CORE_FAILURE_REASONS]}::text[])
        AND t."receivedAt" > now() - make_interval(mins => ${CORE_FAILURE_WINDOW_MINUTES}::int)`;
    return { count: Number(row?.count ?? 0), people: Number(row?.people ?? 0), reasons: row?.reasons ?? [] };
  },
  async silenceIncidentOpen() {
    return (await prisma.botSilenceIncident.count({ where: { recoveredAt: null } })) > 0;
  },
  async claimAlertSlot(now) {
    const recent = await prisma.pendingDirectorAlert.findFirst({
      where: { tag: CORE_FAILURE_ALERT_TAG, createdAt: { gte: new Date(now.getTime() - CORE_FAILURE_REMIND_MS) } }, select: { id: true } });
    if (recent) return false;
    const slot = String(Math.floor(now.getTime() / CORE_FAILURE_REMIND_MS));
    const claimed = await prisma.$executeRaw`INSERT INTO "ProcessedMessage" ("id","channel","messageId","createdAt","completedAt")
      VALUES (${randomUUID()}, ${CLAIM_CHANNEL}, ${slot}, now(), now()) ON CONFLICT ("channel","messageId") DO NOTHING`;
    return claimed === 1;
  },
  alert: (s) => enqueueDirectorAlert({ title: CORE_FAILURE_TITLE, body: coreFailureAlertBody(s.count, s.people), url: "/messages",
    tag: CORE_FAILURE_ALERT_TAG, recipientRoles: ["DIRECTOR", "ADMIN"], level: "CRITICAL", severity: "critical" }),
  log: (s) => logSystemError("ai", `Бот сбоит: за ${CORE_FAILURE_WINDOW_MINUTES} мин ${s.count} сообщ. клиентов удержаны по технической ` +
    `причине (${s.reasons.join(", ")}), клиентов ${s.people}`, { dedupKey: "customer-core-failure-burst", dedupWindowMs: CORE_FAILURE_REMIND_MS }),
};

export type CoreFailureBurstOutcome = "off" | "quiet" | "logged" | "alerted" | "already";

/** Тик (крон раз в две минуты). Не бросает: сбой самого сторожа — строка в журнал. */
export async function runCustomerCoreFailureBurstTick(deps: Partial<CoreFailureBurstDeps> = {}, now: Date = new Date()): Promise<CoreFailureBurstOutcome> {
  const d = { ...defaultDeps, ...deps };
  try {
    if (!(await d.switchOn())) return "off";
    const snapshot = await d.snapshot();
    if (snapshot.count < CORE_FAILURE_THRESHOLD) return "quiet";
    await d.log(snapshot);
    if (await d.silenceIncidentOpen()) return "logged";
    if (!(await d.claimAlertSlot(now))) return "already";
    await d.alert(snapshot);
    return "alerted";
  } catch (error) {
    void logSystemError("ai", `Сторож «бот сбоит» не отработал: ${error instanceof Error ? error.message : String(error)}`.slice(0, 500),
      { dedupKey: "customer-core-failure-burst-crashed", quietPult: true });
    return "quiet";
  }
}
