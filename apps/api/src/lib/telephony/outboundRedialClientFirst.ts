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
  END_CALL_TOOL,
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
  REDIAL_CONNECT_CONTEXT,
  REDIAL_CONNECT_EXTEN,
  REDIAL_CONNECT_RING_SECONDS,
  REDIAL_ROBOT_CONTEXT,
  REDIAL_ROBOT_EXTEN,
  redialConnectVariables,
  stationRedialConnectStatus,
} from "./redialConnect.js";
import { redialPromptFiles } from "./stationPrompts.js";

/**
 * АВТОДОЗВОН «СНАЧАЛА КЛИЕНТ» (17.12.2026, идея владельца; доделан 19.12.2026 под агентов на мобильных).
 * НЕ ПРОВЕРЕН ЖИВЫМ ЗВОНКОМ. Работает, только когда на станции установлен путь (redialConnect.ts: пять секций)
 * и станция скачала свои фразы (stationPrompts.ts): иначе тик сам идёт «сначала агент», как раньше.
 *
 * Как идёт звонок. Робот живого голоса набирает клиента (originateLiveVoiceScenarioCall, со всеми запретами
 * «не беспокойте», часами и пределами) через контекст royalhome-redial-robot. Клиент снял трубку, робот говорит
 * одну фразу «соединяю со специалистом» (на «вы»/«шумо») и вызывает connect_specialist. CRM уводит канал клиента
 * в royalhome-redial-connect: клиент слышит музыку, станция 30 с звонит агенту на мобильный; агент снял —
 * подсказка о клиенте и «нажмите один». Нажал — соединены, запись с номером клиента, в карточке CALL с
 * длительностью от соединения и записью тем же конвейером, что у звонка из карточки (callTracker, robotConnect).
 * Не соединили — станция сама говорит клиенту записанную фразу «специалист перезвонит» и кладёт трубку; серия
 * закрывается задачей агенту «клиент ждёт вашего звонка», роботом клиенту больше не звоним.
 * Перевести не вышло вовсе (агент занят, путь пропал): робот говорит то же сам, итог тот же.
 *
 * Цена порядка: каждый снявший клиент слушает робота (платные минуты голоса); зато мобильный агента не звонит
 * впустую, когда клиент не отвечает. Любой отказ робота ДО набора: очередь идёт запасным путём «сначала агент».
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

/** Фраза для клиента: на «вы» и «шумо», без «лутфан» и «агент» (решение 10.12: «мутахассис»/«специалист»). Таджикский — дословно от владельца (19.12.2026). */
export const CLIENT_FIRST_GREETING_RU = "Здравствуйте! Это Royal Home. Сейчас соединяю вас со специалистом, одну секунду.";
export const CLIENT_FIRST_GREETING_TG = "Ассалому алайкум! Аз ширкати Роял Хоум занг мезанем. Ҳозир шуморо бо мутахассис пайваст мекунам. Интизор шавед.";

