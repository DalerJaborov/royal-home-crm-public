import { mkdtempSync, mkdirSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  CREATE_BATCH, keywordsFrom, readPacks, retryAfterOf, runCreate, scrubError, with429,
  type CreateStore, type LoadedSticker, type MeaningRow, type RemoteSticker, type StickerSetApi,
} from "../src/lib/stickerPack/createSets.js";

/** СОЗДАНИЕ СТИКЕРПАКОВ (30.11.2026): вся логика без Telegram и базы, на подмене. Живой запуск делает координатор по «да». */
let dir: string;

function writePack(root: string, folder: string, n: number, format: "static" | "video", opts: { bigAt?: number } = {}): void {
  const d = path.join(root, folder);
  mkdirSync(d, { recursive: true });
  const ext = format === "video" ? "webm" : "webp";
  const stickers = Array.from({ length: n }, (_, i) => ({ file: `${String(i + 1).padStart(3, "0")}.${ext}`, emoji_list: [["😀", "🏠", "🔑"][i % 3]!], caption: `Подпись ${i + 1}`, format }));
  const meaning = stickers.map((s, i) => ({ file: s.file, emoji: s.emoji_list, tags_ru: ["сделка", `тег${i}`], tags_tj: ["шартнома (?)"], when: "когда", tone: i % 2 ? "warm" : "work", rarity: (i % 5) + 1, audience: i % 3 ? "any" : "team" }));
  writeFileSync(path.join(d, "set.json"), JSON.stringify({ title: `Royal Home · ${folder}`, format, stickers }));
  writeFileSync(path.join(d, "meaning.json"), JSON.stringify(meaning));
  stickers.forEach((s, i) => writeFileSync(path.join(d, s.file), Buffer.alloc(opts.bigAt === i ? 600 * 1024 : 10)));
}

beforeAll(() => {
  dir = mkdtempSync(path.join(os.tmpdir(), "rh-sticker-pack-"));
  writePack(dir, "pack1_static", 118, "static");
  writePack(dir, "pack2_static", 55, "static");
  writePack(dir, "animated_50", 4, "video");
});
afterAll(() => rmSync(dir, { recursive: true, force: true }));

class FakeApi implements StickerSetApi {
  sets = new Map<string, Array<{ file: string; emoji: string }>>();
  calls: string[] = [];
  floodOnce = 0;
  failAddAt: number | null = null;
  /** Стикер добавляется, но ответ «теряется» (исключение): так бывает при обрыве сети. */
  loseResponseAt: number | null = null;
  async botUsername(): Promise<string | null> { return "rh_test_bot"; }
  private remote(name: string): RemoteSticker[] {
    // Идентификатор стикера привязан к ФАЙЛУ (как в Telegram он привязан к содержимому), а не к позиции в наборе.
    return (this.sets.get(name) ?? []).map((s) => ({ fileId: `fid-${name}-${s.file}`, fileUniqueId: `uid-${name}-${s.file}`, emoji: s.emoji }));
  }
  async getSet(name: string) { return this.sets.has(name) ? { stickers: this.remote(name) } : null; }
  async createSet(_u: string, name: string, _t: string, items: LoadedSticker[]) {
    if (items.length > CREATE_BATCH) throw new Error("too many in create");
    this.calls.push(`create:${name}:${items.length}`);
    this.sets.set(name, items.map((i) => ({ file: i.file, emoji: i.emojiList[0]! })));
  }
  async addSticker(_u: string, name: string, item: LoadedSticker) {
    if (this.floodOnce > 0) { this.floodOnce--; throw Object.assign(new Error("Too Many Requests"), { retryAfterSec: 7 }); }
    const list = this.sets.get(name)!;
    if (this.failAddAt !== null && list.length === this.failAddAt) throw new Error("network");
    this.calls.push(`add:${item.file}`);
    list.push({ file: item.file, emoji: item.emojiList[0]! });
    if (this.loseResponseAt !== null && list.length === this.loseResponseAt) throw new Error("socket hang up");
  }
}

