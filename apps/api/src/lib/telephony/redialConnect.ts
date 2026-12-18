import { amiActionRetrying, loadAmiCredentials } from "./amiClient.js";
import { packetHasCategory, ROUTE_DIALPLAN_FILE } from "./dialplanContext.js";

/**
 * ПУТЬ «РОБОТ СОЕДИНЯЕТ КЛИЕНТА С АГЕНТОМ НА МОБИЛЬНЫЙ» НА СТАНЦИИ (19.12.2026, автодозвон «сначала клиент»).
 *
 * Одно место на имена контекстов, переменных и вопрос «установлен ли путь на станции». Диалплан —
 * ops/asterisk/extensions_custom.conf, секции royalhome-redial-connect и royalhome-redial-ack; выкат CRM его
 * не ставит, его кладут руками с отдельного «да» владельца. Пока его нет, автодозвон идёт «сначала агент».
 *
 * Чем путь отличается от royalhome-agent-route (там входящие и переводы консультанта, их не трогаем):
 * запись с номером клиента в имени файла (у канала робота номера нет), агент подтверждает соединение
 * кнопкой 1 (иначе автоответчик оператора «принял» бы клиента), не принял — клиенту робот говорит, что
 * специалист перезвонит, а не автоответчик.
 */

export const REDIAL_CONNECT_CONTEXT = "royalhome-redial-connect";
export const REDIAL_ACK_CONTEXT = "royalhome-redial-ack";
export const REDIAL_CONNECT_EXTEN = "agent";
/** Номер клиента для имени файла записи (цифры набора). */
export const REDIAL_CLIENT_VAR = "RH_RC_CLIENT";
/** Внутренний номер агента для имени файла записи: по нему findRecording отличает этот разговор. */
export const REDIAL_EXT_VAR = "RH_RC_EXT";
/** Агент нажал 1: диалплан ставит эту переменную на плече агента, значение — id канала клиента. */
export const REDIAL_ACK_VAR = "RH_RC_ACK";
/** Аргумент Stasis, с которым канал клиента возвращается к роботу, когда агент не подтвердил. */
export const REDIAL_MISSED_ARG = "redial-missed";
/** Сколько звонит мобильный агента (через транк ~30 с, решение 19.12.2026). */
export const REDIAL_CONNECT_RING_SECONDS = 30;
/**
 * Сколько ждём возврата канала к роботу после перевода: звонок агенту, подсказка и два раза «нажмите 1»
 * (2 × (подсказка + 6 с)) с запасом. Дольше канал вернуться не может: после подтверждения он уже не вернётся.
 */
export const REDIAL_RETURN_WAIT_MS = 3 * 60_000;

export type RedialConnectStatus = "present" | "missing" | "unknown" | "no_station";

/**
 * Установлен ли путь на станции: ОБЕ секции в extensions_custom.conf. «Станция не ответила» — не «да»:
 * путь не проверен, и клиент не должен попасть в непроверенный диалплан.
 *
 * БЕЗ КЭША, в отличие от stationHasContext (там подтверждённое «есть» живёт 30 минут). Откат здесь — удалить
 * секции со станции, и с кэшем CRM ещё полчаса уводила бы клиентов в контекст, которого нет. Один GetConfig
 * (~0,2 с) на решение тика и один на сам перевод — не чаще раза в минуту.
 */
export async function stationRedialConnectStatus(): Promise<RedialConnectStatus> {
  const ami = await loadAmiCredentials();
  if (!ami) return "no_station";
  const result = await amiActionRetrying(ami, "GetConfig", { Filename: ROUTE_DIALPLAN_FILE }, { timeoutMs: 3_000 });
  if (!result.ok) return "unknown";
  const has = (context: string) => result.packets.some((packet) => packetHasCategory(packet, context));
  return has(REDIAL_CONNECT_CONTEXT) && has(REDIAL_ACK_CONTEXT) ? "present" : "missing";
}

/** Дополнительные переменные канала для этого пути (к общим RH_ROUTE_* перевода). */
export function redialConnectVariables(input: { clientPhone: string; agentExtension: string }): [string, string][] {
  return [
    [REDIAL_CLIENT_VAR, input.clientPhone.replace(/\D/g, "")],
    [REDIAL_EXT_VAR, input.agentExtension],
  ];
}

/** Фразы робота, когда агент не подтвердил: на «вы»/«шумо», без «агент» и «лутфан». Таджикский не проверен носителем. */
export const REDIAL_MISSED_RU = "Специалист сейчас не смог ответить. Он перезвонит вам сам в ближайшее время. До свидания!";
export const REDIAL_MISSED_TG = "Мутахассис ҳозир ҷавоб дода натавонист. Худаш ба шумо ба наздикӣ занг мезанад. Хайр!";

export function buildRedialMissedPrompt(): string {
  return [
    "Ты робот агентства недвижимости Royal Home в Душанбе. Минуту назад ты пообещал собеседнику соединить его со специалистом, но специалист не ответил.",
    "Обращайся строго на «вы» (по-таджикски «шумо»).",
    `Скажи ровно это, сначала по-таджикски, потом по-русски: «${REDIAL_MISSED_TG}» «${REDIAL_MISSED_RU}»`,
    "Ничего не обсуждай и на вопросы не отвечай: «специалист перезвонит вам сам». Сразу после фразы вызови end_call.",
  ].join("\n");
}

export const REDIAL_MISSED_TRIGGER = "(Специалист не ответил. Скажи фразу о том, что он перезвонит сам, и заверши звонок.)";
