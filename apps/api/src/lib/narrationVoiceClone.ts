/**
 * КЛОН ГОЛОСА СОТРУДНИКА В ШАБНАМ (28.11.2026, ElevenLabs Instant Voice Cloning).
 *
 * Сценарий: сотрудник присылает Шабнам 30–60 секунд своего голоса (голосовое, аудио или видео), подтверждает «это мой
 * голос» (требование ElevenLabs: клонировать можно только свой голос или с разрешения владельца), Шабнам создаёт голос
 * и озвучивает им — только его озвучки, другим он не показывается. Всё за рубильником `voiceCloneEnabled` (ВЫКЛ).
 *
 * Здесь только внешние вызовы и база; разговор с человеком — telegram/voiceCloneBot.ts. Звук для клона готовим ffmpeg
 * (моно, ровная громкость, тишина по краям убрана), сам файл живёт во временной папке до решения и стирается после.
 * Все вызовы ElevenLabs с таймаутом; отказы — кодом, без ключа и голоса человека в тексте ошибки.
 */
import { randomUUID } from "node:crypto";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { VOICE_CLONE_IDLE_DAYS, VOICE_CLONE_MAX_SEC, VOICE_CLONE_MIN_SEC } from "@royal-home/shared";
import { prisma } from "../db.js";
import { runFfmpeg, probeDurationSec } from "./ffmpeg.js";
import { logSystemError } from "./systemError.js";

const base = () => (process.env.ELEVENLABS_API_BASE?.trim() || "https://api.elevenlabs.io").replace(/\/+$/, "");
const CALL_TIMEOUT_MS = 120_000;
const SMALL_TIMEOUT_MS = 20_000;

export type CloneFailure = "SLOTS_FULL" | "PROVIDER_REJECTED" | "PROVIDER_DOWN" | "NO_KEY";

/** Сколько мест под свои голоса в тарифе и сколько занято (GET /v1/user/subscription, кредиты не тратит). */
export async function voiceSlots(key: string, fetcher: typeof fetch = fetch): Promise<{ limit: number | null; used: number | null }> {
  try {
    const res = await fetcher(`${base()}/v1/user/subscription`, { headers: { "xi-api-key": key }, signal: AbortSignal.timeout(SMALL_TIMEOUT_MS), redirect: "error" });
    if (!res.ok) return { limit: null, used: null };
    const data = await res.json() as Record<string, unknown>;
    const num = (v: unknown) => (typeof v === "number" && Number.isFinite(v) ? v : null);
    return { limit: num(data.voice_limit), used: num(data.voice_slots_used) };
  } catch { return { limit: null, used: null }; }
}

/** Свободное место есть? Не знаем (запрос не прошёл) — считаем, что есть: решит сам ElevenLabs ответом на создание. */
export function slotsFree(slots: { limit: number | null; used: number | null }): boolean {
  return slots.limit === null || slots.used === null || slots.used < slots.limit;
}

/**
 * Подготовить звук для клона: моно 44,1 кГц, тишина по краям убрана, громкость ровная, не длиннее 3 минут.
 * Возвращает путь к mp3 и длительность; null — файл не читается или звука нет. Исходник не меняется.
 */
export async function prepareCloneAudio(inputPath: string): Promise<{ path: string; seconds: number } | null> {
  const out = path.join(os.tmpdir(), `vclone-${randomUUID()}.mp3`);
  try {
    await runFfmpeg({
      label: "звук для клона голоса", timeoutMs: 120_000, lowPriority: true,
      args: ["-y", "-i", inputPath, "-vn", "-ac", "1", "-ar", "44100",
        "-af", "silenceremove=start_periods=1:start_threshold=-45dB:stop_periods=1:stop_threshold=-45dB:stop_duration=1.5,loudnorm=I=-18:TP=-2:LRA=11",
        "-t", String(VOICE_CLONE_MAX_SEC), "-b:a", "128k", out],
    });
    const seconds = await probeDurationSec(out);
    if (!seconds) { await removeFile(out); return null; }
    return { path: out, seconds };
  } catch (err) {
    await removeFile(out);
    void logSystemError("telegram", `Клон голоса: звук не подготовлен: ${err instanceof Error ? err.message.slice(0, 300) : String(err)}`, { dedupKey: "voice-clone-prepare" });
    return null;
  }
}

