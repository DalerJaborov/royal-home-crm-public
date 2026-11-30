import { readFile, stat } from "node:fs/promises";
import path from "node:path";

/**
 * СОЗДАНИЕ СТИКЕРПАКОВ ROYAL HOME (30.11.2026, решение владельца 29.11: три набора как есть).
 *
 *   pack1_static (118 статичных)  → rh_static1
 *   pack2_static (118 статичных)  → rh_static2
 *   animated_50  (50 видео WebM)  → rh_anim
 * Имя в Telegram: `<slug>_by_<имя_бота>`. 20 кастомных эмодзи и отдельный набор с лицом Шабнам — НЕ делаем.
 *
 * Здесь вся логика, без прямого доступа к Telegram и базе (их подставляют: telegram/stickerSets.ts и
 * scripts/create-sticker-sets.ts), чтобы её проверял тест. Запуск — только по «да» владельца внутри контейнера API.
 * Идемпотентно: набор уже есть — дозагружаются только недостающие (по порядку: стикеры набора идут в порядке загрузки).
 */

export type StickerFormat = "static" | "video";

export interface LoadedSticker {
  /** Исходное имя файла в папке набора (ключ к meaning.json). */
  file: string;
  path: string;
  format: StickerFormat;
  emojiList: string[];
  keywords: string[];
  caption: string;
}

export interface RemoteSticker {
  fileId: string;
  fileUniqueId: string;
  emoji: string;
}

export interface StickerSetApi {
  botUsername(): Promise<string | null>;
  getSet(name: string): Promise<{ stickers: RemoteSticker[] } | null>;
  createSet(userId: string, name: string, title: string, items: LoadedSticker[]): Promise<void>;
  addSticker(userId: string, name: string, item: LoadedSticker): Promise<void>;
}

export interface MeaningRow {
  setName: string;
  file: string;
  fileUniqueId: string;
  fileId: string;
  caption: string;
  emoji: string[];
  tagsRu: string[];
  tagsTj: string[];
  whenText: string;
  tone: string;
  rarity: number;
  audience: string;
}

export interface CreateStore {
  /** Telegram-id владельца продукта (Agent.isOwner). null — не найден. Не печатается. */
  ownerTelegramUserId(): Promise<string | null>;
  saveMeaning(row: MeaningRow): Promise<void>;
  addToSettingsSets(names: string[]): Promise<void>;
}

export interface PackSpec {
  slug: string;
  dir: string;
  title: string;
  format: StickerFormat;
  items: LoadedSticker[];
}

export interface PackReport {
  slug: string;
  name: string;
  planned: number;
  alreadyThere: number;
  uploaded: number;
  mapped: number;
  mismatches: string[];
  errors: string[];
}

/** Предел Telegram: статичный набор до 120, видео до 50 (обычные стикеры). */
export const MAX_IN_SET: Record<StickerFormat, number> = { static: 120, video: 50 };
/** Размер файла: статика WebP до 512 КБ, видео WebM до 256 КБ (core.telegram.org/stickers). */
export const MAX_FILE_BYTES: Record<StickerFormat, number> = { static: 512 * 1024, video: 256 * 1024 };
/** createNewStickerSet принимает до 50 стикеров за вызов. */
export const CREATE_BATCH = 50;
const TONES = new Set(["work", "warm", "joke", "celebrate", "sarcasm", "neutral"]);

/** Набор, имя папки → публичный slug (решение владельца 29.11.2026). */
export const PACKS: Array<{ folder: string; slug: string }> = [
  { folder: "pack1_static", slug: "rh_static1" },
  { folder: "pack2_static", slug: "rh_static2" },
  { folder: "animated_50", slug: "rh_anim" },
];

interface SetJson {
  title?: string;
  format?: string;
  stickers?: Array<{ file?: string; emoji_list?: string[]; caption?: string; format?: string }>;
}

interface MeaningJson {
  file?: string;
  emoji?: string[];
  tags_ru?: string[];
  tags_tj?: string[];
  when?: string;
  tone?: string;
  rarity?: number;
  audience?: string;
}

/** Ключевые слова для поиска в Telegram: до 20 штук, всего до 64 знаков (limit Bot API). Таджикские — без «(?)». */
export function keywordsFrom(tagsRu: string[]): string[] {
  const out: string[] = [];
  let total = 0;
  for (const raw of tagsRu) {
    const k = raw.replace(/\(\?\)/gu, "").trim().toLowerCase();
    if (!k || out.includes(k)) continue;
    if (out.length >= 20 || total + k.length > 64) break;
    out.push(k);
    total += k.length;
  }
  return out;
}

