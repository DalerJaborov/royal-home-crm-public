import { randomUUID } from "node:crypto";
import { dushanbeDayKey } from "@royal-home/shared";
import { prisma } from "../db.js";
import { automationSwitchOn } from "./automationSwitches.js";
import { logSystemError } from "./systemError.js";

/**
 * GOOGLE ОТКАЗАЛ В ОПЛАТЕ — КЛИЕНТ НЕ ОСТАЁТСЯ В ТИШИНЕ (23.12.2026, охота на ошибки 22.12; прод 13–14.12: 4–5 сообщений).
 *
 * HTTP 402 («закончилась предоплата») и 403 («проблема с оплатой или проверкой») — не минутный сбой: повтор того же хода
 * упрётся в тот же отказ, пока человек не пополнит счёт. Ход ядра заканчивался HELD (`customer_core_unavailable` или
 * `turn_unavailable`), клиенту — ничего, догона нет (пин хода у ядра не продлевается, customerTurnCatchUp.ts).
 *
 * Теперь (рубильник `botProviderRefusedLineEnabled`, ВКЛ):
 *  - клиенту — одна короткая ПРОВЕРЕННАЯ фраза без ИИ (дверь «это скажет агент» / просьба номера, lib/customerNoSilence.ts),
 *    без причины и без срока; не чаще одного раза на переписку (отметка `ProcessedMessage`, живёт 3 суток);
 *  - ответственному — сигнал «клиент ждёт» через ту же дверь (planSafetyLine → alertClientWaiting);
 *  - руководству — одна строка журнала с ключом дня Душанбе: пуш «новая проблема» не чаще раза в сутки (та же дверь, что у
 *    отказа Google в ассистенте CRM, ai/assistant.ts).
 * Чего здесь НЕТ: автоматического ответа клиенту после пополнения — ход ядра повторно не закрепляется по устройству;
 * клиент уже получил фразу, а сотрудник — сигнал.
 */
const LINE_MARK = "customer-provider-refused-line";

/** Отказ поставщика ИИ по оплате/доступу: повтор бессмыслен, пока человек не починит счёт. */
export function providerRefusedCause(cause: string | undefined | null): cause is "provider_http_402" | "provider_http_403" {
  return cause === "provider_http_402" || cause === "provider_http_403";
}

/** Руководству — одна строка на день Душанбе (новый ключ дня = новый пуш «новая проблема»). Не бросает. */
export async function alarmProviderRefused(cause: "provider_http_402" | "provider_http_403", now: Date = new Date()): Promise<void> {
  const status = cause === "provider_http_402" ? "402" : "403";
  await logSystemError("ai",
    `Google не принимает оплату ИИ (HTTP ${status}): бот клиентам по существу не отвечает. Клиент получает одну короткую ` +
    `фразу «агент свяжется», ответственный — сигнал. Пополните счёт или проверьте оплату в Google AI Studio.`,
    { dedupKey: `customer-provider-refused:${dushanbeDayKey(now)}`, dedupWindowMs: 24 * 60 * 60 * 1000 })
    .catch(() => undefined);
}

/** Можно ли сказать клиенту фразу «ИИ-сервис не работает»: рубильник ВКЛ и в этой переписке её ещё не было. */
export async function providerRefusedLineAllowed(conversationId: string | null | undefined): Promise<boolean> {
  if (!conversationId) return false;
  try {
    if (!(await automationSwitchOn("botProviderRefusedLineEnabled"))) return false;
    const said = await prisma.processedMessage.findUnique({ where: { channel_messageId: { channel: LINE_MARK, messageId: conversationId } },
      select: { id: true } });
    return !said;
  } catch {
    return false;
  }
}

/** Фраза поставлена в очередь: второй раз в этой переписке её не будет. Не бросает. */
export async function noteProviderRefusedLine(conversationId: string): Promise<void> {
  await prisma.$executeRaw`INSERT INTO "ProcessedMessage" ("id","channel","messageId","createdAt","completedAt")
    VALUES (${randomUUID()}, ${LINE_MARK}, ${conversationId}, now(), now()) ON CONFLICT ("channel","messageId") DO NOTHING`
    .catch(() => undefined);
}
