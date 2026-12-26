/**
 * Авто-соединение «клиент просит звонок» с дежурным оператором.
 *
 * Владелец 16.08.2026: «у нас будет свой оператор (сейчас Нурмухаммад, потом другой
 * человек). Бот получил номер — в рабочее время сразу соединять, вне рабочего —
 * позвонить в рабочее время».
 *
 * КАК СОЕДИНЯЕМ. Тем же Originate, что и кнопка «Позвонить» в карточке клиента:
 * сначала звонит трубка оператора (на экране — имя клиента и тема), он снимает —
 * станция набирает клиента. Дальше звонок идёт обычным конвейером звонков CRM:
 * запись, расшифровка, окно итога, след в хронологии, — то есть оператор получает
 * ровно ту же карточку и разбор, что и на входящих. Никакого второго пути звонка
 * мы не строим — и это принципиально: два пути расходятся молча.
 *
 * ПОЧЕМУ ТРУБКА ОПЕРАТОРА ПЕРВАЯ, А НЕ КЛИЕНТА. Наоборот нельзя: клиент снял бы
 * трубку и слушал гудки, пока станция ищет оператора, — это хуже, чем не звонить.
 * Оператор занят или не снял — клиент вообще ничего не заметил, запрос остался в
 * очереди, и его видно в баннере.
 *
 * ГРАНИЦЫ МОДУЛЯ. Здесь только соединение одного запроса. Когда пробовать (сразу /
 * утром по крону) решают вызывающие: recordCallbackRequest и тик callback-connect.
 *
 * ТОЛЬКО В HTTP-ПРОЦЕССЕ (02.10.2026, аудит фона №1). hasLiveCall и trackCall —
 * память процесса, куда приходят события АТС (api). Тик живёт в
 * lib/telephony/callMemoryTicks.ts и запускается из index.ts; из worker (cron.ts)
 * его звать нельзя — запись легла бы в пустую карту worker и висела бы там
 * «operator_busy» до выката, а исход звонка не дописал бы никто.
 */

import { isForeignPhone, REDIAL_MAX_DIALS } from "@royal-home/shared";
import { prisma } from "../../db.js";
import { closeOrphanCallbackRequests } from "../callbackRequestsCancel.js";
import { logSystemError } from "../systemError.js";
import { logTimeline } from "../timeline.js";
import { describeError } from "../describeError.js";
import { hasSearchableTail, phoneTail } from "../clientPhones.js";
import { sendPushToAgent } from "../../push.js";
import { isWithinWorkingHours } from "../workingHours.js";
import {
  loadAgentDialMode,
  loadAriCredentials,
  originateCall,
  resolveAgentDialTarget,
} from "./ariClient.js";
import { beginOrigination, CALLBACK_CALL_NOTE_PREFIX, endOrigination, hasLiveCall, trackCall } from "./callTracker.js";
import { pressOneWhisper, type PressOneDial } from "./redialPressOne.js";
import { REDIAL_OPERATOR_NO_PICKUP_RETRY_MS } from "./redialSchedule.js";
import { leaveAgentTask } from "./outboundRedialQueue.js";

export { CALLBACK_CALL_NOTE_PREFIX };

/** Итог попытки — коротким кодом: по нему решают, оставлять ли запрос в очереди. */
export type CallbackConnectOutcome =
  | "connected"
  | "no_operator"
  | "operator_busy"
  | "no_phone"
  | "not_dialable"
  | "off_hours"
  | "closed"
  | "too_soon"
  | "failed";

/**
 * Каналы, чьи просьбы вправе попасть к дежурному оператору (владелец 22.09.2026):
 * только звонки через АТС. Просьбы из соцсетей/мессенджеров (WHATSAPP, INSTAGRAM,
 * FACEBOOK, TELEGRAM, …) — агентам; их оператор не набирает ни сразу, ни кроном.
 */
const OPERATOR_CALLBACK_CHANNELS: readonly string[] = ["LIVE_VOICE"];

export function isOperatorCallbackChannel(channel: string | null | undefined): boolean {
  return !!channel && OPERATOR_CALLBACK_CHANNELS.includes(channel);
}

