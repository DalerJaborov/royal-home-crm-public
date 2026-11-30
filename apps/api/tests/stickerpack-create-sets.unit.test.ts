import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  CREATE_BATCH, keywordsFrom, readPacks, runCreate, with429,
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
  async botUsername(): Promise<string | null> { return "rh_test_bot"; }
  private remote(name: string): RemoteSticker[] {
    return (this.sets.get(name) ?? []).map((s, i) => ({ fileId: `fid-${name}-${i}`, fileUniqueId: `uid-${name}-${i}`, emoji: s.emoji }));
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
  }
}

class FakeStore implements CreateStore {
  rows = new Map<string, MeaningRow>();
  settings: string[] = [];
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
    expect(row).toMatchObject({ fileId: "fid-rh_static1_by_rh_test_bot-50", fileUniqueId: "uid-rh_static1_by_rh_test_bot-50", caption: "Подпись 51" });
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