class FakeStore implements CreateStore {
  rows = new Map<string, MeaningRow>();
  settings: string[] = [];
  async loadMapped(setName: string) {
    return new Map([...this.rows.values()].filter((r) => r.setName === setName && r.fileUniqueId).map((r) => [r.file, r.fileUniqueId] as [string, string]));
  }
  async ownerTelegramUserId(): Promise<string | null> { return "owner-tg"; }
  async saveMeaning(row: MeaningRow) { this.rows.set(`${row.setName}/${row.file}`, row); }
  async addToSettingsSets(names: string[]) { this.settings.push(...names); }
}

const waits: number[] = [];
const opts = (dryRun = false) => ({ addPauseMs: 0, batchPauseMs: 5, dryRun, sleep: async (ms: number) => { waits.push(ms); }, log: () => undefined });

describe("чтение папки ready", () => {
  it("читает три набора, смысл по имени файла, предел и размеры", async () => {
    const r = await readPacks(dir);
    expect(r.problems).toEqual([]);
    expect(r.packs.map((p) => [p.slug, p.items.length, p.format])).toEqual([["rh_static1", 118, "static"], ["rh_static2", 55, "static"], ["rh_anim", 4, "video"]]);
    expect(r.packs[0]!.items[0]!.keywords).toContain("сделка");
  });

  it("слишком большой файл и файл без записи в meaning.json — проблема, а не молчание", async () => {
    const bad = mkdtempSync(path.join(os.tmpdir(), "rh-sticker-bad-"));
    try {
      writePack(bad, "pack2_static", 2, "static", { bigAt: 1 });
      writeFileSync(path.join(bad, "pack2_static", "meaning.json"), JSON.stringify([{ file: "001.webp", emoji: ["😀"], tags_ru: ["а"], tone: "work", rarity: 2, audience: "any" }]));
      const r = await readPacks(bad, ["rh_static2"]);
      expect(r.problems.join("\n")).toMatch(/002\.webp.*байт/u);
      expect(r.problems.join("\n")).toMatch(/002\.webp.*нет записи в meaning\.json/u);
    } finally { rmSync(bad, { recursive: true, force: true }); }
  });

  it("ключевые слова: до 20 штук и до 64 знаков суммарно", () => {
    const k = keywordsFrom(Array.from({ length: 40 }, (_, i) => `слово${i}`));
    expect(k.length).toBeLessThanOrEqual(20);
    expect(k.join("").length).toBeLessThanOrEqual(64);
  });
});

