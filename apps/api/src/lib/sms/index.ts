import { reservePropertySms } from "./shareReservation.js";
import { notDialableReasonShort } from "@royal-home/shared";
/**
 * ОТПРАВКА СМС — одна точка на всю CRM (23.09.2026).
 *
 * Потребители: код при входе (lib/loginSmsCode.ts), рассылка объекта
 * клиентам ссылкой (routes/properties/smsShare.ts), ссылки после звонка консультанта
 * (lib/telephony/liveVoicePropertyTools.ts). Все идут через `sendSms`, и
 * каждая попытка ложится строкой в `SmsMessage` — по журналу видно, что ушло,
 * кому и почему не дошло, а отказ провайдера ещё и попадает в журнал ошибок.
 *
 * Провайдер — Payom (payom.tj, lib/sms/payom.ts; до 24.09 был OsonSMS, так и не
 * подключённый). Токен и имя отправителя — в Настройках (раздел «СМС» во
 * вкладке «Каналы связи»), не в .env: владелец заводит их сам, без правки
 * сервера. Не подключено — `sendSms` честно отвечает «СМС не подключены», ничего
 * не тратя.
 *
 * Доставку Payom сообщает вебхуком (routes/sms.ts, `/sms/webhook/payom/:key`):
 * адрес с секретом уходит в каждом запросе, статус ложится в
 * `SmsMessage.deliveryStatus`. Без CRM_PUBLIC_URL (стенд, тесты) адрес не
 * передаётся — СМС уходят, статус просто остаётся первым.
 *
 * ТЕСТЫ И СТЕНДЫ НЕ РАССЫЛАЮТ. `SMS_DRY_RUN=1` в окружении, а под vitest всегда,
 * отправка не выходит в сеть: строка журнала пишется со статусом DRY_RUN, ответ —
 * как у удачной отправки. Тест, которому нужен ответ провайдера, подменяет
 * транспорт через `__setSmsTransportForTests`.
 */
import { prisma } from "../../db.js";
import { decryptSecretSafe } from "../../crypto.js";
import { logSystemError } from "../systemError.js";
import { describeError } from "../describeError.js";
import { crmPublicBase } from "../crmPublicUrl.js";
import { payomBalance, payomSend, type PayomCredentials, type ProviderSendResult } from "./payom.js";
import { toSmsPhone } from "./phone.js";
import { applySmsReceipt } from "./receipts.js";
import { shortenLinksInSmsText } from "../shortLinks.js";
import { payomWebhookKey } from "./webhookKey.js";
import { smsLength } from "./length.js";
import { recordSmsReserveRefusal, rememberSmsBalance, smsReserveRefusal } from "./balanceGuard.js";

export { toSmsPhone } from "./phone.js";
export { smsLength, smsFitsOnePart, pickOnePartText } from "./length.js";

export const SMS_PROVIDERS = ["payom"] as const;
export type SmsProvider = (typeof SMS_PROVIDERS)[number];

/** CALL_PROPERTIES — ссылки на квартиры, обсуждённые с консультантом в звонке
 *  (lib/telephony/liveVoicePropertyTools.ts, 24.09.2026). */
/** SHOWING_CONFIRM — подтверждение показа, который робот записал в звонке
 *  (lib/telephony/liveVoiceClientTools.ts, 09.10.2026). */
/** MISSED_CALL_WA — ссылка на WhatsApp после неотвеченного входящего
 *  (lib/telephony/missedCallFollowup.ts, 18.11.2026). */
/** STAFF_WELCOME — новичку одна короткая ссылка на Шабнам (lib/newcomerChain.ts, 29.11.2026). */
export type SmsPurpose = "LOGIN_CODE" | "PROPERTY_SHARE" | "CALL_PROPERTIES" | "SHOWING_CONFIRM" | "OWNER_REPORT" | "MISSED_CALL_WA" | "STAFF_WELCOME" | "TEST";

/**
 * В каких СМС наши ссылки укорачиваются (lib/shortLinks.ts, 29.11.2026). НЕ укорачиваем:
 * OWNER_REPORT — в ссылке секретный токен отчёта, семь знаков короткого кода слабее его;
 * LOGIN_CODE и TEST — ссылок нет. Чужие адреса (wa.me и т.п.) остаются как были.
 */
const SHORTEN_PURPOSES: ReadonlySet<SmsPurpose> = new Set<SmsPurpose>(["PROPERTY_SHARE", "CALL_PROPERTIES", "SHOWING_CONFIRM", "MISSED_CALL_WA", "STAFF_WELCOME"]);

export interface SmsConfig extends PayomCredentials {
  provider: SmsProvider;
}

