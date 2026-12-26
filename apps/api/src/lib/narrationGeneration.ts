import { dushanbeDayKey, NARRATION_LANGS, NARRATION_VOICE_SAMPLE_TEXT, narrationConfigSchema, narrationTtsOptions, narrationLimits, narrationModelSupportsTajik, narrationSpeechText, type NarrationConfig, type NarrationLang } from "@royal-home/shared";
import { prisma, type TxClient } from "../db.js";
import { resolveElevenLabsKey } from "../ai/liveVoiceProvider.js";
import { dushanbeStartOfToday } from "./dushanbeTime.js";
import { logSystemError } from "./systemError.js";
import { localVideoDelete, localVideoUpload } from "./localVideoStorage.js";
import { clipCountsAsPublished } from "./publishedClip.js";
import { normalizeNarrationVoice } from "./narrationLoudness.js";
import { generateNarrationAudio, narrationFactsCurrent, narrationHash, narrationVoicePriceBlock, NARRATION_QUOTA_EXCEEDED, type NarrationAudioResult } from "./propertyNarration.js";

/** Пауза после «кредиты кончились»: раз в час одна проверка, пока владелец не пополнит. */
export const NARRATION_QUOTA_PAUSE_MS = 60 * 60_000;
/**
 * Состояние ElevenLabs для Настроек и для паузы автоозвучки: последняя начатая генерация
 * упала на «кредиты кончились». Первая удачная генерация после пополнения снимает признак сама.
 */
export async function narrationQuotaExceededSince(db: Pick<Tx, "propertyNarrationVersion"> = prisma): Promise<Date | null> {
  const last = await db.propertyNarrationVersion.findFirst({ where: { generationStartedAt: { not: null } }, orderBy: { generationStartedAt: "desc" }, select: { errorCode: true, generationStartedAt: true } });
  return last?.errorCode === NARRATION_QUOTA_EXCEEDED ? last.generationStartedAt : null;
}

/**
 * ОДНА ДВЕРЬ ПЛАТНОЙ ОЗВУЧКИ (11.11.2026). И кнопка маркетинга
 * (`POST /properties/:id/narration/:versionId/generate`), и автоозвучка после
 * создания или правки объекта (lib/narrationAutoFlow.ts) идут только сюда:
 * захват версии под замком объекта → дневной потолок → один запрос в
 * ElevenLabs → сохранение. Двойной генерации нет: захват переводит DRAFT в
 * GENERATING одной записью, пока у объекта есть GENERATING/UNKNOWN — новый
 * платный запрос не начинается.
 */
type Tx = TxClient;

/** Дольше двух минут один запрос к сервису не идёт (предел ожидания — минута): такая озвучка уже зависла. */
export const NARRATION_RUNNING_MS = 120_000;
/** Озвучка, итог которой CRM сама уже не узнает: UNKNOWN или GENERATING дольше срока. Снимает её только сверка руководства. */
export function narrationGenerationStuck(v: { status: string; generationStartedAt: Date | null }, now: Date = new Date()): boolean {
  return v.status === "UNKNOWN" || (v.status === "GENERATING" && !!v.generationStartedAt && now.getTime() - v.generationStartedAt.getTime() > NARRATION_RUNNING_MS);
}
/** Что держит новую озвучку объекта: прежняя ещё готовится (сама закончится), зависла (нужен человек) или ничего. */
export async function unresolvedNarration(propertyId: string, now: Date = new Date(), db: Pick<Tx, "propertyNarrationVersion"> = prisma): Promise<"RUNNING" | "STUCK" | null> {
  const rows = await db.propertyNarrationVersion.findMany({ where: { propertyId, status: { in: ["GENERATING", "UNKNOWN"] } }, select: { status: true, generationStartedAt: true } });
  if (!rows.length) return null;
  return rows.some((v) => narrationGenerationStuck(v, now)) ? "STUCK" : "RUNNING";
}
/** Одна фраза про зависшую озвучку (26.12.2026): «попробуйте через минуту» для неё неправда, сама она не освободится. */
export const NARRATION_STUCK_TEXT = "Прошлая озвучка этого объекта зависла: сервис не ответил, готова ли она, и новую CRM не закажет, пока руководство не проверит прошлую. Попросите руководство: карточка объекта, «Озвучка», «Проверка неизвестного результата».";
export const NARRATION_BUSY_TEXT = "Предыдущая озвучка ещё готовится. Попробуйте через минуту.";

