import { amiActionRetrying, loadAmiCredentials } from "./amiClient.js";
import { packetHasCategory, ROUTE_DIALPLAN_FILE } from "./dialplanContext.js";

/**
 * ПУТЬ «РОБОТ СОЕДИНЯЕТ КЛИЕНТА С АГЕНТОМ НА МОБИЛЬНЫЙ» НА СТАНЦИИ (19.12.2026, автодозвон «сначала клиент»).
 *
 * Одно место на имена контекстов, переменных, фразы и вопрос «установлен ли путь на станции». Диалплан —
 * ops/asterisk/extensions_custom.conf, секции REDIAL_STATION_CONTEXTS; выкат CRM его не ставит, его кладут
 * руками с отдельного «да» владельца. Пока его нет, автодозвон идёт «сначала агент».
 *
 * Как идёт звонок по станции (ревью 19.12.2026, PR #626):
 *  1. royalhome-redial-robot — робот набирает клиента ЧЕРЕЗ ДИАЛПЛАН (контекст сам зовёт Stasis). Канал,
 *     набранный прямо в приложение, после continue станция кладёт, и клиент не дошёл бы до агента.
 *  2. royalhome-redial-connect — канал клиента после робота: запись out-<клиент>-<агент>-…, музыка, звонок
 *     в цепочку подтверждения Local/agent@royalhome-redial-confirm. Канал Local «отвечает» клиенту только
 *     после кнопки 1 агента, поэтому пока агент слушает подсказку, клиент слышит музыку, а положивший трубку
 *     агент не роняет клиента: для клиента это просто «не ответили».
 *  3. royalhome-redial-confirm — звонок агенту (мобильный или аппарат), после ответа на его плече
 *     royalhome-redial-ack: подсказка о клиенте и свой звук «нажмите один». Не нажал — агента отключают.
 *  4. royalhome-redial-bridged — момент соединения с клиентом: RH_RC_ACK (id канала клиента) для CRM, от него
 *     считается разговор.
 *  5. Не соединили — станция сама играет клиенту записанную фразу «специалист перезвонит» (tg, потом ru) и
 *     кладёт трубку. Робот обратно не нужен: без состояния в памяти CRM перезапуск ничего не ломает.
 * Стадии для честного итога в карточке — RH_RC_STAGE на канале клиента: missed (сейчас скажем фразу), said.
 */

export const REDIAL_ROBOT_CONTEXT = "royalhome-redial-robot";
export const REDIAL_ROBOT_EXTEN = "s";
export const REDIAL_CONNECT_CONTEXT = "royalhome-redial-connect";
export const REDIAL_CONFIRM_CONTEXT = "royalhome-redial-confirm";
export const REDIAL_ACK_CONTEXT = "royalhome-redial-ack";
export const REDIAL_BRIDGED_CONTEXT = "royalhome-redial-bridged";
export const REDIAL_CONNECT_EXTEN = "agent";
/** Все секции пути: нет хоть одной — путь не установлен. */
export const REDIAL_STATION_CONTEXTS = [
  REDIAL_ROBOT_CONTEXT,
  REDIAL_CONNECT_CONTEXT,
  REDIAL_CONFIRM_CONTEXT,
  REDIAL_ACK_CONTEXT,
  REDIAL_BRIDGED_CONTEXT,
] as const;

/** Номер клиента для имени файла записи (цифры набора). */
export const REDIAL_CLIENT_VAR = "RH_RC_CLIENT";
/** Внутренний номер агента для имени файла записи: по нему findRecording отличает этот разговор. */
export const REDIAL_EXT_VAR = "RH_RC_EXT";
/** Файл «нажмите один» на языке агента (имя на станции, без расширения). */
export const REDIAL_PRESS_VAR = "RH_RC_PRESS";
/** Файлы фразы клиенту «специалист перезвонит»: таджикский и русский. */
export const REDIAL_MISSED_TG_VAR = "RH_RC_MISSED_TG";
export const REDIAL_MISSED_RU_VAR = "RH_RC_MISSED_RU";
/** Клиент соединён с агентом: переменная на канале Local, значение — id канала клиента. */
export const REDIAL_ACK_VAR = "RH_RC_ACK";
/** Стадия «не соединили» на канале клиента: missed — играем фразу, said — фраза доиграна. */
export const REDIAL_STAGE_VAR = "RH_RC_STAGE";
export type RedialStage = "missed" | "said";
/** Сколько звонит мобильный агента (через транк ~30 с, решение 19.12.2026). */
export const REDIAL_CONNECT_RING_SECONDS = 30;

