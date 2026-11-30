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
 * lib/stickerPack/runCreateSets.ts), чтобы её проверял тест. Запуск — только по «да» владельца внутри контейнера API.
 * Идемпотентно: что уже загружено, помнит БАЗА (ShabnamStickerMeaning: файл → file_unique_id), а не порядок или число в
 * наборе. После КАЖДОГО добавления набор читается заново, новый стикер опознаётся по file_unique_id, связка сразу пишется.
 * Дозагрузка идёт по именам файлов: порядок в set.json между запусками можно менять, смысл не съедет.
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
  /** Уже записанная связка «имя файла → file_unique_id» по набору (из базы): единственное, что считается «загружено». */
  loadMapped(setName: string): Promise<Map<string, string>>;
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
  /** Дополнительная маскировка текста ошибки (ключ бота): подставляет точка входа. */
  mask?: (text: string) => string;
}

/** Токен бота (123456789:AA…) и «bot<токен>» в адресе: в отчёт и журнал не попадают. */
const BOT_TOKEN_RE = /(?:bot)?\d{6,}:[A-Za-z0-9_-]{30,}/gu;

/** Текст ошибки для отчёта: без ключа бота, коротко. */
export function scrubError(err: unknown, mask?: (text: string) => string): string {
  const raw = String((err as Error)?.message ?? err);
  const masked = (mask ? mask(raw) : raw).replace(BOT_TOKEN_RE, "<bot-token>");
  return masked.slice(0, 300);
}

export const DEFAULT_RUN_OPTIONS: Omit<RunOptions, "sleep" | "log"> = { addPauseMs: 1500, batchPauseMs: 20_000, dryRun: true };

const MAX_429_TRIES = 8;
const MAX_WAIT_SEC = 3600;