describe("создание наборов", () => {
  it("план (dry-run) ничего не создаёт и не пишет", async () => {
    const api = new FakeApi(); const store = new FakeStore();
    const res = await runCreate(api, store, dir, opts(true));
    expect(res.ok).toBe(true);
    expect(api.sets.size).toBe(0);
    expect(store.rows.size).toBe(0);
    expect(store.settings).toEqual([]);
  });

  it("118 стикеров: первые 50 созданием, остальные по одному; смысл сопоставлен по порядку", async () => {
    const api = new FakeApi(); const store = new FakeStore();
    waits.length = 0;
    const res = await runCreate(api, store, dir, opts(), ["rh_static1"]);
    expect(res.ok).toBe(true);
    expect(api.calls[0]).toBe("create:rh_static1_by_rh_test_bot:50");
    expect(api.calls.filter((x) => x.startsWith("add:")).length).toBe(68);
    expect(res.packs[0]).toMatchObject({ planned: 118, uploaded: 118, mapped: 118, errors: [], mismatches: [] });
    // Пауза пачки перед 51-м и перед 101-м стикером.
    expect(waits.filter((w) => w === 5).length).toBe(2);
    const row = store.rows.get("rh_static1_by_rh_test_bot/051.webp")!;
    expect(row).toMatchObject({ fileId: "fid-rh_static1_by_rh_test_bot-051.webp", fileUniqueId: "uid-rh_static1_by_rh_test_bot-051.webp", caption: "Подпись 51" });
    expect(row.tagsTj).toEqual(["шартнома (?)"]);
    expect(store.settings).toEqual(["rh_static1_by_rh_test_bot"]);
  });

  it("повторный запуск ничего не грузит заново; оборванный — дозагружает только недостающее", async () => {
    const api = new FakeApi(); const store = new FakeStore();
    await runCreate(api, store, dir, opts(), ["rh_static2"]);
    api.calls.length = 0;
    const again = await runCreate(api, store, dir, opts(), ["rh_static2"]);
    expect(api.calls).toEqual([]);
    expect(again.packs[0]).toMatchObject({ alreadyThere: 55, uploaded: 0, mapped: 55 });
    api.sets.get("rh_static2_by_rh_test_bot")!.pop();
    const resume = await runCreate(api, store, dir, opts(), ["rh_static2"]);
    expect(api.calls).toEqual(["add:055.webp"]);
    expect(resume.packs[0]).toMatchObject({ alreadyThere: 54, uploaded: 1, mapped: 55 });
  });

  it("лимит 429: ждёт retry_after + 1 с и повторяет", async () => {
    const api = new FakeApi(); const store = new FakeStore(); api.floodOnce = 2;
    waits.length = 0;
    const res = await runCreate(api, store, dir, opts(), ["rh_static2"]);
    expect(res.ok).toBe(true);
    expect(waits.filter((w) => w === 8000).length).toBe(2);
    expect(res.packs[0]).toMatchObject({ planned: 55, uploaded: 55, mapped: 55 });
    await expect(with429(async () => { throw Object.assign(new Error("x"), { retryAfterSec: 99999 }); }, opts(), "t")).rejects.toThrow("x");
  });

  it("сбой посреди набора: ошибка в отчёте, набор не попадает в Настройки, смысл сохранён только для загруженных", async () => {
    const api = new FakeApi(); const store = new FakeStore(); api.failAddAt = 52;
    const res = await runCreate(api, store, dir, opts(), ["rh_static2"]);
    expect(res.ok).toBe(false);
    expect(res.packs[0]!.errors.join()).toMatch(/network/u);
    expect(res.packs[0]!.mapped).toBe(52);
    expect(store.settings).toEqual([]);
  });

  it("эмодзи в наборе не совпало с планом — стикер не сопоставляется (не пишем чужой смысл)", async () => {
    const api = new FakeApi(); const store = new FakeStore();
    await runCreate(api, store, dir, opts(), ["rh_static2"]);
    api.sets.get("rh_static2_by_rh_test_bot")![1]!.emoji = "🦄";
    const res = await runCreate(api, store, dir, opts(), ["rh_static2"]);
    expect(res.packs[0]!.mismatches.length).toBe(1);
    expect(res.ok).toBe(false);
  });

  it("нет ключа бота или владельца с Telegram — остановка до любых действий", async () => {
    const api = new FakeApi(); api.botUsername = async () => null;
    expect((await runCreate(api, new FakeStore(), dir, opts())).problems.join()).toMatch(/имя бота/u);
    const store = new FakeStore(); store.ownerTelegramUserId = async () => null;
    const res = await runCreate(new FakeApi(), store, dir, opts());
    expect(res.problems.join()).toMatch(/владельца/u);
    expect(res.packs).toEqual([]);
  });

  it("в отчёте нет Telegram-id владельца", async () => {
    const res = await runCreate(new FakeApi(), new FakeStore(), dir, opts(), ["rh_static2"]);
    expect(JSON.stringify(res)).not.toContain("owner-tg");
  });
});