export function buildClientFirstPrompt(input: { clientName: string }): string {
  return [
    "Ты робот-соединитель агентства недвижимости Royal Home в Душанбе. Ты звонишь клиенту, которому сотрудник не смог дозвониться, и только соединяешь его со специалистом.",
    "Обращайся строго на «вы» (по-таджикски «шумо»), никогда на «ты». Язык ответа: тот, на котором заговорил собеседник; если он молчит или сказал только «алло», сначала по-таджикски, потом по-русски.",
    "Что говорить: только это приветствие, дословно и целиком. По-русски: «" + CLIENT_FIRST_GREETING_RU + "». По-таджикски: «" + CLIENT_FIRST_GREETING_TG + "».",
    `Клиента зовут ${input.clientName.trim() || "неизвестно"}. Имя не называй, если он сам не представился.`,
    `Сразу после приветствия вызови функцию ${CONNECT_TOOL_NAME} ОДИН раз и замолчи. Ничего не обсуждай, не продавай, не отвечай на вопросы про недвижимость, цены и объекты: на любой вопрос отвечай «специалист ответит вам сам, соединяю».`,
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
export async function clientFirstReadiness(agent: { id: string; sipExtension: string; phone: string | null }): Promise<{
  robotReady: boolean;
  connectRoute: "present" | "missing" | "unknown";
  promptsReady: boolean;
  agentReachable: boolean;
}> {
  const robotReady = await clientFirstRobotReady();
  if (!robotReady) return { robotReady, connectRoute: "unknown", promptsReady: false, agentReachable: false };
  const status = await stationRedialConnectStatus();
  const connectRoute = status === "present" ? "present" : status === "missing" ? "missing" : "unknown";
  if (connectRoute !== "present") return { robotReady, connectRoute, promptsReady: false, agentReachable: false };
  const full = await prisma.agent.findUnique({ where: { id: agent.id }, select: { whisperLanguage: true } });
  const promptsReady = (await redialPromptFiles(full?.whisperLanguage ?? null)) !== null;
  if (!promptsReady) return { robotReady, connectRoute, promptsReady, agentReachable: false };
  const ari = await loadAriCredentials();
  const target = ari ? await resolveDialTarget(ari, agent.sipExtension, agent.phone) : null;
  return { robotReady, connectRoute, promptsReady, agentReachable: !!target };
}

export type ClientFirstStart = { outcome: "started"; interactionId: string | null } | { outcome: "refused"; reason: string };

/**
 * Что записать в очередь по итогу разговора робота. Достучались только при состоявшемся переводе. Робот уже
 * пытался соединить (значит клиент ответил и услышал «соединяю»), но перевести не вышло: обещано «специалист
 * перезвонит» — это задача агенту, даже если клиент сам не сказал ни слова (ревью 19.12, п.5). Иначе по речи.
 */
export function outcomeFromRobotResult(
  result: Pick<LiveVoiceScenarioResult, "clientSpoke" | "transferred">,
  connectRequested = false
): "transferred" | "client_waiting" | "no_answer" {
  if (result.transferred === true) return "transferred";
  return result.clientSpoke || connectRequested ? "client_waiting" : "no_answer";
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

  /** Робот вызвал соединение: клиент ответил и услышал «соединяю» — с этой секунды итог не «не ответил». */
  let connectRequested = false;
  const onToolCall = async (call: { name: string }, ctx: LiveVoiceToolContext) => {
    if (call.name !== CONNECT_TOOL_NAME) return null;
    connectRequested = true;
    const prompts = await redialPromptFiles(target.whisperLanguage);
    const outcome = prompts
      ? await transferLiveCallToAgent({
          channel: { kind: "consultant", channelId: ctx.channelId },
          agent: target,
          clientId: client.id,
          ringSeconds: CONNECT_RING_SECONDS,
          // Свой путь станции решает сам, что делать без ответа (записанная фраза, не автоответчик).
          fallback: "hangup",
          requireWorkingHours: false,
          isCancelled: ctx.isCancelled,
          route: {
            context: REDIAL_CONNECT_CONTEXT,
            extension: REDIAL_CONNECT_EXTEN,
            extraVariables: redialConnectVariables({ clientPhone: client.phone, agentExtension: agent.sipExtension, prompts }),
            installed: async () => (await stationRedialConnectStatus()) === "present",
          },
          // Канал ушёл к агенту: дальше звонок ведёт общий учёт звонков (callTracker), итог серии — от него.
          onMoved: viaMobile => trackRobotConnect(ctx.channelId, viaMobile),
        })
      : ({ ok: false, reason: "prompts_missing" } as const);
    if (!outcome.ok) {
      console.log(clientFirstSkipLogLine(`соединить не вышло (${outcome.reason}), клиент ждёт звонка агента`, client.shortId));
      return { response: { ok: false, error: "соединить не получилось; скажи, что специалист перезвонит сам, и попрощайся" }, scheduling: "INTERRUPT" as const };
    }
    return { response: { ok: true }, scheduling: "SILENT" as const };
  };

  /** Звонок робот → агент в общем учёте: занятость агента, CALL в карточке, запись, итог серии (robotConnect). */
  const trackRobotConnect = (channelId: string, viaMobile: boolean): void => {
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
    });
    void logTimeline({
      clientId: client.id,
      actor: { kind: "agent", agentId: agent.id },
      type: "CALL",
      agentLeg: viaMobile ? "mobile" : "extension",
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
          await recordOutboundRedialOutcome({ redialId, outcome: outcomeFromRobotResult(result, connectRequested), dialStatus: "NOANSWER" });
        } catch (err) {
          void logSystemError("telephony", `Автодозвон «сначала клиент»: итог не записан: ${describeError(err)}`, { dedupKey: "outbound-redial-client-first-outcome" });
        }
      },
    }, { dialplanEntry: { context: REDIAL_ROBOT_CONTEXT, extension: REDIAL_ROBOT_EXTEN } });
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