export function retryAfterOf(err: unknown): number | null {
  const sec = (err as { retryAfterSec?: unknown } | null)?.retryAfterSec;
  if (typeof sec === "number" && sec >= 0 && sec <= MAX_WAIT_SEC) return sec;
  // Потолок и у текстовой формы «retry after N»: «retry after 99999» не должен усыпить скрипт на сутки.
  const m = /retry after (\d+)/iu.exec(String((err as Error)?.message ?? ""));
  const fromText = m ? Number(m[1]) : null;
  return fromText !== null && fromText <= MAX_WAIT_SEC ? fromText : null;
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

/** Эмодзи стикера в наборе входит в список эмодзи из плана (Bot API отдаёт один эмодзи на стикер). */
function emojiFits(item: LoadedSticker, r: RemoteSticker): boolean {
  if (!r.emoji || !item.emojiList.length) return true;
  return item.emojiList.some((e) => bareEmoji(e) === bareEmoji(r.emoji));
}

/**
 * Один набор: создать или дополнить, связать файлы со стикерами Telegram и СРАЗУ сохранить смысл.
 * Что «уже загружено», решает база (файл → file_unique_id), а не позиция и не число стикеров в наборе. Новый стикер
 * опознаётся по file_unique_id, которого не было в наборе до добавления.
 */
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
  const fail = (err: unknown) => report.errors.push(scrubError(err, opts.mask));
  const save = async (item: LoadedSticker, r: RemoteSticker): Promise<void> => {
    await store.saveMeaning(normMeaning(name, item, meaning.get(`${pack.slug}/${item.file}`), r));
    report.mapped++;
  };
  try {
    const existing = await with429(() => api.getSet(name), opts, `${pack.slug} getStickerSet`);
    const remote = existing?.stickers ?? [];
    report.alreadyThere = remote.length;
    const remoteByUid = new Map(remote.map((r) => [r.fileUniqueId, r]));
    const saved = await store.loadMapped(name);
    // Загружено = есть запись в базе И этот стикер ещё в наборе. Остальное (в т.ч. удалённое руками) грузится заново.
    const known = new Map<string, RemoteSticker>();
    for (const item of pack.items) {
      const uid = saved.get(item.file);
      const r = uid ? remoteByUid.get(uid) : undefined;
      if (r) known.set(item.file, r);
    }
    const knownUids = new Set([...known.values()].map((r) => r.fileUniqueId));
    const orphans = remote.filter((r) => !knownUids.has(r.fileUniqueId));
    if (orphans.length) {
      report.errors.push(`в наборе ${orphans.length} стикеров без записи в базе (набор менялся руками или прошлый запуск оборвался между добавлением и записью): не дополняю, разберите вручную`);
      return report;
    }
    const todo = pack.items.filter((i) => !known.has(i.file));
    if (remote.length + todo.length > MAX_IN_SET[pack.format]) {
      report.errors.push(`в наборе ${remote.length} и ещё ${todo.length} к загрузке: больше предела ${MAX_IN_SET[pack.format]}`);
      return report;
    }
    if (opts.dryRun) {
      opts.log(`${pack.slug}: план — ${existing ? "дополнить" : "создать"} ${name}, загрузить ${todo.length} из ${pack.items.length}`);
      return report;
    }
    // Уже загруженные: освежить file_id и смысл (file_id у Telegram может смениться, meaning.json могли поправить).
    for (const item of pack.items) {
      const r = known.get(item.file);
      if (!r) continue;
      if (!emojiFits(item, r)) report.mismatches.push(`${item.file}: в наборе ${r.emoji}, в плане ${item.emojiList.join("")}`);
      else await save(item, r);
    }
    let have = new Set(remote.map((r) => r.fileUniqueId));
    let pos = 0;
    if (!existing && todo.length) {
      const first = todo.slice(0, CREATE_BATCH);
      try {
        await with429(() => api.createSet(userId, name, pack.title, first), opts, `${pack.slug} создание`);
      } catch (err) {
        // Ответ мог потеряться, хотя набор создан: проверить, а не создавать второй раз.
        if (!(await api.getSet(name).catch(() => null))) throw err;
      }
      const after = (await with429(() => api.getSet(name), opts, `${pack.slug} getStickerSet`))?.stickers ?? [];
      report.uploaded += first.length;
      // Набор только что создан: порядок = порядок загрузки. Сверяем КАЖДЫЙ стикер; одно расхождение — не пишем ничего.
      const bad = first.flatMap((item, i) => (after[i] && emojiFits(item, after[i]!) ? [] : [`${item.file}: в наборе ${after[i]?.emoji ?? "ничего"}, в плане ${item.emojiList.join("")}`]));
      if (after.length !== first.length || bad.length) {
        report.errors.push(`после создания набор не совпал с планом (в наборе ${after.length}, в плане ${first.length}): ${bad.slice(0, 3).join("; ")}`);
        return report;
      }
      for (let i = 0; i < first.length; i++) await save(first[i]!, after[i]!);
      have = new Set(after.map((r) => r.fileUniqueId));
      pos = first.length;
      opts.log(`${pack.slug}: набор создан, ${first.length} стикеров`);
    }
    for (; pos < todo.length; pos++) {
      if (pos > 0 && pos % CREATE_BATCH === 0) await opts.sleep(opts.batchPauseMs);
      const item = todo[pos]!;
      try {
        await with429(() => api.addSticker(userId, name, item), opts, `${pack.slug} ${item.file}`);
      } catch (err) {
        // Ответ мог потеряться, хотя стикер добавлен: если появился новый file_unique_id, считаем добавленным.
        const now = await api.getSet(name).catch(() => null);
        if (!now || !now.stickers.some((r) => !have.has(r.fileUniqueId))) throw err;
      }
      const set = (await with429(() => api.getSet(name), opts, `${pack.slug} getStickerSet`))?.stickers ?? [];
      const fresh = set.filter((r) => !have.has(r.fileUniqueId));
      if (fresh.length !== 1) {
        report.errors.push(`${item.file}: после добавления в наборе ${fresh.length} новых стикеров вместо одного: связать нельзя, остановился`);
        return report;
      }
      report.uploaded++;
      have.add(fresh[0]!.fileUniqueId);
      // Связка пишется сразу, до следующего добавления: оборвавшийся запуск ничего не теряет.
      if (!emojiFits(item, fresh[0]!)) report.mismatches.push(`${item.file}: в наборе ${fresh[0]!.emoji}, в плане ${item.emojiList.join("")}`);
      else await save(item, fresh[0]!);
      await opts.sleep(opts.addPauseMs);
    }
  } catch (err) {
    fail(err);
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