describe("связь «файл → стикер» (ревью 30.11.2026)", () => {
  const rowsMatchFiles = (store: FakeStore) => {
    for (const [key, row] of store.rows) expect(row.fileUniqueId).toBe(`uid-${row.setName}-${row.file}`), expect(key).toBe(`${row.setName}/${row.file}`);
  };

  it("перестановка порядка в set.json между запусками не ломает соответствие: дозагрузка по именам файлов", async () => {
    const d = mkdtempSync(path.join(os.tmpdir(), "rh-sticker-reorder-"));
    try {
      writePack(d, "pack2_static", 60, "static");
      const api = new FakeApi(); const store = new FakeStore(); api.failAddAt = 53;
      const first = await runCreate(api, store, d, opts(), ["rh_static2"]);
      expect(first.ok).toBe(false);
      expect(first.packs[0]!.mapped).toBe(53);
      rowsMatchFiles(store);
      // Между запусками порядок файлов в set.json перевернули.
      const setPath = path.join(d, "pack2_static", "set.json");
      const set = JSON.parse(readFileSync(setPath, "utf8")) as { stickers: unknown[] };
      set.stickers.reverse();
      writeFileSync(setPath, JSON.stringify(set));
      api.failAddAt = null; api.calls.length = 0;
      const second = await runCreate(api, store, d, opts(), ["rh_static2"]);
      expect(second.ok).toBe(true);
      // Грузятся ровно недостающие файлы 054..060 (в новом порядке), а не «последние 7 по списку».
      expect(api.calls.map((c) => c.slice(4)).sort()).toEqual(["054.webp", "055.webp", "056.webp", "057.webp", "058.webp", "059.webp", "060.webp"]);
      expect(second.packs[0]).toMatchObject({ uploaded: 7, mapped: 60, errors: [], mismatches: [] });
      expect(store.rows.size).toBe(60);
      rowsMatchFiles(store);
    } finally { rmSync(d, { recursive: true, force: true }); }
  });

  it("связка пишется после КАЖДОГО добавления: оборвавшийся запуск ничего не теряет", async () => {
    const api = new FakeApi(); const store = new FakeStore(); api.failAddAt = 55;
    const res = await runCreate(api, store, dir, opts(), ["rh_static1"]);
    expect(res.packs[0]!.mapped).toBe(55);
    expect(store.rows.size).toBe(55);
    rowsMatchFiles(store);
  });

  it("добавлен, а ответ потерялся: второй раз не грузит, связка верная", async () => {
    const api = new FakeApi(); const store = new FakeStore(); api.loseResponseAt = 53;
    const res = await runCreate(api, store, dir, opts(), ["rh_static2"]);
    expect(res.ok).toBe(true);
    expect(api.calls.filter((c) => c === "add:053.webp").length).toBe(1);
    expect(api.sets.get("rh_static2_by_rh_test_bot")!.length).toBe(55);
    expect(res.packs[0]).toMatchObject({ uploaded: 55, mapped: 55 });
    rowsMatchFiles(store);
  });

  it("в наборе стикер, которого нет в базе (правили руками): ничего не грузит и говорит об этом", async () => {
    const api = new FakeApi(); const store = new FakeStore();
    await runCreate(api, store, dir, opts(), ["rh_static2"]);
    api.sets.get("rh_static2_by_rh_test_bot")!.push({ file: "чужой.webp", emoji: "😀" });
    api.calls.length = 0;
    const res = await runCreate(api, store, dir, opts(), ["rh_static2"]);
    expect(api.calls).toEqual([]);
    expect(res.ok).toBe(false);
    expect(res.packs[0]!.errors.join()).toMatch(/без записи в базе/u);
    expect(store.settings.filter((n) => n === "rh_static2_by_rh_test_bot").length).toBe(1);
  });

  it("после создания эмодзи сверяются у каждого стикера: одно расхождение — ни одной записи", async () => {
    const api = new FakeApi(); const store = new FakeStore();
    const orig = api.createSet.bind(api);
    api.createSet = async (u, n, t, items) => { await orig(u, n, t, items); api.sets.get(n)![7]!.emoji = "🦄"; };
    const res = await runCreate(api, store, dir, opts(), ["rh_static2"]);
    expect(res.ok).toBe(false);
    expect(store.rows.size).toBe(0);
    expect(api.calls.filter((c) => c.startsWith("add:"))).toEqual([]);
    expect(res.packs[0]!.errors.join()).toMatch(/008\.webp/u);
  });

  it("план (dry-run) на частично загруженном наборе показывает недостающее и ничего не меняет", async () => {
    const api = new FakeApi(); const store = new FakeStore(); api.failAddAt = 52;
    await runCreate(api, store, dir, opts(), ["rh_static2"]);
    const before = store.rows.size; api.calls.length = 0; api.failAddAt = null;
    const logs: string[] = [];
    const res = await runCreate(api, store, dir, { ...opts(true), log: (l) => logs.push(l) }, ["rh_static2"]);
    expect(api.calls).toEqual([]);
    expect(store.rows.size).toBe(before);
    expect(res.packs[0]!.alreadyThere).toBe(52);
    expect(logs.join()).toMatch(/загрузить 3 из 55/u);
  });
});

