import { createHash } from "node:crypto";
import { prisma } from "../../db.js";
import { describeError } from "../describeError.js";
import { CALL_WHISPER_LANGUAGE, CALL_WHISPER_VOICE } from "../settingsConstants.js";
import { logSystemError } from "../systemError.js";
import { whisperFilesExist, WhisperQuotaPausedError } from "./whisperAudio.js";
import { assembleWhisper } from "./whisperClips.js";
import { resolveWhisperLanguage, type WhisperLanguage } from "./whisperText.js";
import { REDIAL_AGENT_PRESS_RU, REDIAL_AGENT_PRESS_TG, REDIAL_MISSED_RU, REDIAL_MISSED_TG, REDIAL_PRESS_RU, REDIAL_PRESS_TG } from "./redialConnect.js";

/**
 * ПОСТОЯННЫЕ ФРАЗЫ СТАНЦИИ (19.12.2026, автодозвон «сначала клиент», ревью PR #626).
 *
 * Агенту — «нажмите один» на его языке (встроенный press-1 станции английский, а других языков на ней нет),
 * клиенту — «специалист перезвонит» (таджикский, потом русский). Озвучка тем же синтезом и сборкой, что у
 * подсказок (assembleWhisper), доставка тем же путём: станция сама забирает файлы по манифесту
 * (routes/telephonyWhisper.ts) в sounds/royalhome/whisper. CRM на диск станции не пишет.
 *
 * Готово к звонку — только когда станция СКАЧАЛА текущую версию файла (stationDigest = digest). Не скачала —
 * автодозвон идёт «сначала агент»: клиент не должен услышать тишину вместо фразы, агент — английский.
 */

export type StationPromptKey =
  | "redial-press:ru"
  | "redial-press:tg"
  | "redial-missed:tg"
  | "redial-missed:ru"
  // «Нажмите один» в автодозвоне «сначала агент» (24.12.2026, redialPressOne.ts): клиенту ещё не звонили.
  | "redial-agent-press:ru"
  | "redial-agent-press:tg";

const PROMPTS: Record<StationPromptKey, { language: WhisperLanguage; text: string }> = {
  "redial-press:ru": { language: "ru", text: REDIAL_PRESS_RU },
  "redial-press:tg": { language: "tg", text: REDIAL_PRESS_TG },
  "redial-missed:tg": { language: "tg", text: REDIAL_MISSED_TG },
  "redial-missed:ru": { language: "ru", text: REDIAL_MISSED_RU },
  "redial-agent-press:ru": { language: "ru", text: REDIAL_AGENT_PRESS_RU },
  "redial-agent-press:tg": { language: "tg", text: REDIAL_AGENT_PRESS_TG },
};
export const STATION_PROMPT_KEYS = Object.keys(PROMPTS) as StationPromptKey[];

/** Имя файла: постоянное и в формате подсказок (rh + 16 hex), чтобы скрипт станции брал его как любую подсказку. */
export function stationPromptFileName(key: StationPromptKey): string {
  return `rh${createHash("sha256").update(`station-prompt:${key}`).digest("hex").slice(0, 16)}`;
}

export function stationPromptDigest(key: StationPromptKey): string {
  const p = PROMPTS[key];
  return createHash("sha256").update(`${p.language}|${CALL_WHISPER_VOICE}|${p.text}`).digest("hex").slice(0, 24);
}