/** Прочитать папку `ready`: set.json + meaning.json каждого набора. Проверяет файлы и размеры; ничего не отправляет. */
export async function readPacks(readyDir: string, only?: string[]): Promise<{ packs: PackSpec[]; meaning: Map<string, MeaningJson>; problems: string[] }> {
  const packs: PackSpec[] = [];
  const meaning = new Map<string, MeaningJson>();
  const problems: string[] = [];
  for (const { folder, slug } of PACKS) {
    if (only?.length && !only.includes(slug)) continue;
    const dir = path.join(readyDir, folder);
    let set: SetJson;
    let meanings: MeaningJson[];
    try {
      set = JSON.parse(await readFile(path.join(dir, "set.json"), "utf8")) as SetJson;
      meanings = JSON.parse(await readFile(path.join(dir, "meaning.json"), "utf8")) as MeaningJson[];
    } catch (err) {
      problems.push(`${slug}: не прочитаны set.json/meaning.json (${(err as Error).message})`);
      continue;
    }
    const byFile = new Map(meanings.filter((m) => m.file).map((m) => [m.file!, m]));
    const format: StickerFormat = set.format === "video" ? "video" : "static";
    const items: LoadedSticker[] = [];
    for (const s of set.stickers ?? []) {
      if (!s.file) continue;
      const file = path.join(dir, s.file);
      const m = byFile.get(s.file);
      if (!m) problems.push(`${slug}/${s.file}: нет записи в meaning.json`);
      const fmt: StickerFormat = (s.format ?? set.format) === "video" ? "video" : "static";
      const emojiList = (s.emoji_list?.length ? s.emoji_list : m?.emoji ?? []).slice(0, 20);
      if (!emojiList.length) problems.push(`${slug}/${s.file}: нет эмодзи`);
      try {
        const size = (await stat(file)).size;
        if (size > MAX_FILE_BYTES[fmt]) problems.push(`${slug}/${s.file}: ${size} байт, предел ${MAX_FILE_BYTES[fmt]}`);
      } catch {
        problems.push(`${slug}/${s.file}: файла нет`);
      }
      if (m) meaning.set(`${slug}/${s.file}`, m);
      items.push({ file: s.file, path: file, format: fmt, emojiList, keywords: keywordsFrom(m?.tags_ru ?? []), caption: s.caption ?? "" });
    }
    if (items.length > MAX_IN_SET[format]) problems.push(`${slug}: ${items.length} стикеров, предел ${MAX_IN_SET[format]}`);
    if (new Set(items.map((i) => i.file)).size !== items.length) problems.push(`${slug}: повторяются имена файлов`);
    packs.push({ slug, dir, title: (set.title ?? slug).slice(0, 64), format, items });
  }
  return { packs, meaning, problems };
}

export interface RunOptions {
  /** Пауза между addStickerToSet, мс (лимиты Telegram на добавление частые). */
  addPauseMs: number;
  /** Пауза между пачками по 50, мс. */
  batchPauseMs: number;
  sleep: (ms: number) => Promise<void>;
  log: (line: string) => void;
  /** Не ходить в Telegram и базу: проверка и план. */
  dryRun: boolean;
}

export const DEFAULT_RUN_OPTIONS: Omit<RunOptions, "sleep" | "log"> = { addPauseMs: 1500, batchPauseMs: 20_000, dryRun: true };

const MAX_429_TRIES = 8;
const MAX_WAIT_SEC = 3600;

function retryAfterOf(err: unknown): number | null {
  const sec = (err as { retryAfterSec?: unknown } | null)?.retryAfterSec;
  if (typeof sec === "number" && sec >= 0 && sec <= MAX_WAIT_SEC) return sec;
  const m = /retry after (\d+)/iu.exec(String((err as Error)?.message ?? ""));
  return m ? Number(m[1]) : null;
}

/** Вызов с повтором по 429: ждёт `retry_after` секунд (+1), до MAX_429_TRIES раз. */
export async function with429<T>(fn: () => Promise<T>, opts: Pick<RunOptions, "sleep" | "log">, what: string): Promise<T> {
  for (let attempt = 1; ; attempt++) {
    try {
      return await fn();
    } catch (err) {
      const sec = retryAfterOf(err);
      if (sec === null || attempt >= MAX_429_TRIES) throw err;
      opts.log(`${what}: лимит Telegram, жду ${sec + 1} с (попытка ${attempt})`);
      await opts.sleep((sec + 1) * 1000);
    }
  }
}

/** Эмодзи без селектора вариантов (U+FE0F): «❤» и «❤️» — один знак. */
export function bareEmoji(e: string): string {
  return e.replace(/️/gu, "");
}

function normMeaning(slugName: string, item: LoadedSticker, m: MeaningJson | undefined, remote: RemoteSticker): MeaningRow {
  const rarity = Number.isInteger(m?.rarity) && m!.rarity! >= 1 && m!.rarity! <= 5 ? m!.rarity! : 3;
  return {
    setName: slugName,
    file: item.file,
    fileUniqueId: remote.fileUniqueId,
    fileId: remote.fileId,
    caption: item.caption,
    emoji: m?.emoji?.length ? m.emoji : item.emojiList,
    tagsRu: m?.tags_ru ?? [],
    tagsTj: m?.tags_tj ?? [],
    whenText: m?.when ?? "",
    tone: m?.tone && TONES.has(m.tone) ? m.tone : "neutral",
    rarity,
    audience: m?.audience === "team" ? "team" : "any",
  };
}