type Transport = (config: SmsConfig, phone: string, text: string, opts: { webhookUrl: string | null }) => Promise<ProviderSendResult>;

const realTransport: Transport = (config, phone, text, opts) => payomSend(config, phone, text, opts);

/** Куда Payom шлёт статусы доставки; null — публичный адрес CRM не настроен или не https. */
export function payomWebhookUrl(): string | null {
  const base = crmPublicBase();
  if (!base || !base.startsWith("https://")) return null;
  return `${base}/api/v1/sms/webhook/payom/${payomWebhookKey()}`;
}
let testTransport: Transport | null = null;

/** Только для тестов: подменить ответ провайдера (null — вернуть холостой режим). */
export function __setSmsTransportForTests(transport: Transport | null): void {
  testTransport = transport;
}

type BalanceReader = () => Promise<{ ok: true; balance: number; currency: string } | { ok: false; error: string }>;
let reserveReaderForTests: BalanceReader | null = null;

/** Только для тестов: включить проверку запаса остатка с подставленным чтением (иначе под тестами она выключена). */
export function __setSmsReserveReaderForTests(reader: BalanceReader | null): void {
  reserveReaderForTests = reader;
}

function isDryRun(): boolean {
  if (testTransport) return false;
  return process.env.SMS_DRY_RUN === "1" || !!process.env.VITEST;
}

/** Действующие реквизиты провайдера; null — СМС не подключены (чего-то не хватает). */
export async function loadSmsConfig(): Promise<SmsConfig | null> {
  const s = await prisma.settings.findUnique({
    where: { id: "singleton" },
    select: { smsProvider: true, smsApiToken: true, smsSender: true },
  });
  if (!s || s.smsProvider !== "payom") return null;
  const token = decryptSecretSafe(s.smsApiToken);
  if (!token || !s.smsSender) return null;
  return { provider: "payom", token, sender: s.smsSender };
}

export async function smsConfigured(): Promise<boolean> {
  return (await loadSmsConfig()) !== null;
}

export type SendSmsResult = { ok: true; id: string; parts: number | null; dryRun?: boolean; accepted: boolean; journalError?: boolean; reservedAt?: Date; providerMessageId?: string | null; deliveryStatus?: string | null } | { ok: false; error: string; /** Не ушло из-за запаса остатка (balanceGuard): повторять сейчас бессмысленно, пробовать после пополнения. */ skipped?: boolean; reserveLow?: boolean; failureOutcome?: "refused" | "unknown" };