/**
 * `unreadable` (17.11.2026): сохранённые настройки есть, но схема их не читает (например, шаблонов больше предела).
 * Озвучка тогда выглядит ненастроенной — это попадает в журнал ошибок, а сохранение настроек с такой основой
 * отклоняется (иначе оно молча стёрло бы голоса и шаблоны).
 */
/** Клоны голосов сотрудников (28.11.2026): имя в списке и свой набор синтеза (тембр клон копирует сам, поэтому стиль не добавляем). */
export const CLONE_VOICE_NAME = "Ваш голос · Овози шумо";
const CLONE_VOICE_SETTINGS = { stability: 0.5, similarityBoost: 0.8, style: 0 } as const;

/**
 * Настройки озвучки. `clones`: "all" — к голосам добавлены все готовые клоны (только для проверок и синтеза: «такой голос
 * разрешён», его настройки; списки людям из такого набора НЕ строить), {agentId} — только клон этого человека, первым
 * (для его выбора голоса). Рубильник voiceCloneEnabled выключен — клонов нет нигде, прежние озвучки тихо падают на голос по умолчанию.
 */
export async function loadNarrationConfiguration(opts: { clones?: "all" | { agentId: string } } = {}): Promise<{ config: NarrationConfig; key: string | null; unreadable: boolean }> {
  const loaded = await loadNarrationConfigurationBase();
  if (!opts.clones || loaded.config.voiceCloneEnabled !== true) return loaded;
  const rows = await prisma.agentVoiceClone.findMany({
    where: { status: "READY", voiceId: { not: null }, ...(opts.clones === "all" ? {} : { agentId: opts.clones.agentId }) },
    select: { agentId: true, voiceId: true, name: true }, take: 500,
  });
  // Ошибка чтения НЕ глотается (06.12.2026): пустой список выглядел как «клонов нет», и вызывающий навсегда записывал
  // голос по умолчанию в черновик объекта и в «последний выбор» человека. Пусть шаг не выйдет и повторится.
  if (!rows.length) return loaded;
  const clones = rows.map((r) => ({ id: r.voiceId!, name: r.name || CLONE_VOICE_NAME, ownerAgentId: r.agentId, settings: { ...CLONE_VOICE_SETTINGS } }));
  const voices = opts.clones === "all" ? [...loaded.config.voices, ...clones] : [...clones, ...loaded.config.voices];
  return { ...loaded, config: { ...loaded.config, voices } };
}

async function loadNarrationConfigurationBase(): Promise<{ config: NarrationConfig; key: string | null; unreadable: boolean }> {
  const settings = await prisma.settings.findUnique({ where: { id: "singleton" }, select: { propertyNarrationConfig: true, elevenLabsApiKey: true } });
  const raw = settings?.propertyNarrationConfig ?? {};
  const parsed = narrationConfigSchema.safeParse(raw);
  const unreadable = !parsed.success;
  if (!parsed.success) {
    void logSystemError("api", `Настройки озвучки не читаются, озвучка считается ненастроенной: ${parsed.error.issues.slice(0, 2).map((i) => `${i.path.join(".")}: ${i.message}`).join("; ")}`, { dedupKey: "narration-config-unreadable" });
  }
  return { config: parsed.success ? parsed.data : { modelId: "", voices: [] }, key: resolveElevenLabsKey(settings?.elevenLabsApiKey), unreadable };
}

export function narrationProviderReady(config: NarrationConfig, key: string | null): boolean {
  return !!key && !!config.modelId && config.voices.length > 0;
}

/**
 * Расход за сутки по Душанбе: каждая начатая генерация, включая неудачные (деньги могли списаться).
 * Образцы голосов (11.11.2026) — в том же потолке: это та же платная озвучка.
 */