import { loadDutyOperator } from "./dutyOperator.js";
export { loadDutyOperator, type DutyOperator } from "./dutyOperator.js";

/**
 * ОБЩЕЕ ЯДРО «СНАЧАЛА ТРУБКА СОТРУДНИКА, ПОТОМ КЛИЕНТ». Им пользуются просьба клиента
 * «перезвоните» (connectCallbackToOperator) и автоперезвон пропущенным
 * (missedCallRedial.ts): один путь звонка, один конвейер записи и итога. Вызывающий
 * сам держит бронь оператора (beginOrigination) и проверяет рабочее время.
 */
export async function dialOperatorThenClient(input: {
  operator: { id: string; sipExtension: string; phone: string | null };
  phone: string;
  client: { id: string; shortId: number; fullName: string } | null;
  topic: string;
  /** Что видит сотрудник на трубке: имя клиента или пометка вроде «Пропущенный: …». */
  callerName: string;
  /** Подпись в хронологии клиента вместо стандартной. */
  notePrefix?: string;
  /** Звонок автоперезвона: недозвон не запускает цепочку «перезвонить» и не зовёт руководителя. */
  redial?: boolean;
  /** Звонок автодозвона агента (outboundRedial.ts): итог звонка допишет строку этой очереди. */
  outboundRedialId?: string;
  /**
   * Автодозвон агента с подтверждением (24.12.2026, redialPressOne.ts): агент снял — слышит «нажмите один», клиента
   * станция набирает только после 1. Задаёт только outboundRedial.ts, когда станция и фраза готовы.
   */
  pressOne?: PressOneDial;
}): Promise<{ outcome: "connected" | "failed" | "not_dialable"; interactionId: string | null }> {
  const { operator, phone, client, topic, callerName } = input;
  // Иностранный номер станция не наберёт: не звоним дежурному ради гудков в никуда (17.11.2026).
  if (isForeignPhone(phone)) return { outcome: "not_dialable", interactionId: null };

  const creds = await loadAriCredentials();
  if (!creds) return { outcome: "failed", interactionId: null };

  const mode = await loadAgentDialMode();
  const { agentMobile } = await resolveAgentDialTarget(creds, operator.sipExtension, operator.phone, mode);

  const result = await originateCall(creds, operator.sipExtension, phone, {
    callerName,
    agentMobile,
    ...(input.pressOne ? { whisper: pressOneWhisper(input.pressOne) } : {}),
  });
  if (!result.ok) {
    void logSystemError("telephony", `Обратный звонок не соединился: ${result.error ?? "originate failed"}`);
    return { outcome: "failed", interactionId: null };
  }

  let interactionId: string | null = null;
  // След в хронологии — ЕДИНСТВЕННАЯ запись на разговор: исход и запись допишет
  // обработчик событий АТС (callTracker), ровно как у звонка из карточки.
  // НАБОР УЖЕ СОСТОЯЛСЯ: сбой записи в базу не должен выглядеть как «не набрали», иначе вызывающий
  // (автоперезвон) повторит набор каждую минуту. Сбой уходит в журнал ошибок, результат остаётся «соединяю».
  if (client) {
    try {
      const interaction = await logTimeline({
        clientId: client.id,
        actor: { kind: "agent", agentId: operator.id },
        type: "CALL",
        notes: `${input.notePrefix ?? CALLBACK_CALL_NOTE_PREFIX}: ${topic}`,
        // Факт станции для «кто ответил: робот агента или клиента» (lib/telephony/robotAnsweredSettle.ts).
        agentLeg: agentMobile ? "mobile" : "extension",
      });
      interactionId = interaction.id;
      if (result.channelId) {
        trackCall({
          channelId: result.channelId,
          agentId: operator.id,
          clientId: client.id,
          clientShortId: client.shortId,
          clientName: client.fullName,
          dialingTo: agentMobile ?? operator.sipExtension,
          interactionId: interaction.id,
          agentExtension: operator.sipExtension,
          clientPhone: phone,
          ...(input.redial ? { redial: true } : {}),
          ...(input.outboundRedialId ? { outboundRedialId: input.outboundRedialId } : {}),
          ...(input.pressOne ? { pressOne: "waiting" as const } : {}),
        });
      }
    } catch (err) {
      void logSystemError("telephony", `Обратный звонок набран, но запись о нём не сохранена: ${describeError(err)}`, {
        dedupKey: "callback-dial-bookkeeping",
      });
    }
  }

  void sendPushToAgent(operator.id, {
    title: "📞 Соединяю с клиентом",
    body: `${callerName}: ${topic}`,
    url: client ? `/clients/${client.id}` : "/messages",
  });
  return { outcome: "connected", interactionId };
}