/** Один набор: создать или дополнить, затем связать файлы со стикерами Telegram и сохранить смысл. */
export async function runPack(
  api: StickerSetApi,
  store: CreateStore,
  pack: PackSpec,
  meaning: Map<string, MeaningJson>,
  userId: string,
  botUsername: string,
  opts: RunOptions,
): Promise<PackReport> {
  const name = `${pack.slug}_by_${botUsername}`;
  const report: PackReport = { slug: pack.slug, name, planned: pack.items.length, alreadyThere: 0, uploaded: 0, mapped: 0, mismatches: [], errors: [] };
  try {
    const existing = await with429(() => api.getSet(name), opts, `${pack.slug} getStickerSet`);
    report.alreadyThere = existing?.stickers.length ?? 0;
    if (report.alreadyThere > pack.items.length) {
      report.errors.push(`в наборе ${report.alreadyThere} стикеров, в плане ${pack.items.length}: набор менялся руками, не дополняю`);
      return report;
    }
    const todo = pack.items.slice(report.alreadyThere);
    if (opts.dryRun) {
      opts.log(`${pack.slug}: план — ${existing ? "дополнить" : "создать"} ${name}, загрузить ${todo.length} из ${pack.items.length}`);
      return report;
    }
    let pos = 0;
    if (!existing && todo.length) {
      const first = todo.slice(0, CREATE_BATCH);
      await with429(() => api.createSet(userId, name, pack.title, first), opts, `${pack.slug} создание`);
      pos = first.length;
      report.uploaded += first.length;
      opts.log(`${pack.slug}: набор создан, ${first.length} стикеров`);
    }
    for (; pos < todo.length; pos++) {
      if (pos > 0 && pos % CREATE_BATCH === 0) await opts.sleep(opts.batchPauseMs);
      const item = todo[pos]!;
      try {
        await with429(() => api.addSticker(userId, name, item), opts, `${pack.slug} ${item.file}`);
      } catch (err) {
        // Ответ мог потеряться, хотя стикер добавлен: сверить число, чтобы не загрузить второй раз.
        const now = await api.getSet(name).catch(() => null);
        if ((now?.stickers.length ?? 0) <= report.alreadyThere + pos) throw err;
      }
      report.uploaded++;
      await opts.sleep(opts.addPauseMs);
    }
  } catch (err) {
    report.errors.push(String((err as Error)?.message ?? err).slice(0, 300));
  }
  if (opts.dryRun) return report;
  // Связка файлов со стикерами: набор хранит стикеры в порядке загрузки; сверка по первому эмодзи.
  try {
    const set = await with429(() => api.getSet(name), opts, `${pack.slug} getStickerSet`);
    const remote = set?.stickers ?? [];
    for (let i = 0; i < Math.min(remote.length, pack.items.length); i++) {
      const item = pack.items[i]!;
      const r = remote[i]!;
      if (r.emoji && item.emojiList.length && !item.emojiList.some((e) => bareEmoji(e) === bareEmoji(r.emoji))) {
        report.mismatches.push(`${item.file}: в наборе ${r.emoji}, в плане ${item.emojiList[0]}`);
        continue;
      }
      await store.saveMeaning(normMeaning(name, item, meaning.get(`${pack.slug}/${item.file}`), r));
      report.mapped++;
    }
  } catch (err) {
    report.errors.push(`сопоставление: ${String((err as Error)?.message ?? err).slice(0, 300)}`);
  }
  return report;
}

/** Все выбранные наборы подряд. Возвращает отчёт без секретов. */
export async function runCreate(
  api: StickerSetApi,
  store: CreateStore,
  readyDir: string,
  opts: RunOptions,
  only?: string[],
): Promise<{ ok: boolean; problems: string[]; packs: PackReport[] }> {
  const { packs, meaning, problems } = await readPacks(readyDir, only);
  if (!packs.length) return { ok: false, problems: [...problems, "нет наборов для работы"], packs: [] };
  if (problems.length) return { ok: false, problems, packs: [] };
  const bot = await api.botUsername();
  if (!bot) return { ok: false, problems: ["не удалось узнать имя бота (getMe): нет ключа бота на этом сервере"], packs: [] };
  const userId = opts.dryRun ? "dry-run" : await store.ownerTelegramUserId();
  if (!userId) return { ok: false, problems: ["у владельца (Agent.isOwner) не привязан Telegram: создавать наборы от его имени нельзя"], packs: [] };
  const reports: PackReport[] = [];
  for (const pack of packs) reports.push(await runPack(api, store, pack, meaning, userId, bot, opts));
  if (!opts.dryRun) {
    const created = reports.filter((r) => r.mapped > 0 && !r.errors.length).map((r) => r.name);
    if (created.length) await store.addToSettingsSets(created);
  }
  return { ok: reports.every((r) => !r.errors.length && !r.mismatches.length), problems: [], packs: reports };
}