export async function narrationBudgetUsage(db: Pick<Tx, "propertyNarrationVersion" | "narrationVoiceSample" | "freeNarration"> = prisma, now = new Date()) {
  const since = dushanbeStartOfToday(now);
  const [rows, samples, free] = await Promise.all([
    db.propertyNarrationVersion.findMany({ where: { generationStartedAt: { gte: since } }, select: { script: true, language: true }, take: 5000 }),
    db.narrationVoiceSample.findMany({ where: { generationStartedAt: { gte: since } }, select: { chars: true }, take: 5000 }),
    // Озвучка свободного текста (16.11.2026) — тот же дневной потолок.
    db.freeNarration.findMany({ where: { generationStartedAt: { gte: since } }, select: { chars: true }, take: 5000 }),
  ]);
  return {
    // Считаем то, что реально ушло в ElevenLabs: таджикские цифры уже словами (ревью 12.11.2026).
    usedChars: (rows ?? []).reduce((sum, r) => sum + speechChars(r.script, r.language), 0) + (samples ?? []).reduce((sum, r) => sum + r.chars, 0) + (free ?? []).reduce((sum, r) => sum + r.chars, 0),
    usedGenerations: (rows ?? []).length + (samples ?? []).length + (free ?? []).length,
  };
}

/** Длина текста, который уйдёт в синтез (цифры словами), — по ней потолок символов. */
export function speechChars(script: string, language: string | null | undefined): number {
  return narrationSpeechText(script, speechLang(language)).length;
}
function speechLang(language: string | null | undefined): NarrationLang | null {
  return language === "tg" || language === "ru" ? language : null;
}

/**
 * ОДИН ПУТЬ ЗВУКА (21.11.2026, владелец: «прослушать прямо тут»). Звук ролика (generateNarrationVersion),
 * «▶ Прослушать» в мастере (lib/narrationListen.ts) и озвучка своего текста (lib/freeNarration.ts) делаются
 * только здесь: один запрос в ElevenLabs с теми же настройками голоса, языком и словарём произношения
 * (narrationTtsOptions: непроверенные носителем чтения туда не попадают, #318) и одно выравнивание громкости.
 * Иначе человек одобрил бы на слух не то, что услышит зритель. `speech` — текст УЖЕ для голоса (числа словами:
 * objectNarrationSpeech у озвучки объекта; свой текст переводит freeNarration при захвате). Не бросает.
 */
export async function synthesizeNarrationSpeech(input: { speech: string; voiceId: string; lang: NarrationLang | null; config: NarrationConfig; apiKey: string; label: string },
  fetcher?: typeof fetch): Promise<NarrationAudioResult> {
  const result = await generateNarrationAudio({ script: input.speech, voiceId: input.voiceId, config: input.config, apiKey: input.apiKey, lang: input.lang }, fetcher);
  if (result.status !== "READY") return result;
  // Озвучка клоном: отметка «использован» держит клон от автоочистки (28.11.2026).
  const cloneOwner = input.config.voices.find((v) => v.id === input.voiceId)?.ownerAgentId;
  if (cloneOwner) void prisma.agentVoiceClone.updateMany({ where: { agentId: cloneOwner, voiceId: input.voiceId }, data: { lastUsedAt: new Date() } }).catch(() => undefined);
  // Голос ElevenLabs тише ленты на 8–10 дБ — выравниваем один раз здесь: этот же файл получает монтажёр (21.11.2026).
  // Не бросает (сбой — исходный mp3 и журнал); .catch — вторая страховка: оплаченный голос не теряется.
  const audio = await normalizeNarrationVoice(result.audio, input.label).catch(() => result.audio);
  return { ...result, audio };
}

/** Текст озвучки ОБЪЕКТА для голоса: числа словами. Одно место для звука ролика, прослушивания и отпечатка. */
export function objectNarrationSpeech(script: string, language: string | null | undefined): string {
  return narrationSpeechText(script, speechLang(language));
}