/** Запас на разницу часов приложения и базы: между двумя наборами одной просьбы не меньше десяти минут. */
const DIAL_CLOCK_SLACK_MS = 60_000;

/** Сколько ждём итог набора просьбы, прежде чем признать его невидимым (как у обеих очередей автоперезвона). */
export const CALLBACK_OUTCOME_WAIT_MS = 15 * 60_000;

type CallbackDialFacts = { clientId: string | null; lastDialAt: Date | null; lastInteractionId: string | null; dialAttempts: number };

/**
 * ЧТО СТАНЦИЯ ЕЩЁ СДЕЛАЕТ С ПРОСЬБОЙ (25.12.2026, аудит часть 5, №8 и ревью). Одна дверь для трёх вопросов: набирать ли
 * снова, занят ли клиент этой просьбой для автоперезвона пропущенным и пора ли отдать просьбу человеку.
 *
 * «Соединяю» значит только «станция приняла команду»: дежурный трубку ещё не снял (по замеру 17–18.12 он не снимал её
 * в 11 наборах из 13). Просьбу закрывает итог разговора (closeSettledCallbackRequests), а не набор.
 *  - `active`: ещё не набирали или до клиента точно не дошло (дежурный не снял, отбой), наборы остались;
 *  - `pending`: набрали, итога пока нет;
 *  - `talked`: клиенту дозванивались, просьбу закроет closeSettledCallbackRequests;
 *  - `over`: больше не звоним. Наборы кончились (REDIAL_MAX_DIALS) или итог так и не пришёл (нет карточки, процесс
 *    перезапустился при выкладке): вслепую второй раз не набираем, возможно, с клиентом уже поговорили.
 */
export type CallbackDialState = "active" | "pending" | "talked" | "over";

export async function callbackDialState(request: CallbackDialFacts, now: Date = new Date()): Promise<CallbackDialState> {
  // Станция не приняла ни одной команды: дозвона не было, повтор безопасен.
  if (!request.lastDialAt || request.dialAttempts === 0) return "active";
  const last = request.lastInteractionId && request.clientId
    ? await prisma.interaction.findFirst({
        where: { id: request.lastInteractionId, clientId: request.clientId, type: "CALL" },
        select: { callAttempt: true },
      })
    : null;
  if (last?.callAttempt === "AGENT_NO_PICKUP" || last?.callAttempt === "CANCELLED") return request.dialAttempts >= REDIAL_MAX_DIALS ? "over" : "active";
  if (last?.callAttempt) return "talked";
  if (now.getTime() - request.lastDialAt.getTime() < CALLBACK_OUTCOME_WAIT_MS) return "pending";
  // Длинный разговор: итог придёт с его концом.
  const operator = await loadDutyOperator();
  return operator && hasLiveCall(operator.id) ? "pending" : "over";
}

/**
 * Можно ли набрать просьбу сейчас. Пауза REDIAL_OPERATOR_NO_PICKUP_RETRY_MS сверяется с запасом в минуту: проход идёт
 * ровно раз в десять минут, и без запаса «прошло 9 минут 59 секунд» превращало паузу в двадцать.
 */
export async function callbackDialAllowed(request: CallbackDialFacts, now: Date = new Date()): Promise<boolean> {
  if (request.lastDialAt && now.getTime() - request.lastDialAt.getTime() < REDIAL_OPERATOR_NO_PICKUP_RETRY_MS - DIAL_CLOCK_SLACK_MS) return false;
  return (await callbackDialState(request, now)) === "active";
}

