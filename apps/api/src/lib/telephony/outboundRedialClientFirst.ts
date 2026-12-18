import type { LiveVoiceFunctionDeclaration } from "../../ai/liveVoiceClient.js";
import { prisma } from "../../db.js";
import { describeError } from "../describeError.js";
import { logSystemError } from "../systemError.js";
import { logTimeline } from "../timeline.js";
import { loadAriCredentials } from "./ariClient.js";
import { ROBOT_CONNECT_NOTE_PREFIX, trackCall } from "./callTracker.js";
import { resolveDialTarget } from "./inboundRouting.js";
import { transferLiveCallToAgent, type TransferAgent } from "./liveCallTransfer.js";
import {
  cancelScenarioReturn,
  END_CALL_TOOL,
  expectScenarioReturn,
  liveVoiceAudioPathDown,
  liveVoiceLineBusy,
  liveVoiceSelectedProviderPaused,
  originateLiveVoiceScenarioCall,
  type LiveVoiceScenarioResult,
  type LiveVoiceToolContext,
} from "./liveVoiceBridge.js";
import { clientFirstSkipLogLine, OUTBOUND_REDIAL_NOTE_PREFIX } from "./outboundRedialPlan.js";
import { recordOutboundRedialOutcome } from "./outboundRedialResult.js";
import {
  buildRedialMissedPrompt,
  REDIAL_CONNECT_CONTEXT,
  REDIAL_CONNECT_EXTEN,
  REDIAL_CONNECT_RING_SECONDS,
  REDIAL_MISSED_TRIGGER,
  REDIAL_RETURN_WAIT_MS,
  redialConnectVariables,
  stationRedialConnectStatus,
} from "./redialConnect.js";

/**
 * АВТОДОЗВОН «СНАЧАЛА КЛИЕНТ» (17.12.2026, идея владельца; доделан 19.12.2026 под агентов на мобильных).
 * НЕ ПРОВЕРЕН ЖИВЫМ ЗВОНКОМ. Работает, только когда на станции установлен путь royalhome-redial-connect
 * (redialConnect.ts): без него тик сам идёт «сначала агент», как раньше, даже при включённом рубильнике.
 *
 * Как идёт звонок. Робот живого голоса набирает клиента (тот же путь, что у опроса после показа и приглашения
 * кандидата: originateLiveVoiceScenarioCall, со всеми его запретами «не беспокойте», часами, суточными пределами).
 * Клиент снял трубку, робот говорит одну фразу «соединяю со специалистом» (на «вы»/«шумо») и вызывает connect_specialist.
 * CRM уводит канал клиента в royalhome-redial-connect: станция 30 с звонит агенту на мобильный, клиент слышит музыку.
 * Агент снял — слышит подсказку о клиенте и «нажмите 1». Нажал: соединены, разговор пишется в файл с номером
 * клиента, в карточке звонок (CALL) с длительностью и записью тем же конвейером, что у звонка из карточки
 * (callTracker, robotConnect). Не взял или не нажал: канал возвращается к роботу (expectScenarioReturn),
 * робот говорит «специалист перезвонит вам сам», серия закрывается задачей агенту «клиент ждёт вашего звонка».
 * Перевести не вышло вовсе (агент занят, путь пропал): робот говорит то же, агенту та же задача.
 *
 * Зачем порядок «сначала клиент». Когда клиент не отвечает, агенту не звонят вообще: мобильный агента не звонит
 * впустую на каждую попытку. Цена: каждый снявший клиент слушает робота (платные минуты голоса).
 *
 * Любой отказ робота ДО набора (линия занята, запрет, выключен голос): очередь идёт запасным путём «сначала агент».
 */

/** Сколько звонит мобильный агента при переводе (через транк, решение 19.12.2026). */
export const CONNECT_RING_SECONDS = REDIAL_CONNECT_RING_SECONDS;
/** Название функции перевода у робота этого сценария. */
export const CONNECT_TOOL_NAME = "connect_specialist";

export const CONNECT_TOOL: LiveVoiceFunctionDeclaration = {
  name: CONNECT_TOOL_NAME,
  description:
    "Соединить собеседника со специалистом прямо сейчас. Вызови ОДИН раз, сразу после того как произнесёшь фразу про соединение. " +
    "Ответила ошибкой: коротко скажи, что специалист наберёт сам, и попрощайся.",
  parameters: { type: "OBJECT", properties: {} },
};

/** Фраза для клиента: на «вы» и «шумо», без «лутфан» и «агент» (решение 10.12: «мутахассис»/«специалист»). Таджикский не проверен носителем. */
export const CLIENT_FIRST_GREETING_RU = "Здравствуйте! Это Royal Home. Сейчас соединяю вас со специалистом, одну секунду.";
export const CLIENT_FIRST_GREETING_TG = "Ассалому алайкум! Ин Royal Home. Ҳозир шуморо бо мутахассис пайваст мекунам, як дақиқа.";