/**
 * ОТПЕЧАТОК ЗВУКА: всё, от чего зависит звук озвучки объекта, — текст для голоса, язык, голос, модель и настройки
 * синтеза (в них номер словаря произношения и его версия). Совпал отпечаток — звук тот же: прослушанный в мастере
 * файл годится для ролика, а повторное «▶ Прослушать» не платит второй раз.
 */
export function narrationSoundKey(input: { script: string; language: string | null | undefined; voiceId: string; config: NarrationConfig }): string {
  const lang = speechLang(input.language);
  return narrationHash({ v: 1, speech: objectNarrationSpeech(input.script.trim(), lang), lang, voiceId: input.voiceId, modelId: input.config.modelId,
    tts: narrationTtsOptions(input.config, input.voiceId, lang) });
}

/** Источник строк FreeNarration у «▶ Прослушать» мастера: у него свой предел на человека, долю «своего текста» он не ест. */
export const NARRATION_LISTEN_SOURCE = "LISTEN";

/** Расход свободных текстов («озвучь текст», 16.11.2026) за сутки по Душанбе: своя доля общего потолка. */
export async function freeNarrationUsage(db: Pick<Tx, "freeNarration">, now = new Date()) {
  // Прослушивание в мастере (LISTEN) — это озвучка объекта, а не свой текст: в общий потолок идёт, долю своего текста не ест.
  const rows = await db.freeNarration.findMany({ where: { generationStartedAt: { gte: dushanbeStartOfToday(now) }, source: { not: NARRATION_LISTEN_SOURCE } }, select: { chars: true }, take: 5000 });
  return { usedChars: (rows ?? []).reduce((sum, r) => sum + r.chars, 0), usedGenerations: (rows ?? []).length };
}

/**
 * Под общим замком: две генерации одновременно не проскочат мимо потолка.
 * `freeSharePercent` (озвучка свободного текста): сверх общего потолка эти озвучки ещё и не выедают больше
 * этой доли знаков и озвучек за сутки, чтобы чужие тексты не оставили озвучку роликов без бюджета.
 */
export async function budgetAllows(tx: Tx, chars: number, config: NarrationConfig, now: Date, freeSharePercent?: number, soft?: "VIDEO"): Promise<boolean> {
  await tx.$queryRaw`SELECT 1 AS locked FROM (SELECT pg_advisory_xact_lock(hashtext('property-narration-budget'))) AS budget_lock`;
  const limits = narrationLimits(config);
  const used = await narrationBudgetUsage(tx, now);
  const within = used.usedGenerations + 1 <= limits.dailyGenerations && used.usedChars + chars <= limits.dailyChars;
  if (!within) {
    // ОЗВУЧКА РОЛИКОВ НЕ ОСТАНАВЛИВАЕТСЯ ПРЕДЕЛОМ (владелец 21.11.2026: «не нужно лимит жёсткий. Вдруг будут больше нам
    // нужны для перемонтажа»): звук ролика и прослушивание в мастере идут сверх предела, руководству — одно уведомление в
    // сутки. Настоящая стена — только кончились кредиты ElevenLabs (NARRATION_QUOTA_EXCEEDED). Предел 0 — руководство
    // выключило озвучку совсем: стоп. Свой текст и образцы голосов (soft не передают) держат предел, как раньше.
    if (soft !== "VIDEO" || limits.dailyGenerations <= 0 || limits.dailyChars <= 0) return false;
    reportNarrationDailyLimitExceeded({ used: used.usedGenerations + 1, limit: limits.dailyGenerations, usedChars: used.usedChars + chars, limitChars: limits.dailyChars }, now);
    return true;
  }
  if (freeSharePercent === undefined) return true;
  const free = await freeNarrationUsage(tx, now);
  const maxChars = Math.floor(limits.dailyChars * freeSharePercent / 100);
  const maxGenerations = limits.dailyGenerations > 0 ? Math.max(1, Math.floor(limits.dailyGenerations * freeSharePercent / 100)) : 0;
  return free.usedGenerations + 1 <= maxGenerations && free.usedChars + chars <= maxChars;
}