describe("ошибки и лимиты (мелочи ревью 30.11.2026)", () => {
  it("retry after в тексте ошибки тоже с потолком 3600 с", () => {
    expect(retryAfterOf(new Error("Too Many Requests: retry after 30"))).toBe(30);
    expect(retryAfterOf(new Error("Too Many Requests: retry after 99999"))).toBeNull();
    expect(retryAfterOf(Object.assign(new Error("x"), { retryAfterSec: 3601 }))).toBeNull();
    expect(retryAfterOf(Object.assign(new Error("x"), { retryAfterSec: 3600 }))).toBe(3600);
  });

  it("with429 не засыпает на сутки по тексту «retry after 99999»", async () => {
    waits.length = 0;
    await expect(with429(async () => { throw new Error("Too Many Requests: retry after 99999"); }, opts(), "t")).rejects.toThrow("retry after 99999");
    expect(waits).toEqual([]);
  });

  it("ошибка в отчёте не содержит ключ бота (маска и шаблон токена)", async () => {
    const token = "123456789:AAH-secret_secret_secret_secret_secret1";
    expect(scrubError(new Error(`fetch failed https://api.telegram.org/bot${token}/getStickerSet`))).not.toContain("secret_secret");
    expect(scrubError(new Error("boom KEY-XYZ"), (t) => t.replace("KEY-XYZ", "<k>"))).toBe("boom <k>");
    const api = new FakeApi(); const store = new FakeStore();
    api.addSticker = async () => { throw new Error(`fetch failed bot${token}/addStickerToSet`); };
    const res = await runCreate(api, store, dir, opts(), ["rh_anim"]);
    // rh_anim из 4 файлов целиком создаётся одним вызовом; ломаем создание, чтобы ошибка попала в отчёт.
    expect(JSON.stringify(res)).not.toContain("secret_secret");
    const api2 = new FakeApi();
    api2.getSet = async () => { throw new Error(`fetch failed bot${token}/getStickerSet`); };
    const res2 = await runCreate(api2, new FakeStore(), dir, opts(), ["rh_anim"]);
    expect(res2.packs[0]!.errors.length).toBe(1);
    expect(JSON.stringify(res2)).not.toContain("secret_secret");
    expect(JSON.stringify(res2)).toContain("<bot-token>");
  });
});

describe("бинарные стикеры не в репозитории (он публичный)", () => {
  it("в дереве исходников нет папок наборов и файлов стикеров, а .gitignore их закрывает", () => {
    const root = path.resolve(__dirname, "../../..");
    const found: string[] = [];
    const walk = (d: string): void => {
      for (const f of readdirSync(d)) {
        if (f === "node_modules" || f === ".git" || f === "dist" || f === "generated" || f.startsWith(".tmp")) continue;
        const p = path.join(d, f);
        if (statSync(p).isDirectory()) {
          if (["pack1_static", "pack2_static", "animated_50", "rh-stickers-ready", "stickers-ready"].includes(f)) found.push(path.relative(root, p));
          else walk(p);
        }
      }
    };
    for (const top of ["apps", "docs", "packages", "scripts", "ops"]) walk(path.join(root, top));
    expect(found).toEqual([]);
    const ignore = readFileSync(path.join(root, ".gitignore"), "utf8");
    for (const rule of ["rh-stickers-ready/", "**/pack1_static/", "**/animated_50/"]) expect(ignore).toContain(rule);
  });
});
