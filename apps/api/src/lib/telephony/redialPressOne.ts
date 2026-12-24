import { redialPressOneApplies, type RedialPressOneMode } from "@royal-home/shared";
import { prisma } from "../../db.js";
import { describeError } from "../describeError.js";
import { PRESS_ONE_PROMPT_VAR, REDIAL_AGENT_CONTEXT, REDIAL_AGENT_EXTEN, stationRedialAgentStatus } from "./redialConnect.js";
import { redialAgentPressFile } from "./stationPrompts.js";
import { whisperFileForCall } from "./whisperSync.js";

/**
 * «НАЖМИТЕ ОДИН» АГЕНТУ В АВТОДОЗВОНЕ «СНАЧАЛА АГЕНТ» (владелец 24.12.2026). Одна дверь решения «звонить ли с
 * подтверждением»: её зовёт только автодозвон агента (outboundRedial.ts → dialOperatorThenClient). Кнопка «Позвонить»,
 * перезвон пропущенным и обратные звонки дежурного сюда не ходят и не меняются.
 *
 * Повод: станция набрала агента, трубку снял автоответчик его мобильного, станция набрала клиента, и клиент говорил с
 * роботом, а CRM записала разговор (за 60 дней четыре таких). Теперь агент снимает, слышит фразу и нажимает 1, и
 * только тогда станция звонит клиенту. Не нажал — клиенту не звоним (итог в callTracker: «агент не подтвердил»).
 *
 * С подтверждением — только когда ВСЁ готово: рубильник касается агента (off | pilot | all), секция
 * royalhome-redial-agent есть в файле станции (без кэша) и станция уже скачала фразу на языке агента. Иначе прежний
 * путь без подтверждения: автоматический звонок важнее подсказки, а звонок в несуществующий контекст не состоится вовсе.
 */

export interface PressOneSettings {
  pressOne: RedialPressOneMode;
  pressOneAgentIds: readonly string[];
}

export type PressOneDial = { promptFile: string; clientHint: string | null };

/** Что передать в originateCall как whisper: свой контекст, подсказка о клиенте (может быть пустой) и файл фразы. */
export function pressOneWhisper(dial: PressOneDial): { fileName: string; context: string; exten: string; variables: Record<string, string> } {
  return {
    context: REDIAL_AGENT_CONTEXT,
    exten: REDIAL_AGENT_EXTEN,
    fileName: dial.clientHint ?? "",
    variables: { [PRESS_ONE_PROMPT_VAR]: dial.promptFile },
  };
}

/**
 * Звонить ли этому агенту с подтверждением. `skip` — почему нет, одной строкой для журнала процесса (null — рубильник
 * агента не касается, писать нечего). Любой сбой — прежний путь.
 */
export async function pressOneForRedial(input: {
  settings: PressOneSettings;
  agentId: string;
  clientId: string;
}): Promise<{ dial: PressOneDial | null; skip: string | null }> {
  if (!redialPressOneApplies(input.settings.pressOne, input.settings.pressOneAgentIds, input.agentId)) return { dial: null, skip: null };
  try {
    const station = await stationRedialAgentStatus();
    if (station !== "present") {
      const why = station === "missing" ? "на станции нет секции royalhome-redial-agent" : station === "no_station" ? "управление станцией не настроено" : "станция не ответила, есть ли секция";
      return { dial: null, skip: why };
    }
    const agent = await prisma.agent.findUnique({ where: { id: input.agentId }, select: { whisperLanguage: true } });
    const promptFile = await redialAgentPressFile(agent?.whisperLanguage ?? null);
    if (!promptFile) return { dial: null, skip: "станция ещё не скачала фразу «нажмите один»" };
    // Подсказка о клиенте необязательна: нет — агент слышит только фразу.
    const clientHint = await whisperFileForCall({ clientId: input.clientId, agentWhisperLanguage: agent?.whisperLanguage ?? null, direction: "out" }).catch(() => null);
    return { dial: { promptFile, clientHint }, skip: null };
  } catch (err) {
    return { dial: null, skip: `проверка не прошла: ${describeError(err)}` };
  }
}

/** Строка журнала процесса, почему автодозвон пошёл без подтверждения (номер клиента не пишем). */
export function pressOneSkipLogLine(reason: string, clientShortId: number): string {
  return `[автодозвон] «нажмите один» не включён для ПК-${String(clientShortId).padStart(6, "0")}: ${reason}; звоним как раньше`;
}

/**
 * Готова ли станция к звонкам с подтверждением — для строки рядом с рубильником в Настройках (ревью 24.12.2026):
 * включить «нажмите один», когда секции или фраз нет, значит включить впустую (звонки молча идут по-старому).
 * Проверка та же, что перед каждым набором: секция в файле станции (GetConfig без кэша) и обе фразы скачаны станцией.
 * Загруженный в память диалплан CRM прочитать не может (ShowDialPlan ей запрещён), поэтому после установки нужен
 * `dialplan reload` (ops/asterisk/README.md).
 */
export interface PressOneStationReadiness {
  ready: boolean;
  section: "present" | "missing" | "unknown" | "no_station";
  promptRu: boolean;
  promptTg: boolean;
}

export async function pressOneStationReadiness(): Promise<PressOneStationReadiness> {
  const [section, ru, tg] = await Promise.all([
    stationRedialAgentStatus().catch(() => "unknown" as const),
    redialAgentPressFile("ru"),
    redialAgentPressFile("tg"),
  ]);
  return { ready: section === "present" && !!ru && !!tg, section, promptRu: !!ru, promptTg: !!tg };
}