/**
 * «Дневной предел озвучки превышен: N из M» — ОДИН раз в сутки по Душанбе: журнал ошибок и тревога руководству «к
 * сведению» (колокольчик сразу, без ночного звонка). Не бросает и не ждёт: зовётся под замком бюджета.
 */
export function reportNarrationDailyLimitExceeded(n: { used: number; limit: number; usedChars: number; limitChars: number }, now: Date = new Date()): void {
  const day = dushanbeDayKey(now);
  const line = n.used > n.limit ? `${n.used} озвучек из ${n.limit}` : `${n.usedChars} знаков из ${n.limitChars}`;
  const text = `Дневной предел озвучки превышен: ${line}. Озвучка роликов продолжается; предел меняют в Настройках → Озвучка роликов.`;
  void logSystemError("ai", text, { dedupKey: `narration-daily-limit:${day}`, dedupWindowMs: 24 * 3_600_000 });
  void import("./channelKeyAlarm.js").then(({ raiseCriticalAlarm }) => raiseCriticalAlarm({ tag: `narration-daily-limit:${day}`, title: "Дневной предел озвучки превышен",
    body: text, quiet: true, everyMs: 24 * 3_600_000, now })).catch(() => undefined);
}

export type NarrationGenerationOutcome =
  | { status: "READY"; propertyTrashed: boolean; versionId: string }
  | { status: "REJECTED" }
  | { status: "BUDGET" }
  | { status: "ALREADY"; current: string }
  | { status: "FAILED" | "UNKNOWN"; errorCode: string; recorded: boolean }
  | { status: "LATE" }
  | { status: "PERSIST_FAILED" }
  | { status: "GONE" };