export async function sendSms(params: {
  phone: string;
  text: string;
  purpose: SmsPurpose;
  /** Что записать в журнал вместо текста (код входа в базу не кладём). */
  journalText?: string;
  agentId?: string | null;
  clientId?: string | null;
  propertyId?: string | null;
  includeReceipt?: boolean;
}): Promise<SendSmsResult> {
  const phone = toSmsPhone(params.phone);
  if (!phone) return { ok: false, error: `СМС не отправить: ${notDialableReasonShort(params.phone)}`, ...(params.includeReceipt ? { failureOutcome: "refused" as const } : {}) };

  const config = await loadSmsConfig();
  if (!config) return { ok: false, error: "СМС не подключены: заполните раздел «СМС» в Настройках → Каналы связи", ...(params.includeReceipt ? { failureOutcome: "refused" as const } : {}) };

  // Остаток берегут для кодов входа: ниже порога остальные СМС не уходят (lib/sms/balanceGuard.ts).
  if (reserveReaderForTests || (!isDryRun() && !testTransport)) {
    const refusal = await smsReserveRefusal(params.purpose, reserveReaderForTests ?? (() => payomBalance(config)));
    if (refusal) {
      // Отказ по запасу считается по видам СМС (таблица SmsReserveRefusal, «Баланс» в настройках СМС). Строку FAILED в журнал
      // СМС НЕ пишем: она закрыла бы номер на 30 дней («уже писали»), а СМС по сути не отправлялась.
      void recordSmsReserveRefusal(params.purpose);
      void logSystemError("sms", `СМС не отправлено (${params.purpose}): остаток ниже запаса для кодов входа`, { dedupKey: "sms-reserve-low", dedupWindowMs: 6 * 60 * 60_000 });
      return { ok: false, error: refusal, reserveLow: true, ...(params.includeReceipt ? { failureOutcome: "refused" as const } : {}) };
    }
  }

  // Наши длинные ссылки — короткими (одна дверь на все СМС; сбой — текст как был).
  const text = SHORTEN_PURPOSES.has(params.purpose)
    ? await shortenLinksInSmsText(params.text, { agentId: params.agentId ?? null }).catch(() => params.text)
    : params.text;
  // Больше одной части — лишние деньги: пишем в журнал ошибок (ключ по назначению), отправку не блокируем.
  const length = smsLength(text);
  if (length.parts > 1) {
    void logSystemError("sms", `СМС «${params.purpose}» не влезает в одну часть: ${length.units} знаков, ${length.parts} части (в одной части ${length.singleLimit}). Сократите текст`, {
      dedupKey: `sms-multipart:${params.purpose}`,
    });
  }
  const dryRun = isDryRun();
  let reservation: { id: string; createdAt: Date } | undefined;
  if (params.purpose === "PROPERTY_SHARE") {
    const { agentId, clientId, propertyId } = params;
    if (!agentId || !clientId || !propertyId) return { ok: false, error: "Не указан получатель, объект или отправитель" };
    try {
      const attempt = await reservePropertySms({ agentId, clientId, propertyId, phone, text: params.journalText ?? text, provider: config.provider });
      if ("skipped" in attempt) return { ok: false, skipped: true, error: attempt.skipped };
      reservation = attempt;
    } catch (err) {
      void logSystemError("sms", `Бронь СМС не записана: ${describeError(err)}`);
      return { ok: false, error: "Не удалось зарезервировать СМС. Отправка остановлена" };
    }
  }
  const result: ProviderSendResult = dryRun
    ? { ok: true, messageId: null, parts: null, deliveryStatus: null }
    : await (testTransport ?? realTransport)(config, phone, text, { webhookUrl: payomWebhookUrl() });

  const receipt = {
    status: result.ok ? (dryRun ? "DRY_RUN" : "SENT")
      : reservation && result.failureOutcome !== "refused" ? "RESERVED" : "FAILED",
    providerMessageId: result.ok ? result.messageId : null,
    parts: result.ok ? result.parts : null,
    deliveryStatus: result.ok ? result.deliveryStatus : null,
    error: result.ok ? null : result.error.slice(0, 1000),
  };
  const acceptance = {
    accepted: !dryRun && result.ok,
    ...(reservation ? { dryRun, reservedAt: reservation.createdAt } : {}),
    ...(params.includeReceipt && result.ok ? { dryRun, providerMessageId: result.messageId, deliveryStatus: result.deliveryStatus } : {}),
  };
  let row: { id: string };
  try {
    row = reservation
      ? await prisma.smsMessage.update({ where: { id: reservation.id }, data: receipt, select: { id: true } })
      : await prisma.smsMessage.create({
          data: {
            phone, purpose: params.purpose, text: params.journalText ?? text, provider: config.provider,
            agentId: params.agentId ?? null, clientId: params.clientId ?? null, propertyId: params.propertyId ?? null,
            ...receipt,
          },
          select: { id: true },
        });
  } catch (err) {
    // СМС уже у провайдера, а запись в журнал не легла: бросать нельзя, иначе повтор (очередь, повторный запрос) отправит
    // второе СМС и деньги уйдут дважды. Отказ записать — в журнал ошибок, результат — «отправлено».
    if (!result.ok) throw err;
    void logSystemError("sms", `СМС «${params.purpose}» ушло к провайдеру, но запись в журнал СМС не сохранена: ${describeError(err)}`, { dedupKey: "sms-journal-write-after-send" });
    return { ok: true, id: reservation?.id ?? "", ...acceptance, journalError: true, parts: result.parts };
  }

  if (!result.ok) {
    void logSystemError("sms", `СМС не отправлено (${params.purpose}): ${result.error}`);
    return { ok: false, error: result.error, ...(params.includeReceipt ? { failureOutcome: result.failureOutcome ?? "unknown" } : {}) };
  }
  // Вебхук мог прийти раньше этой строки: применяем уже лежащую квитанцию (26.12.2026). Сбой сверки отправку не отменяет.
  const early = result.messageId
    ? await applySmsReceipt(result.messageId).catch((err) => {
        void logSystemError("sms", `Статус доставки СМС не сверен: ${describeError(err)}`, { dedupKey: "sms-receipt-apply" });
        return null;
      })
    : null;
  return { ok: true, id: row.id, ...acceptance, ...(early && params.includeReceipt ? { deliveryStatus: early } : {}), parts: result.parts };
}

export async function smsBalance(): Promise<{ ok: true; balance: number; currency: string } | { ok: false; error: string }> {
  const config = await loadSmsConfig();
  if (!config) return { ok: false, error: "СМС не подключены" };
  if (isDryRun()) return { ok: true, balance: 0, currency: "TJS" };
  const r = await payomBalance(config);
  if (r.ok && r.currency === "TJS") rememberSmsBalance(r.balance);
  return r;
}