export async function removeFile(filePath: string | null | undefined): Promise<void> {
  if (filePath) await fs.rm(filePath, { force: true }).catch(() => undefined);
}

/** Хватает ли записи: короче минимума ElevenLabs слышит мало, голос выйдет плохим. */
export const cloneSampleLengthOk = (seconds: number): boolean => seconds >= VOICE_CLONE_MIN_SEC;

/** POST /v1/voices/add. Один вызов, без повтора: таймаут мог уже создать голос — «лишний» подберёт сверка со списком. */
export async function createElevenLabsVoice(input: { key: string; name: string; audioPath: string; fetcher?: typeof fetch }): Promise<{ ok: true; voiceId: string } | { ok: false; failure: CloneFailure; code: string }> {
  try {
    const form = new FormData();
    form.set("name", input.name);
    form.set("remove_background_noise", "true");
    form.set("description", "Royal Home: голос сотрудника для озвучки (создан с согласия владельца голоса)");
    form.append("files", new Blob([new Uint8Array(await fs.readFile(input.audioPath))], { type: "audio/mpeg" }), "voice.mp3");
    const res = await (input.fetcher ?? fetch)(`${base()}/v1/voices/add`, { method: "POST", headers: { "xi-api-key": input.key }, body: form, signal: AbortSignal.timeout(CALL_TIMEOUT_MS), redirect: "error" });
    if (!res.ok) {
      const body = (await res.text().catch(() => "")).slice(0, 2000);
      if (/voice_limit_reached|maximum.*voice|voice.*limit/iu.test(body)) return { ok: false, failure: "SLOTS_FULL", code: `HTTP_${res.status}` };
      return { ok: false, failure: res.status >= 500 ? "PROVIDER_DOWN" : "PROVIDER_REJECTED", code: `HTTP_${res.status}` };
    }
    const data = await res.json().catch(() => null) as { voice_id?: unknown } | null;
    if (typeof data?.voice_id !== "string" || !/^[A-Za-z0-9_-]{1,100}$/u.test(data.voice_id)) return { ok: false, failure: "PROVIDER_DOWN", code: "NO_VOICE_ID" };
    return { ok: true, voiceId: data.voice_id };
  } catch { return { ok: false, failure: "PROVIDER_DOWN", code: "OUTCOME_UNKNOWN" }; }
}

/**
 * Сверка после таймаута создания (30.11.2026): запрос мог дойти, голос создался, а ответ не вернулся. Ищем свой клон по
 * имени `RH <8 знаков id сотрудника>` в GET /v1/voices (кредиты не тратит) и берём самый свежий из «cloned», созданный не раньше
 * notBeforeUnix (06.12.2026): старый голос с тем же именем — прежняя запись, а не эта.
 * Не нашли или список недоступен: null, обычный отказ «не вышло».
 */
export async function findClonedVoiceByName(key: string, name: string, fetcher: typeof fetch = fetch, notBeforeUnix = 0): Promise<string | null> {
  try {
    const res = await fetcher(`${base()}/v1/voices`, { headers: { "xi-api-key": key }, signal: AbortSignal.timeout(SMALL_TIMEOUT_MS), redirect: "error" });
    if (!res.ok) return null;
    const data = await res.json().catch(() => null) as { voices?: unknown } | null;
    if (!Array.isArray(data?.voices)) return null;
    const found = (data.voices as Array<{ voice_id?: unknown; name?: unknown; category?: unknown; created_at_unix?: unknown }>)
      .filter((v) => v.name === name && v.category === "cloned" && Number(v.created_at_unix ?? 0) >= notBeforeUnix && typeof v.voice_id === "string" && /^[A-Za-z0-9_-]{1,100}$/u.test(v.voice_id))
      .sort((a, b) => Number(b.created_at_unix ?? 0) - Number(a.created_at_unix ?? 0));
    return found.length ? (found[0].voice_id as string) : null;
  } catch { return null; }
}