/**
 * Мешает ли открытая просьба автоперезвону пропущенным. `busy`: ею занимается станция или человек; `wait`: итог набора
 * вот-вот будет, решать рано; `free`: просьб нет или станция по ним больше не звонит. Раньше исчерпанная просьба
 * висела открытой и глушила автоперезвон клиенту, который звонил снова (25.12.2026, ревью).
 */
export async function callbackHoldFor(clientId: string | null, tail: string, now: Date = new Date()): Promise<"busy" | "wait" | "free"> {
  const open = await prisma.callbackRequest.findMany({
    where: { doneAt: null, OR: [{ phone: { endsWith: tail } }, ...(clientId ? [{ clientId }] : [])] },
    select: { clientId: true, lastDialAt: true, lastInteractionId: true, dialAttempts: true, channel: true, byClientRequest: true, autoEndedAt: true },
    take: 20,
  });
  let hold: "wait" | "free" = "free";
  for (const request of open) {
    if (request.autoEndedAt) continue;
    // Просьбы из переписки и выведенные ботом разбирают агенты: станция их не набирает.
    const state = isOperatorCallbackChannel(request.channel) && request.byClientRequest ? await callbackDialState(request, now) : "active";
    if (state === "active") return "busy";
    if (state === "pending") hold = "wait";
  }
  return hold;
}

/**
 * СТАНЦИЯ СВОЁ СДЕЛАЛА, ДАЛЬШЕ ЧЕЛОВЕК. Один раз на просьбу: задача «свяжитесь с клиентом сами» той же дверью, что у
 * автодозвона агента (leaveAgentTask). Сама просьба остаётся в баннере. Без карточки задачу ставить некому: клиента
 * ищем по номеру, не нашли — остаётся баннер. Идёт автодозвон агента этому клиенту: свою задачу он оставит сам.
 */
export async function handOverExhaustedCallbacks(now: Date = new Date()): Promise<number> {
  const rows = await prisma.callbackRequest.findMany({
    where: { doneAt: null, autoEndedAt: null, lastDialAt: { not: null }, byClientRequest: true, channel: { in: [...OPERATOR_CALLBACK_CHANNELS] } },
    orderBy: { requestedAt: "asc" },
    take: 50,
    select: { id: true, clientId: true, phone: true, lastDialAt: true, lastInteractionId: true, dialAttempts: true },
  });
  let handed = 0;
  for (const row of rows) {
    if ((await callbackDialState(row, now)) !== "over") continue;
    const claimed = await prisma.callbackRequest.updateMany({ where: { id: row.id, doneAt: null, autoEndedAt: null }, data: { autoEndedAt: now } });
    if (claimed.count === 0) continue;
    handed++;
    const byPhone = row.phone && hasSearchableTail(row.phone) ? { phone: { endsWith: phoneTail(row.phone) } } : null;
    const who = row.clientId ? { id: row.clientId } : byPhone;
    const client = who ? await prisma.client.findFirst({ where: { deletedAt: null, ...who }, orderBy: { createdAt: "desc" }, select: { id: true } }) : null;
    if (!client) continue;
    if ((await prisma.outboundRedial.count({ where: { clientId: client.id, status: "pending" } })) > 0) continue;
    await leaveAgentTask(
      client.id,
      row.dialAttempts >= REDIAL_MAX_DIALS
        ? "Клиент просил перезвонить, дежурный не снял трубку, станция больше не набирает: свяжитесь с клиентом сами"
        : "Клиент просил перезвонить, итог набора не виден: проверьте историю и свяжитесь с клиентом сами",
      now
    );
  }
  return handed;
}

/**
 * Пытается соединить один запрос с дежурным оператором.
 *
 * Ничего не бросает: любой сбой — это код исхода и строка в журнале, а запрос
 * остаётся открытым и виден в баннере. Автоматика, роняющая ход диалога бота,
 * недопустима — клиенту уже ушёл ответ.
 */