/**
 * Фразы — на «вы»/«шумо», без «агент» и «лутфан», числа словами (озвучка). Таджикский по образцу
 * tajik-phrasebook («… ба зудӣ ба шумо занг мезанад»), носителем целиком не проверен.
 */
export const REDIAL_PRESS_RU = "Клиент на линии. Чтобы соединиться, нажмите один.";
export const REDIAL_PRESS_TG = "Мизоҷ дар хат аст. Барои пайваст шудан, якро пахш кунед.";
export const REDIAL_MISSED_RU = "Специалист сейчас не смог ответить. Он перезвонит вам сам в ближайшее время. До свидания!";
export const REDIAL_MISSED_TG = "Мутахассиси мо ҳозир ҷавоб дода натавонист. Ӯ ба зудӣ худаш ба шумо занг мезанад.";

export type RedialConnectStatus = "present" | "missing" | "unknown" | "no_station";

/**
 * Установлен ли путь на станции: ВСЕ секции в extensions_custom.conf. «Станция не ответила» — не «да»:
 * путь не проверен, и клиент не должен попасть в непроверенный диалплан. Звуки проверяет отдельно
 * stationPrompts.ts (redialPromptsReady): секции без звука — тоже «сначала агент».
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
  return REDIAL_STATION_CONTEXTS.every(has) ? "present" : "missing";
}

/** Дополнительные переменные канала для этого пути (к общим RH_ROUTE_* перевода). */
export function redialConnectVariables(input: {
  clientPhone: string;
  agentExtension: string;
  prompts: { press: string; missedTg: string; missedRu: string };
}): [string, string][] {
  return [
    [REDIAL_CLIENT_VAR, input.clientPhone.replace(/\D/g, "")],
    [REDIAL_EXT_VAR, input.agentExtension],
    [REDIAL_PRESS_VAR, input.prompts.press],
    [REDIAL_MISSED_TG_VAR, input.prompts.missedTg],
    [REDIAL_MISSED_RU_VAR, input.prompts.missedRu],
  ];
}

/**
 * «НАЖМИТЕ ОДИН» В АВТОДОЗВОНЕ «СНАЧАЛА АГЕНТ» (24.12.2026, redialPressOne.ts). Отдельная секция станции
 * royalhome-redial-agent, НЕ из REDIAL_STATION_CONTEXTS: её установка не включает путь «сначала клиент» (тому нужны
 * все пять своих секций). Канал агента после его ответа уходит сюда (originate с whisper, как у подсказки исходящего),
 * слышит фразу «нажмите один» (две попытки по шесть секунд), и только после 1 станция набирает клиента тем же
 * Dial(Local/…@from-internal/n), что royalhome-agent-out. Не нажал — отбой, клиенту не звоним.
 */
export const REDIAL_AGENT_CONTEXT = "royalhome-redial-agent";
export const REDIAL_AGENT_EXTEN = "call";
/** Файл фразы «нажмите один» для агента (имя на станции, без расширения). */
export const PRESS_ONE_PROMPT_VAR = "RH_P1_PRESS";
/** Итог на канале агента: pressed — нажал 1, станция набирает клиента; none — не нажал, отбой. */
export const PRESS_ONE_RESULT_VAR = "RH_P1_RESULT";
/**
 * Фраза агенту: без «клиент на линии» (здесь это неправда — клиенту ещё не звонили), числа словами. Таджикский —
 * вторая половина готовой REDIAL_PRESS_TG дословно («чтобы соединиться, нажмите один»), новых слов не сочиняли.
 */
export const REDIAL_AGENT_PRESS_RU = "Автодозвон. Чтобы соединиться с клиентом, нажмите один.";
export const REDIAL_AGENT_PRESS_TG = "Барои пайваст шудан, якро пахш кунед.";

/**
 * Есть ли секция royalhome-redial-agent в файле диалплана станции. БЕЗ КЭША (как stationRedialConnectStatus):
 * откат — удалить секцию, и CRM должна вернуться к прежнему пути со следующего тика, а не через полчаса.
 */
export async function stationRedialAgentStatus(): Promise<RedialConnectStatus> {
  const ami = await loadAmiCredentials();
  if (!ami) return "no_station";
  const result = await amiActionRetrying(ami, "GetConfig", { Filename: ROUTE_DIALPLAN_FILE }, { timeoutMs: 3_000 });
  if (!result.ok) return "unknown";
  return result.packets.some((packet) => packetHasCategory(packet, REDIAL_AGENT_CONTEXT)) ? "present" : "missing";
}