export async function generateNarrationVersion(input: {
  propertyId: string; versionId: string; expectedRevision: number;
  /** Кнопка маркетинга: только подтверждённый текст. Автоозвучка: агент одобряет уже готовое аудио. */
  requireApproval: boolean;
  config: NarrationConfig; key: string; now?: Date;
}): Promise<NarrationGenerationOutcome> {
  const now = input.now ?? new Date();
  const { config } = input;
  const claimed = await prisma.$transaction(async (tx) => {
    await tx.$queryRaw`SELECT id FROM "Property" WHERE id = ${input.propertyId} FOR UPDATE`;
    const current = await tx.property.findUniqueOrThrow({ where: { id: input.propertyId }, include: { district: true } });
    const latest = await tx.propertyNarrationVersion.findFirst({ where: { propertyId: input.propertyId }, orderBy: { revision: "desc" } });
    if (current.deletedAt || !latest || latest.id !== input.versionId || latest.revision !== input.expectedRevision
      || (input.requireApproval && !latest.approvedAt) || !narrationFactsCurrent(latest, current)) return { kind: "REJECTED" as const };
    if (latest.status !== "DRAFT") return { kind: "ALREADY" as const, current: latest.status };
    if (!input.requireApproval && (!latest.generateAfter || latest.generateAfter > now)) return { kind: "REJECTED" as const };
    if (!latest.voiceId || !config.voices.some((v) => v.id === latest.voiceId) || latest.modelId !== config.modelId) return { kind: "REJECTED" as const };
    if (await tx.propertyNarrationVersion.count({ where: { propertyId: input.propertyId, status: { in: ["GENERATING", "UNKNOWN"] } } })) return { kind: "REJECTED" as const };
    if (!await budgetAllows(tx, speechChars(latest.script, latest.language), config, now, undefined, "VIDEO")) return { kind: "BUDGET" as const };
    // То же «сейчас», что у потолка и паузы «кредиты кончились»: иначе пауза считалась бы по двум часам сразу.
    const generationStartedAt = now;
    await tx.propertyNarrationVersion.update({ where: { id: latest.id }, data: { status: "GENERATING", generationStartedAt, generationAttempts: { increment: 1 } } });
    // Ролик уже вышел: аудио по утверждённому тексту маркетинга снова ждёт человека после прослушивания (ниже).
    const published = input.requireApproval && await clipCountsAsPublished(input.propertyId, current, tx);
    return { kind: "RUN" as const, row: { ...latest, generationStartedAt }, published, priceBlock: narrationVoicePriceBlock(latest, current) };
  });
  if (claimed.kind === "REJECTED") return { status: "REJECTED" };
  if (claimed.kind === "BUDGET") return { status: "BUDGET" };
  if (claimed.kind === "ALREADY") return { status: "ALREADY", current: claimed.current };
  const row = claimed.row;
  // Текст объекта с долларами в ElevenLabs не уходит (21.11.2026, владелец: цена только в сомони) — даже версия,
  // сохранённая до сторожа: денег не тратим, версия падает с кодом PRICE_NOT_IN_TJS. Обход озвучек
  // (narrationAutoFlow.ts::generateDueNarrations) ловит такой черновик ещё раньше и пересобирает текст из шаблона;
  // эта проверка — вторая дверь для ручного «Озвучить». Чужая цена (26.12.2026) — тем же порядком, код PRICE_MISMATCH.
  const result: NarrationAudioResult = claimed.priceBlock
    ? { status: "FAILED", errorCode: claimed.priceBlock.code }
    : await synthesizeNarrationSpeech({ speech: objectNarrationSpeech(row.script, row.language), voiceId: row.voiceId!, config, apiKey: input.key, lang: speechLang(row.language), label: `версии ${row.revision}` });
  const guard = { id: row.id, status: "GENERATING", generationStartedAt: row.generationStartedAt };
  if (result.status !== "READY") {
    // Автоозвучка при кончившихся кредитах не теряет версию: она снова ждёт (через час), агенту ничего.
    const waitForTopUp = !input.requireApproval && result.errorCode === NARRATION_QUOTA_EXCEEDED;
    const saved = await prisma.propertyNarrationVersion.updateMany({ where: guard, data: waitForTopUp
      ? { status: "DRAFT", errorCode: result.errorCode, generateAfter: new Date(now.getTime() + NARRATION_QUOTA_PAUSE_MS) }
      : { status: result.status, errorCode: result.errorCode } });
    return { status: result.status, errorCode: result.errorCode, recorded: saved.count > 0 };
  }
  const storageKey = `${input.propertyId}/${row.id}.mp3`;
  const audio = result.audio;
  try {
    await localVideoUpload(storageKey, audio);
    const saved = await prisma.$transaction(async (tx) => {
      await tx.$queryRaw`SELECT id FROM "Property" WHERE id = ${input.propertyId} FOR UPDATE`;
      const changed = await tx.propertyNarrationVersion.updateMany({ where: guard, data: { status: "READY", storageKey, providerRequestId: result.requestId, generateAfter: null, errorCode: null } });
      if (changed.count) {
        // ТЕКСТ УТВЕРЖДЁН ≠ ГОЛОС УСЛЫШАН (ревью 18.11): ролик уже вышел — утверждение = выпуск в сети, поэтому
        // аудио по утверждённому тексту маркетинга снова ждёт человека после прослушивания.
        if (claimed.published) {
          await tx.propertyNarrationVersion.updateMany({ where: { id: row.id, status: "READY" }, data: { approvedAt: null, approvedById: null } });
        }
        return "READY";
      }
      const retained = await tx.propertyNarrationVersion.updateMany({ where: { id: row.id }, data: { storageKey, providerRequestId: result.requestId } });
      return retained.count ? "RECONCILED" : "REMOVED";
    });
    if (saved !== "READY") {
      if (saved === "REMOVED") await localVideoDelete(storageKey);
      return { status: "LATE" };
    }
  } catch {
    await prisma.propertyNarrationVersion.updateMany({ where: guard, data: { status: "UNKNOWN", errorCode: "AUDIO_PERSISTENCE_FAILED", providerRequestId: result.requestId } });
    return { status: "PERSIST_FAILED" };
  }
  const after = await prisma.property.findUnique({ where: { id: input.propertyId }, select: { deletedAt: true } });
  if (!after) return { status: "GONE" };
  return { status: "READY", propertyTrashed: !!after.deletedAt, versionId: row.id };
}