export async function connectCallbackToOperator(requestId: string): Promise<CallbackConnectOutcome> {
  try {
    const request = await prisma.callbackRequest.findUnique({ where: { id: requestId } });
    if (!request || request.doneAt) return "closed";
    // Просьба из переписки — не оператору (22.09.2026), она ждёт агента в очереди.
    if (!isOperatorCallbackChannel(request.channel)) return "no_operator";
    // Отдана человеку: станция к ней не возвращается, даже если итог набора всё-таки пришёл позже.
    if (request.autoEndedAt || !(await callbackDialAllowed(request))) return "too_soon";

    // Вне рабочего времени не звоним никому: клиенту обещано «в рабочее время»,
    // и ночной звонок оператору разбудил бы его ради гудков.
    if (!(await isWithinWorkingHours())) return "off_hours";

    const operator = await loadDutyOperator();
    if (!operator) return "no_operator";
    // Оператор уже разговаривает — не выстраиваем ему вторую трубку. Запрос
    // остаётся в очереди, крон попробует следующим тиком.
    if (hasLiveCall(operator.id)) return "operator_busy";
    // Синхронная бронь (см. beginOrigination в callTracker.ts) — та же гонка,
    // что и у «Позвонить» из карточки: crontick и параллельная попытка соединить
    // того же оператора не должны обе проскочить hasLiveCall до первого trackCall.
    if (!beginOrigination(operator.id)) return "operator_busy";

    try {
      // Номер: из запроса, иначе из карточки клиента (она могла появиться позже
      // запроса — клиент продиктовал номер следующим сообщением).
      /**
       * УДАЛЁННАЯ КАРТОЧКА — НЕ ИСТОЧНИК НОМЕРА (27.08.2026).
       *
       * Между тем, как клиент попросил перезвонить, и тем, как крон дошёл до
       * его запроса, карточку могли отправить в Корзину. findFirst с
       * deletedAt: null, а не findUnique: набирать удалённого клиента и писать
       * звонок в его хронологию — то же самое, чего избегает markClientWroteHimself
       * (lib/clientMessageAlert.ts).
       */
      const client = request.clientId
        ? await prisma.client.findFirst({
            where: { id: request.clientId, deletedAt: null },
            select: { id: true, shortId: true, fullName: true, phone: true },
          })
        : null;
      // Запрос был привязан к карточке, но её больше нет — закрываем просьбу как
      // неактуальную вместо того, чтобы звонить по номеру из мёртвой записи. Не закрылась — её
      // только что перенесли на основную карточку: останется в очереди, наберёт следующий проход.
      if (request.clientId && !client) {
        return (await closeOrphanCallbackRequests([request])).length > 0 ? "closed" : "too_soon";
      }
      const phone = request.phone?.trim() || client?.phone?.trim();
      if (!phone) return "no_phone";
      // Иностранный номер станция не наберёт: не звоним дежурному ради гудков в
      // никуда и не пишем клиенту ложное «не ответил» (17.11.2026). Просьба остаётся
      // открытой в баннере — человек свяжется с клиентом перепиской.
      if (isForeignPhone(phone)) return "not_dialable";

      // Время набора пишем ДО команды станции и условно: второй параллельный вызов по той же просьбе увидит чужую
      // отметку и не наберёт, а сбой базы после набора не приведёт к повтору каждые 10 минут.
    const dialAt = new Date();
      const claimed = await prisma.callbackRequest.updateMany({
        where: { id: request.id, doneAt: null, lastDialAt: request.lastDialAt },
      data: { lastDialAt: dialAt, lastInteractionId: null, dialAttempts: { increment: 1 } },
      });
      if (claimed.count === 0) return "too_soon";

      const dialed = await dialOperatorThenClient({
        operator,
        phone,
        client,
        topic: request.topic,
        callerName: client?.fullName ?? "Клиент из переписки",
      });
      if (dialed.outcome !== "connected") {
        // Станция не набрала: предел наборов это не тратит, пауза остаётся.
      await prisma.callbackRequest.updateMany({
        where: { id: request.id, lastDialAt: dialAt },
        data: { dialAttempts: { decrement: 1 }, lastInteractionId: request.lastInteractionId },
      });
        return dialed.outcome;
      }
      // Просьба остаётся открытой: закроет её итог разговора (closeSettledCallbackRequests), а не гудок в трубке.
    if (dialed.interactionId) {
      await prisma.callbackRequest.updateMany({
        where: { id: request.id, lastDialAt: dialAt },
        data: { lastInteractionId: dialed.interactionId },
      });
    }
      return "connected";
    } finally {
      endOrigination(operator.id);
    }
  } catch (err) {
    void logSystemError("telephony", `Обратный звонок: сбой соединения: ${describeError(err)}`);
    return "failed";
  }
}