/** Озвучить недостающее и изменившееся. Дёшево: синтез только при новом тексте или пропавшем файле. */
export async function syncStationPrompts(): Promise<{ rendered: number; failed: number }> {
  const result = { rendered: 0, failed: 0 };
  const rows = await prisma.stationPrompt.findMany();
  const byKey = new Map(rows.map((row) => [row.key, row]));
  for (const key of STATION_PROMPT_KEYS) {
    const digest = stationPromptDigest(key);
    const fileName = stationPromptFileName(key);
    const row = byKey.get(key);
    if (row?.digest === digest && (await whisperFilesExist(fileName))) continue;
    const { language, text } = PROMPTS[key];
    try {
      const { durationMs, skipped } = await assembleWhisper([text], { language, voice: CALL_WHISPER_VOICE, fileName });
      if (skipped > 0) throw new Error("синтез не прочитал фразу");
      // Тот же отпечаток (файл пропал у нас, на станции он прежний) — отметку станции не трогаем.
      await prisma.stationPrompt.upsert({
        where: { key },
        create: { key, fileName, digest, text, durationMs },
        update: { fileName, digest, text, durationMs },
      });
      result.rendered++;
    } catch (err) {
      if (err instanceof WhisperQuotaPausedError) break;
      result.failed++;
      await logSystemError("telephony", `Фраза станции «${key}» не озвучилась: ${describeError(err)}`, {
        dedupKey: `station-prompt-failed:${key}`,
      });
    }
  }
  return result;
}

/** Строки для манифеста станции. */
export async function stationPromptManifest(): Promise<{ fileName: string; digest: string }[]> {
  return prisma.stationPrompt.findMany({ select: { fileName: true, digest: true }, orderBy: { key: "asc" } });
}

/** Файл фразы по имени из запроса станции (имя сверяется с базой, а не с диском). */
export async function findStationPrompt(fileName: string): Promise<{ fileName: string; digest: string } | null> {
  return prisma.stationPrompt.findUnique({ where: { fileName }, select: { fileName: true, digest: true } });
}

/** Станция скачала файл: с этой версией фраза у неё есть. */
export async function markStationPromptFetched(fileName: string, digest: string, now = new Date()): Promise<void> {
  await prisma.stationPrompt.updateMany({ where: { fileName, digest }, data: { stationDigest: digest, stationFetchedAt: now } });
}

/** Язык фразы «нажмите один» для агента: его язык подсказок, «не играть мне» — всё равно язык агентства. */
export function agentPromptLanguage(agentWhisperLanguage: string | null | undefined): WhisperLanguage {
  return resolveWhisperLanguage(agentWhisperLanguage === "off" ? null : agentWhisperLanguage, CALL_WHISPER_LANGUAGE) ?? "ru";
}

export type RedialPromptFiles = { press: string; missedTg: string; missedRu: string };

/**
 * Файлы фраз для звонка этому агенту — только если ВСЕ три уже лежат на станции в текущей версии.
 * null — «сначала агент».
 */
export async function redialPromptFiles(agentWhisperLanguage: string | null | undefined): Promise<RedialPromptFiles | null> {
  const press: StationPromptKey = agentPromptLanguage(agentWhisperLanguage) === "tg" ? "redial-press:tg" : "redial-press:ru";
  const keys: StationPromptKey[] = [press, "redial-missed:tg", "redial-missed:ru"];
  const rows = await prisma.stationPrompt.findMany({ where: { key: { in: keys } } });
  const ready = new Map(
    rows
      .filter((row) => row.digest === stationPromptDigest(row.key as StationPromptKey) && row.stationDigest === row.digest)
      .map((row) => [row.key, row.fileName])
  );
  if (!keys.every((key) => ready.has(key))) return null;
  return { press: ready.get(press)!, missedTg: ready.get("redial-missed:tg")!, missedRu: ready.get("redial-missed:ru")! };
}

/**
 * Файл «нажмите один» для автодозвона «сначала агент» на языке агента — только если станция уже скачала его текущую
 * версию. null — фразы на станции нет, звонок идёт прежним путём (без подтверждения).
 */
export async function redialAgentPressFile(agentWhisperLanguage: string | null | undefined): Promise<string | null> {
  const key: StationPromptKey = agentPromptLanguage(agentWhisperLanguage) === "tg" ? "redial-agent-press:tg" : "redial-agent-press:ru";
  const row = await prisma.stationPrompt.findUnique({ where: { key } });
  if (!row || row.digest !== stationPromptDigest(key) || row.stationDigest !== row.digest) return null;
  return row.fileName;
}