/**
 * ОБРАЗЦЫ ГОЛОСОВ (11.11.2026, владелец: агент слушает голоса одной фразой и выбирает).
 * Та же платная дверь, что у озвучки объекта: общий дневной потолок под тем же замком, один
 * запрос в ElevenLabs на образец. Кэш — строка NarrationVoiceSample по голосу + модели + тексту
 * фразы (уникальный ключ): готовый образец второй раз не оплачивается, сменили фразу или
 * модель — нужен новый. Запускает только руководство кнопкой «Подготовить образцы голосов».
 */
/** Папка образцов в закрытом хранилище (ключ localVideoStorage — «uuid/uuid.mp3»). */
export const NARRATION_SAMPLE_FOLDER = "5a3b1e00-0000-4000-8000-0000000000a1";
const SAMPLE_STALE_MS = 120_000;

/** Языки образцов — языки шаблонов; таджикский только с моделью, которая его знает. */
export function voiceSampleLangs(config: NarrationConfig): NarrationLang[] {
  const langs = new Set<NarrationLang>((config.templates ?? []).map((t) => t.lang));
  if (!langs.size) langs.add("tg");
  return [...langs].filter((lang) => lang !== "tg" || narrationModelSupportsTajik(config.modelId));
}

/**
 * Хэш фразы образца; при заданных настройках синтеза они входят в ключ (без них — прежний хэш).
 * Словарь произношения в ключ НЕ входит (22.11.2026): каждая правка словаря выпускает в ElevenLabs
 * новую версию, и с ней в ключе все образцы молча «протухали» — 21.11 правка «яксад» погасила все
 * 18 образцов, кнопка «Прослушать» пропала в мастере, карточке и Шабнам. Образец нужен, чтобы
 * выбрать голос на слух; слово, которое поправил словарь, этот выбор не меняет.
 */
function voiceSampleHash(config: NarrationConfig, voiceId: string, lang: NarrationLang): string {
  const text = NARRATION_VOICE_SAMPLE_TEXT[lang];
  const { pronunciation_dictionary_locators: _dictionary, ...options } = narrationTtsOptions(config, voiceId, lang);
  return Object.keys(options).length ? narrationHash([text, options]) : narrationHash(text);
}

export type VoiceSamplesReport = { created: number; existing: number; failed: number; remaining: number; budget: boolean; quota: boolean };