/** DELETE /v1/voices/:id. 404 — голоса уже нет, это тоже «удалён». */
export async function deleteElevenLabsVoice(key: string, voiceId: string, fetcher: typeof fetch = fetch): Promise<boolean> {
  try {
    const res = await fetcher(`${base()}/v1/voices/${encodeURIComponent(voiceId)}`, { method: "DELETE", headers: { "xi-api-key": key }, signal: AbortSignal.timeout(SMALL_TIMEOUT_MS), redirect: "error" });
    return res.ok || res.status === 404;
  } catch { return false; }
}

export const getAgentClone = (agentId: string) => prisma.agentVoiceClone.findUnique({ where: { agentId } });

/** Создать клон: звук уже подготовлен и согласие получено. Пишет итог в строку клона. */
export async function finishClone(input: { agentId: string; key: string; audioPath: string; fetcher?: typeof fetch; now?: Date }): Promise<{ ok: true; voiceId: string } | { ok: false; failure: CloneFailure }> {
  const now = input.now ?? new Date();
  const slots = await voiceSlots(input.key, input.fetcher);
  if (!slotsFree(slots)) {
    // Сначала освобождаем то, что никто 30 дней не слушал, потом спрашиваем снова.
    await purgeIdleClones(input.key, now, input.fetcher);
    if (!slotsFree(await voiceSlots(input.key, input.fetcher))) return { ok: false, failure: "SLOTS_FULL" };
  }
  const cloneName = `RH ${input.agentId.slice(0, 8)}`;
  // Минута запаса на расхождение часов с ElevenLabs.
  const notBeforeUnix = Math.floor(Date.now() / 1000) - 60;
  let created = await createElevenLabsVoice({ key: input.key, name: cloneName, audioPath: input.audioPath, fetcher: input.fetcher });
  if (!created.ok && created.code === "OUTCOME_UNKNOWN") {
    const adopted = await findClonedVoiceByName(input.key, cloneName, input.fetcher, notBeforeUnix);
    if (adopted) created = { ok: true, voiceId: adopted };
  }
  if (!created.ok) {
    await prisma.agentVoiceClone.updateMany({ where: { agentId: input.agentId }, data: { errorCode: created.code } });
    return { ok: false, failure: created.failure };
  }
  // Только из CREATING: если человек за эти минуты сказал «удали мой голос» (строка DELETED), «готово» его не воскрешает —
  // созданный голос тут же стираем у ElevenLabs (ревью 29.11.2026).
  const marked = await prisma.agentVoiceClone.updateMany({ where: { agentId: input.agentId, status: "CREATING" }, data: { status: "READY", voiceId: created.voiceId, lastUsedAt: now, errorCode: null, samplePath: null, sampleSec: null } });
  if (marked.count === 0) {
    const gone = await deleteElevenLabsVoice(input.key, created.voiceId, input.fetcher);
    if (!gone) void logSystemError("telegram", "Клон голоса создан, но строка уже удалена и голос не стёрт у ElevenLabs: удалить вручную", { dedupKey: "voice-clone-orphan" });
    return { ok: false, failure: "PROVIDER_REJECTED" };
  }
  return { ok: true, voiceId: created.voiceId };
}

/** «Удали мой голос»: сначала у ElevenLabs, потом у нас. Не удалился у них — строка остаётся, человеку честное «не вышло». */
export async function removeAgentClone(agentId: string, key: string | null, fetcher?: typeof fetch): Promise<"DELETED" | "NONE" | "FAILED"> {
  const row = await getAgentClone(agentId);
  if (!row || row.status === "DELETED") return "NONE";
  if (row.voiceId) {
    if (!key || !await deleteElevenLabsVoice(key, row.voiceId, fetcher)) return "FAILED";
  }
  await removeFile(row.samplePath);
  await prisma.agentVoiceClone.update({ where: { agentId }, data: { status: "DELETED", voiceId: null, lastUsedAt: null, samplePath: null, sampleSec: null } });
  return "DELETED";
}

