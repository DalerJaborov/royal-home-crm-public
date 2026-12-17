import type { LiveVoiceFunctionDeclaration } from "../../ai/liveVoiceClient.js";
import { prisma } from "../../db.js";
import { describeError } from "../describeError.js";
import { logSystemError } from "../systemError.js";
import { logTimeline } from "../timeline.js";
import { noteConsultantReturned, noteConsultantTransfer } from "./incomingCalls.js";
import { transferLiveCallToAgent, type TransferAgent } from "./liveCallTransfer.js";
import { transferFallback } from "./liveVoiceTransfer.js";
import {
  liveVoiceAudioPathDown,
  liveVoiceLineBusy,
  liveVoiceSelectedProviderPaused,
  originateLiveVoiceScenarioCall,
  type LiveVoiceScenarioResult,
  type LiveVoiceToolContext,
} from "./liveVoiceBridge.js";
import { OUTBOUND_REDIAL_NOTE_PREFIX } from "./outboundRedialPlan.js";
import { recordOutboundRedialOutcome } from "./outboundRedialResult.js";

/**
 * АВТОДОЗВОН «СНАЧАЛА КЛИЕНТ» (17.12.2026, идея владельца). НЕ ПРОВЕРЕН ЖИВЫМ ЗВОНКОМ: рубильник
 * Settings.outboundRedialClientFirst выключен, включать только под присмотром, одним тестовым клиентом.
 *
 * Как идёт звонок. Робот живого голоса набирает клиента (тот же путь, что у опроса после показа и приглашения
 * кандидата: originateLiveVoiceScenarioCall, со всеми его запретами «не беспокойте», часами, суточными пределами).
 * Клиент снял трубку, робот говорит одну фразу «соединяю со специалистом» (на «вы»/«шумо») и вызывает connect_specialist.
 * CRM переводит звонок агенту (transferLiveCallToAgent, звонит агенту CONNECT_RING_SECONDS секунд). Агент не взял:
 * куда дальше, решает общая дверь transferFallback (решение 11.10.2026: клиент работающего агента уходит на
 * голосовую почту, робот его второй раз не берёт). Перевести не вышло вовсе: агенту задача «клиент ждёт звонка».
 *
 * Зачем порядок «сначала клиент». Когда клиент не отвечает, агенту не звонят вообще: трубка агента (а у многих это
 * платный мобильный) не звонит впустую на каждую попытку. Цена порядка: каждый снявший клиент слушает робота
 * (платные минуты голоса), а перевод опирается на возврат звонка станцией, который проверен только на входящих.
 *
 * Любой отказ робота ДО набора (линия занята, запрет, выключен голос): очередь идёт запасным путём «сначала агент».
 */

/** Сколько звонит трубка агента при переводе: короче, чем у входящих (30 с), по решению владельца ~15 с. */
export const CONNECT_RING_SECONDS = 15;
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
    "Если собеседник сказал, что это не тот человек, ошибся номером или просит не звонить: извинись одной фразой, попрощайся и заверши звонок.",
  ].join("\n");
}

/** Робот может сейчас набрать клиента: голос включён, линия свободна, звук со станции идёт, поставщик не на паузе. */
export async function clientFirstRobotReady(): Promise<boolean> {
  const s = await prisma.settings.findUnique({ where: { id: "singleton" }, select: { liveVoiceEnabled: true } });
  if (!s?.liveVoiceEnabled) return false;
  return !liveVoiceLineBusy() && !liveVoiceAudioPathDown() && !liveVoiceSelectedProviderPaused();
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
    noteConsultantTransfer(ctx.channelId, { id: agent.id, extension: agent.sipExtension });
    // Куда звонок, если агент не взял: одна дверь transferFallback (решение владельца 11.10.2026: клиента
    // работающего агента робот второй раз не берёт, голосовая почта). Жёсткий «ai» убран 17.12 (находка 3).
    const fallback = await transferFallback(client.id, "client");
    const outcome = await transferLiveCallToAgent({
      channel: { kind: "consultant", channelId: ctx.channelId },
      agent: target,
      clientId: client.id,
      ringSeconds: CONNECT_RING_SECONDS,
      fallback,
      requireWorkingHours: false,
      isCancelled: ctx.isCancelled,
    });
    if (!outcome.ok) {
      noteConsultantReturned(ctx.channelId);
      return { response: { ok: false, error: "соединить не получилось; скажи, что специалист наберёт сам" }, scheduling: "INTERRUPT" as const };
    }
    return { response: { ok: true }, scheduling: "SILENT" as const };
  };

  let started;
  try {
    started = await originateLiveVoiceScenarioCall(client.phone, {
      systemInstruction: buildClientFirstPrompt({ clientName: client.fullName }),
      greetingTrigger: "(Клиент снял трубку. Скажи одну фразу про соединение со специалистом и вызови функцию соединения.)",
      tools: [CONNECT_TOOL],
      clientId: client.id,
      onToolCall,
      onFinished: async (result) => {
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