export async function generateVoiceSamples(input: {
  config: NarrationConfig; key: string; actorId: string; now?: Date; timeBudgetMs?: number; fetcher?: typeof fetch;
}): Promise<VoiceSamplesReport> {
  const { config } = input;
  const started = Date.now();
  const report: VoiceSamplesReport = { created: 0, existing: 0, failed: 0, remaining: 0, budget: false, quota: false };
  const jobs = config.voices.flatMap((voice) => voiceSampleLangs(config).map((lang) => ({ voiceId: voice.id, lang })));
  for (const [index, job] of jobs.entries()) {
    const text = NARRATION_VOICE_SAMPLE_TEXT[job.lang];
    const spokenChars = speechChars(text, job.lang);
    const textHash = voiceSampleHash(config, job.voiceId, job.lang);
    const where = { voiceId_modelId_textHash: { voiceId: job.voiceId, modelId: config.modelId, textHash } };
    const existing = await prisma.narrationVoiceSample.findUnique({ where });
    if (existing?.status === "READY" && existing.storageKey) { report.existing++; continue; }
    const busy = existing?.status === "GENERATING" && Date.now() - existing.generationStartedAt.getTime() < SAMPLE_STALE_MS;
    if (busy || report.budget || report.quota || Date.now() - started > (input.timeBudgetMs ?? 100_000)) { report.remaining += busy ? 1 : jobs.length - index; if (!busy) break; continue; }
    const now = input.now ?? new Date();
    const claimed = await prisma.$transaction(async (tx) => {
      if (!await budgetAllows(tx, spokenChars, config, now)) return "BUDGET" as const;
      if (!existing) {
        return tx.narrationVoiceSample.create({ data: { voiceId: job.voiceId, modelId: config.modelId, lang: job.lang, textHash, chars: spokenChars, createdById: input.actorId } });
      }
      // Повтор после отказа: символы прибавляются — прошлая попытка тоже могла стоить денег.
      const retried = await tx.narrationVoiceSample.updateMany({ where: { id: existing.id, status: existing.status, generationStartedAt: existing.generationStartedAt },
        data: { status: "GENERATING", errorCode: null, generationStartedAt: new Date(), chars: { increment: spokenChars } } });
      return retried.count ? tx.narrationVoiceSample.findUniqueOrThrow({ where: { id: existing.id } }) : null;
    }).catch(() => null);
    if (claimed === "BUDGET") { report.budget = true; report.remaining += jobs.length - index; break; }
    if (!claimed) { report.remaining++; continue; }
    const result = await generateNarrationAudio({ script: narrationSpeechText(text, job.lang), voiceId: job.voiceId, config, apiKey: input.key, lang: job.lang }, input.fetcher);
    if (result.status !== "READY") {
      await prisma.narrationVoiceSample.updateMany({ where: { id: claimed.id, status: "GENERATING" }, data: { status: result.status, errorCode: result.errorCode } });
      report.failed++;
      if (result.errorCode === NARRATION_QUOTA_EXCEEDED) { report.quota = true; report.remaining += jobs.length - index - 1; break; }
      continue;
    }
    const storageKey = `${NARRATION_SAMPLE_FOLDER}/${claimed.id}.mp3`;
    try {
      await localVideoUpload(storageKey, result.audio);
      await prisma.narrationVoiceSample.updateMany({ where: { id: claimed.id, status: "GENERATING" }, data: { status: "READY", storageKey } });
      report.created++;
    } catch {
      await prisma.narrationVoiceSample.updateMany({ where: { id: claimed.id, status: "GENERATING" }, data: { status: "UNKNOWN", errorCode: "AUDIO_PERSISTENCE_FAILED" } });
      report.failed++;
    }
  }
  return report;
}

/**
 * Готовые образцы для текущих голосов и модели — бесплатное чтение для экранов и Шабнам.
 * На голос и язык — образец по текущим настройкам, а если его нет (поменяли настройки голоса или
 * словарь) — последний готовый того же голоса, языка и модели (22.11.2026): кнопка «Прослушать»
 * не пропадает, пока руководство не подготовит новые. Новый образец по-прежнему готовит только
 * кнопка в Настройках — `generateVoiceSamples` сверяет точный ключ.
 */
export async function readyVoiceSamples(config: NarrationConfig): Promise<Array<{ voiceId: string; lang: NarrationLang; storageKey: string }>> {
  if (!config.modelId || !config.voices.length) return [];
  const exact = new Set(config.voices.flatMap((v) => NARRATION_LANGS.map((lang) => `${v.id}|${lang}|${voiceSampleHash(config, v.id, lang)}`)));
  const rows = await prisma.narrationVoiceSample.findMany({
    where: { status: "READY", modelId: config.modelId, voiceId: { in: config.voices.map((v) => v.id) }, lang: { in: [...NARRATION_LANGS] }, storageKey: { not: null } },
    select: { voiceId: true, lang: true, textHash: true, storageKey: true }, orderBy: { createdAt: "desc" }, take: 400,
  });
  const best = new Map<string, { voiceId: string; lang: NarrationLang; storageKey: string; exact: boolean }>();
  for (const r of rows) {
    if (!r.storageKey) continue;
    const lang = r.lang as NarrationLang;
    const key = `${r.voiceId}|${lang}`;
    const isExact = exact.has(`${key}|${r.textHash}`);
    const prev = best.get(key);
    if (!prev || (isExact && !prev.exact)) best.set(key, { voiceId: r.voiceId, lang, storageKey: r.storageKey, exact: isExact });
  }
  return [...best.values()].map(({ voiceId, lang, storageKey }) => ({ voiceId, lang, storageKey }));
}