/** Возраст, после которого запрос не прозваниваем автоматически: через двое суток
 *  «сейчас позвоним» превращается в неожиданный звонок, который только раздражает.
 *
 *  Экспортируется, потому что этот же срок решает судьбу запроса в баннере
 *  (lib/callbackRequests.ts, closeSettledCallbackRequests): то, что уже никогда не
 *  прозвонится, не должно и висеть перед глазами. Два независимых числа разошлись бы
 *  молча — и в очереди появились бы запросы, которых никто не набирает. */
export const AUTO_CONNECT_MAX_AGE_MS = 48 * 60 * 60 * 1000;

/**
 * Один тик крона: соединить САМЫЙ СТАРЫЙ подходящий запрос. Ровно один за тик —
 * оператор один, и пачка одновременных originate дала бы ему очередь из гудков.
 * Утром, когда наступает рабочее время, эта же задача сама разбирает ночную очередь.
 */
export async function autoConnectDueCallback(): Promise<CallbackConnectOutcome | "idle"> {
  const candidates = await prisma.callbackRequest.findMany({
    // Два условия, оба от владельца 22.09.2026, и они про разное:
    // byClientRequest — набираем только по прямой просьбе клиента (см.
    // recordCallbackRequest), заявки, выведенные ботом по итогу разговора, остаются
    // в очереди агентов; канал — просьбы из соцсетей и мессенджеров дежурному не
    // звонят вообще, даже если клиент попросил (см. OPERATOR_CALLBACK_CHANNELS).
    where: {
      doneAt: null,
      autoEndedAt: null,
      dialAttempts: { lt: REDIAL_MAX_DIALS },
      byClientRequest: true,
      requestedAt: { gte: new Date(Date.now() - AUTO_CONNECT_MAX_AGE_MS) },
      channel: { in: [...OPERATOR_CALLBACK_CHANNELS] },
    },
    orderBy: { requestedAt: "asc" },
    select: { id: true, clientId: true, phone: true, lastDialAt: true, lastInteractionId: true, dialAttempts: true },
    // Небольшой запас: карточка могла уехать в Корзину, пока просьба ждала
    // очереди (27.08.2026) — без этого крон дозванивался бы до удалённых людей.
    // CallbackRequest.clientId — обычная строка без relation (см. schema.prisma),
    // отфильтровать удалённых одним запросом нельзя, поэтому берём с запасом и
    // проверяем карточки ниже.
    take: 20,
  });
  if (candidates.length === 0) return "idle";

  const clientIds = candidates.map((c) => c.clientId).filter((id): id is string => !!id);
  const livePhones = clientIds.length
    ? new Map(
        (
          await prisma.client.findMany({ where: { id: { in: clientIds }, deletedAt: null }, select: { id: true, phone: true } })
        ).map((c) => [c.id, c.phone] as const)
      )
    : new Map<string, string>();

  /**
   * Иностранный номер дежурный не наберёт (17.11.2026, connectCallbackToOperator
   * ниже отказывает «not_dialable»). Такой запрос остаётся в баннере людям, но
   * автодозвон его пропускает: иначе он, самый старый, занимал бы каждый тик
   * двое суток и очередь за ним не двигалась бы вовсе.
   */
  for (const c of candidates) {
    if (c.clientId && !livePhones.has(c.clientId)) continue;
    const phone = c.phone?.trim() || (c.clientId ? livePhones.get(c.clientId) : undefined);
    if (isForeignPhone(phone)) continue;
    // Набранная недавно или исчерпавшая попытки просьба ждёт человека и очередь за собой не держит.
    if (!(await callbackDialAllowed(c))) continue;
    return connectCallbackToOperator(c.id);
  }
  return "idle";
}