/**
 * Сотрудника отключили (29.11.2026): голос — личные данные, стираем сразу, и это не зависит от рубильника. Ключ берём сами;
 * не вышло у ElevenLabs — строка остаётся, а ночная очистка (purgeIdleClones) повторяет.
 */
export async function removeCloneOfDeactivatedAgent(agentId: string): Promise<void> {
  try {
    const row = await getAgentClone(agentId);
    if (!row || row.status === "DELETED") return;
    const { loadNarrationConfiguration } = await import("./narrationGeneration.js");
    const { key } = await loadNarrationConfiguration();
    if (await removeAgentClone(agentId, key) === "FAILED") {
      void logSystemError("telegram", "Клон голоса отключённого сотрудника не удалён у ElevenLabs: ночная очистка повторит", { dedupKey: "voice-clone-offboard-failed" });
    }
  } catch (err) {
    void logSystemError("telegram", `Клон голоса отключённого сотрудника: ${err instanceof Error ? err.message : String(err)}`, { dedupKey: "voice-clone-offboard" });
  }
}

/** Автоочистка: клоны, которыми не озвучивали VOICE_CLONE_IDLE_DAYS дней, и брошенные заготовки. Возвращает число удалённых клонов. */
export async function purgeIdleClones(key: string | null, now: Date = new Date(), fetcher?: typeof fetch): Promise<number> {
  const idleBefore = new Date(now.getTime() - VOICE_CLONE_IDLE_DAYS * 86_400_000);
  const stale = await prisma.agentVoiceClone.findMany({
    where: { status: "READY", OR: [{ lastUsedAt: { lt: idleBefore } }, { lastUsedAt: null, updatedAt: { lt: idleBefore } }] }, select: { agentId: true }, take: 50,
  });
  let removed = 0;
  let failed = 0;
  // Клоны отключённых сотрудников (сразу при отключении не вышло или сотрудника отключили до этой функции).
  const former = await prisma.agentVoiceClone.findMany({ where: { status: { not: "DELETED" }, voiceId: { not: null } }, select: { agentId: true }, take: 200 });
  if (former.length) {
    const active = new Set((await prisma.agent.findMany({ where: { id: { in: former.map((r) => r.agentId) }, isActive: true }, select: { id: true } })).map((a) => a.id));
    // Не активен или учётки уже нет вовсе (сотрудника удалили целиком) — голос уходит.
    for (const r of former) {
      if (active.has(r.agentId)) continue;
      const res = await removeAgentClone(r.agentId, key, fetcher);
      if (res === "DELETED") removed++; else if (res === "FAILED") failed++;
    }
  }
  for (const row of stale) {
    const res = await removeAgentClone(row.agentId, key, fetcher);
    if (res === "DELETED") removed++; else if (res === "FAILED") failed++;
  }
  // Ночная очистка не смогла стереть голоса у ElevenLabs (30.11.2026): они занимают платные слоты и остаются личными данными.
  if (failed > 0) void logSystemError("telegram", `Клоны голосов: не удалось стереть у ElevenLabs ${failed} шт. (ключ, сеть или сбой сервиса); повтор следующей ночью`, { dedupKey: "voice-clone-purge-failed" });
  // Заготовки без решения (ждали голос или «это мой голос» больше суток): у ElevenLabs их нет, стираем временный звук и строку.
  const abandoned = await prisma.agentVoiceClone.findMany({ where: { status: { in: ["AWAITING_SAMPLE", "PENDING_CONSENT", "CREATING"] }, updatedAt: { lt: new Date(now.getTime() - 86_400_000) } }, select: { id: true, samplePath: true }, take: 100 });
  for (const row of abandoned) { await removeFile(row.samplePath); await prisma.agentVoiceClone.deleteMany({ where: { id: row.id } }); }
  return removed;
}