export function buildClientFirstPrompt(input: { clientName: string }): string {
  return [
    "Ты робот-соединитель агентства недвижимости Royal Home в Душанбе. Ты звонишь клиенту, которому сотрудник не смог дозвониться, и только соединяешь его со специалистом.",
    "Обращайся строго на «вы» (по-таджикски «шумо»), никогда на «ты». Язык ответа: тот, на котором заговорил собеседник; если он молчит или сказал только «алло», сначала по-таджикски, потом по-русски.",
    "Что говорить: ровно одну короткую фразу. По-русски: «" + CLIENT_FIRST_GREETING_RU + "». По-таджикски: «" + CLIENT_FIRST_GREETING_TG + "».",
    `Клиента зовут ${input.clientName.trim() || "неизвестно"}. Имя не называй, если он сам не представился.`,
    `Сразу после фразы вызови функцию ${CONNECT_TOOL_NAME} ОДИН раз и замолчи. Ничего не обсуждай, не продавай, не отвечай на вопросы про недвижимость, цены и объекты: на любой вопрос отвечай «специалист ответит вам сам, соединяю».`,
    "Если собеседник сказал, что это не тот человек, ошибся номером или просит не звонить: извинись одной фразой, попрощайся и вызови end_call.",
    `Если ${CONNECT_TOOL_NAME} ответила ошибкой: скажи, что специалист перезвонит сам, попрощайся и вызови end_call.`,
  ].join("\n");
}

/** Робот может сейчас набрать клиента: голос включён, линия свободна, звук со станции идёт, поставщик не на паузе. */
export async function clientFirstRobotReady(): Promise<boolean> {
  const s = await prisma.settings.findUnique({ where: { id: "singleton" }, select: { liveVoiceEnabled: true } });
  if (!s?.liveVoiceEnabled) return false;
  return !liveVoiceLineBusy() && !liveVoiceAudioPathDown() && !liveVoiceSelectedProviderPaused();
}

/**
 * Готовность «сначала клиент» для этого агента (вход chooseRedialOrder). Агент достижим — перевод есть куда
 * вести (resolveDialTarget: мобильный в режиме «мобильный», аппарат в сети в режиме «аппарат»), а не «SIP в
 * сети»: агенты работают с обычных мобильных. Проверки дешёвые первыми; станция не ответила — «не готово».
 */
export async function clientFirstReadiness(agent: { sipExtension: string; phone: string | null }): Promise<{
  robotReady: boolean;
  connectRoute: "present" | "missing" | "unknown";
  agentReachable: boolean;
}> {
  const robotReady = await clientFirstRobotReady();
  if (!robotReady) return { robotReady, connectRoute: "unknown", agentReachable: false };
  const status = await stationRedialConnectStatus();
  const connectRoute = status === "present" ? "present" : status === "missing" ? "missing" : "unknown";
  if (connectRoute !== "present") return { robotReady, connectRoute, agentReachable: false };
  const ari = await loadAriCredentials();
  const target = ari ? await resolveDialTarget(ari, agent.sipExtension, agent.phone) : null;
  return { robotReady, connectRoute, agentReachable: !!target };
}

export type ClientFirstStart = { outcome: "started"; interactionId: string | null } | { outcome: "refused"; reason: string };

/**
 * Что записать в очередь по итогу разговора робота. Достучались только при состоявшемся переводе. Клиент ответил,
 * а перевести не вышло (агент занят, не в сети): робот обещал «специалист наберёт сам», это задача агенту, а не
 * «дозвонились» (находка 2, 17.12.2026).
 */
export function outcomeFromRobotResult(result: Pick<LiveVoiceScenarioResult, "clientSpoke" | "transferred">): "transferred" | "client_waiting" | "no_answer" {
  if (result.transferred === true) return "transferred";
  return result.clientSpoke ? "client_waiting" : "no_answer";
}

export async function startClientFirstCall(input: {
  redialId: string;
  client: { id: string; shortId: number; fullName: string; phone: string };
  agent: { id: string; fullName: string; sipExtension: string; phone: string | null };
}): Promise<ClientFirstStart> {
  const { redialId, client, agent } = input;
  const target: TransferAgent = { id: agent.id, fullName: agent.fullName, sipExtension: agent.sipExtension, phone: agent.phone, whisperLanguage: null };
  const full = await prisma.agent.findUnique({ where: { id: agent.id }, select: { whisperLanguage: true } });
  target.whisperLanguage = full?.whisperLanguage ?? null;

  const onToolCall = async (call: { name: string }, ctx: LiveVoiceToolContext) => {
    if (call.name !== CONNECT_TOOL_NAME) return null;
    // Агент не подтвердит — канал вернётся к роботу: задание «скажи, что перезвонят» кладём ДО перевода, линия
    // робота с этой секунды занята под этого клиента.
    expectScenarioReturn(
      ctx.channelId,
      { clientId: client.id, systemInstruction: buildRedialMissedPrompt(), greetingTrigger: REDIAL_MISSED_TRIGGER, tools: [END_CALL_TOOL] },
      REDIAL_RETURN_WAIT_MS
    );
    const outcome = await transferLiveCallToAgent({
      channel: { kind: "consultant", channelId: ctx.channelId },
      agent: target,
      clientId: client.id,
      ringSeconds: CONNECT_RING_SECONDS,
      // Свой путь станции решает сам, что делать без ответа (робот, не автоответчик): переменная не читается.
      fallback: "hangup",
      requireWorkingHours: false,
      isCancelled: ctx.isCancelled,
      route: {
        context: REDIAL_CONNECT_CONTEXT,
        extension: REDIAL_CONNECT_EXTEN,
        extraVariables: redialConnectVariables({ clientPhone: client.phone, agentExtension: agent.sipExtension }),
        installed: async () => (await stationRedialConnectStatus()) === "present",
      },
      // Канал ушёл к агенту: дальше звонок ведёт общий учёт звонков (callTracker), итог серии — от него.
      onMoved: () => trackRobotConnect(ctx.channelId),
    });
    if (!outcome.ok) {
      cancelScenarioReturn(ctx.channelId);
      console.log(clientFirstSkipLogLine(`соединить не вышло (${outcome.reason}), клиент ждёт звонка агента`, client.shortId));
      return { response: { ok: false, error: "соединить не получилось; скажи, что специалист наберёт сам, и попрощайся" }, scheduling: "INTERRUPT" as const };
    }
    return { response: { ok: true }, scheduling: "SILENT" as const };
  };

  /** Звонок робот → агент в общем учёте: занятость агента, CALL в карточке, запись, итог серии (robotConnect). */
  const trackRobotConnect = (channelId: string): void => {
    const entry = trackCall({
      channelId,
      agentId: agent.id,
      clientId: client.id,
      clientShortId: client.shortId,
      clientName: client.fullName,
      dialingTo: agent.phone ?? agent.sipExtension,
      agentExtension: agent.sipExtension,
      clientPhone: client.phone,
      redial: true,
      outboundRedialId: redialId,
      robotConnect: true,
      // Агент нажал 1 или звонок кончился: канал к роботу уже не вернётся, линию робота освобождаем.
      onAck: () => cancelScenarioReturn(channelId),
      onEnd: () => cancelScenarioReturn(channelId),
    });
    void logTimeline({
      clientId: client.id,
      actor: { kind: "agent", agentId: agent.id },
      type: "CALL",
      notes: `${ROBOT_CONNECT_NOTE_PREFIX}: звоним ${agent.fullName.split(/\s+/)[0]}`,
    })
      .then((row) => {
        entry.interactionId = row.id;
      })
      .catch((err) =>
        void logSystemError("telephony", `Автодозвон «сначала клиент»: звонок агенту не записан в карточку: ${describeError(err)}`, {
          dedupKey: "outbound-redial-client-first-call-row",
        })
      );
  };

  let started;
  try {
    started = await originateLiveVoiceScenarioCall(client.phone, {
      systemInstruction: buildClientFirstPrompt({ clientName: client.fullName }),
      greetingTrigger: "(Клиент снял трубку. Скажи одну фразу про соединение со специалистом и вызови функцию соединения.)",
      tools: [CONNECT_TOOL, END_CALL_TOOL],
      clientId: client.id,
      onToolCall,
      onFinished: async (result) => {
        // Перевели агенту: итог серии запишет звонок робот → агент (callTracker, robotConnect), когда кончится.
        if (result.transferred === true) return;
        try {
          await recordOutboundRedialOutcome({ redialId, outcome: outcomeFromRobotResult(result), dialStatus: "NOANSWER" });
        } catch (err) {
          void logSystemError("telephony", `Автодозвон «сначала клиент»: итог не записан: ${describeError(err)}`, { dedupKey: "outbound-redial-client-first-outcome" });
        }
      },
    });
  } catch (err) {
    return { outcome: "refused", reason: describeError(err) };
  }
  if (!started.ok) return { outcome: "refused", reason: started.error ?? "robot refused" };

  let interactionId: string | null = null;
  try {
    const row = await logTimeline({
      clientId: client.id,
      actor: { kind: "system", source: "outbound-redial" },
      type: "SYSTEM",
      notes: `${OUTBOUND_REDIAL_NOTE_PREFIX}: набираем клиента, потом соединим с ${agent.fullName.split(/\s+/)[0]}`,
    });
    interactionId = row.id;
  } catch (err) {
    void logSystemError("telephony", `Автодозвон «сначала клиент»: запись в хронологию не легла: ${describeError(err)}`, { dedupKey: "outbound-redial-client-first-timeline" });
  }
  return { outcome: "started", interactionId };
}
