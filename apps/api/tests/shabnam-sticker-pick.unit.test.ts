import { readFileSync, readdirSync, statSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { seriousTopicText } from "../src/ai/seriousTopics.js";
import { guessStickerTone, isSeriousForSticker, pickStickerForMood, sameStem, stickerScore, type StickerCandidate } from "../src/lib/shabnamLife/stickerPick.js";

/**
 * ВЫБОР СТИКЕРА ШАБНАМ ПО СМЫСЛУ (30.11.2026). Чистая функция: без базы и Telegram. Сторож «всё через дверь» внизу
 * проверен нарочной поломкой: прямой вызов sendStickerById в wake.ts или stickerPick.ts делает тест красным.
 */
const c = (over: Partial<StickerCandidate> & { fileId: string }): StickerCandidate => ({
  caption: over.fileId, emoji: [], tagsRu: [], tagsTj: [], tone: "work", rarity: 2, audience: "any", ...over,
});

const deal = c({ fileId: "deal", caption: "Сделка близко", emoji: ["🤞"], tagsRu: ["сделка", "скоро", "надежда"], tagsTj: ["шартнома (?)"], tone: "warm" });
const plan = c({ fileId: "plan", caption: "План на день", emoji: ["📋"], tagsRu: ["план", "день", "утро"], tone: "work", audience: "team" });
const laugh = c({ fileId: "laugh", caption: "Ха-ха", emoji: ["😂"], tagsRu: ["смешно", "шутка", "прикол"], tone: "joke" });
const rare = c({ fileId: "rare", caption: "Редкий", emoji: ["🦄"], tagsRu: ["сделка", "скоро"], tone: "warm", rarity: 5 });
const all = [deal, plan, laugh, rare];

describe("pickStickerForMood: смысл", () => {
  it("берёт стикер, теги которого совпали со словами повода (по основе слова)", () => {
    const pick = pickStickerForMood(all, { text: "почти закрыли сделку, скоро подпишем", audience: "team", recentUsed: [], rand: () => 0 });
    expect(["deal", "rare"]).toContain(pick?.fileId);
    expect(pickStickerForMood(all, { tags: ["шутки"], audience: "team", recentUsed: [], rand: () => 0 })?.fileId).toBe("laugh");
  });

  it("находит и по таджикскому тегу, пометка (?) не мешает", () => {
    expect(pickStickerForMood([deal], { tags: ["шартнома"], audience: "team", recentUsed: [] })?.fileId).toBe("deal");
  });

  it("основа слова: шутки/шутка и сделку/сделка совпадают, сделали/сделка нет", () => {
    expect(sameStem("шутки", "шутка")).toBe(true);
    expect(sameStem("сделку", "сделка")).toBe(true);
    expect(sameStem("сделали", "сделка")).toBe(false);
    expect(sameStem("кот", "кошка")).toBe(false);
  });

  it("ничего общего — null (вызывающий берёт старый выбор или текст), а не случайный", () => {
    expect(pickStickerForMood(all, { text: "погода сегодня солнечная", audience: "team", recentUsed: [] })).toBeNull();
    expect(pickStickerForMood([], { text: "сделка", audience: "team", recentUsed: [] })).toBeNull();
  });

  it("тон совпал — стикер выше", () => {
    const warmDeal = stickerScore(deal, { text: "сделка скоро", tone: "warm", audience: "team", recentUsed: [] });
    const workDeal = stickerScore(deal, { text: "сделка скоро", tone: "work", audience: "team", recentUsed: [] });
    expect(warmDeal).toBeGreaterThan(workDeal);
    expect(guessStickerTone("ха-ха, вот это шутка")).toBe("joke");
    expect(guessStickerTone("поздравляю с сделкой")).toBe("celebrate");
  });

  it("эмодзи модели добавляет вес", () => {
    expect(stickerScore(laugh, { text: "шутка", emoji: "😂", audience: "team", recentUsed: [] }))
      .toBeGreaterThan(stickerScore(laugh, { text: "шутка", audience: "team", recentUsed: [] }));
  });
});

describe("pickStickerForMood: редкость", () => {
  it("редкий (5) выпадает намного реже обычного при равном смысле", () => {
    let rareCount = 0;
    const N = 2000;
    for (let i = 0; i < N; i++) {
      const pick = pickStickerForMood([deal, rare], { text: "сделка скоро", audience: "team", recentUsed: [], rand: () => (i + 0.5) / N });
      if (pick?.fileId === "rare") rareCount++;
    }
    expect(rareCount).toBeGreaterThan(0);
    expect(rareCount / N).toBeLessThan(0.25);
  });
});

describe("pickStickerForMood: без повторов", () => {
  it("не берёт файл и подпись из последних 20 в чате", () => {
    const twin = c({ fileId: "deal2", caption: "Сделка близко", tagsRu: ["сделка", "скоро"], emoji: ["🤞"], tone: "warm" });
    expect(pickStickerForMood([deal, twin], { text: "сделка скоро", audience: "team", recentUsed: [{ fileId: "deal", caption: "Сделка близко" }] })).toBeNull();
    expect(pickStickerForMood([deal, rare], { text: "сделка скоро", audience: "team", recentUsed: [{ fileId: "deal", caption: "Сделка близко" }], rand: () => 0 })?.fileId).toBe("rare");
  });

  it("помнит только последние 20: двадцать первый использованный уже не мешает", () => {
    const used = [...Array.from({ length: 20 }, (_, i) => ({ fileId: `x${i}`, caption: `x${i}` })), { fileId: "deal", caption: "Сделка близко" }];
    expect(pickStickerForMood([deal], { text: "сделка", audience: "team", recentUsed: used })?.fileId).toBe("deal");
  });
});

describe("pickStickerForMood: аудитория", () => {
  it("командные стикеры (team) клиентам не уходят никогда", () => {
    expect(pickStickerForMood([plan], { text: "план на день", audience: "client", recentUsed: [] })).toBeNull();
    expect(pickStickerForMood([plan], { text: "план на день", audience: "team", recentUsed: [] })?.fileId).toBe("plan");
  });
  it("общий (any) уходит и клиентам", () => {
    expect(pickStickerForMood([deal], { text: "сделка скоро", audience: "client", recentUsed: [] })?.fileId).toBe("deal");
  });
  it("стикер без file_id (набор ещё не создан) не выбирается", () => {
    expect(pickStickerForMood([c({ ...deal, fileId: "" })], { text: "сделка скоро", audience: "team", recentUsed: [] })).toBeNull();
  });
});

describe("pickStickerForMood: серьёзное — стикера нет", () => {
  const serious = [
    "оштрафуем агента, штраф 500 сомони", "его увольняют с понедельника", "не выплатили зарплату", "долг по комиссии",
    "обсуждаем деньги клиента", "ҷарима барои кор", "маош дер шуд", "қарз дорад",
  ];
  for (const text of serious) {
    it(`«${text}»: null, даже при идеальном совпадении тегов`, () => {
      expect(isSeriousForSticker(text)).toBe(true);
      expect(pickStickerForMood([deal], { text: `сделка скоро ${text}`, audience: "team", recentUsed: [] })).toBeNull();
      expect(pickStickerForMood([deal], { text: "сделка скоро", contextText: text, audience: "team", recentUsed: [] })).toBeNull();
    });
  }
  it("обычный разговор не считается серьёзным", () => {
    for (const t of ["закрыли сделку, ура", "план на день готов", "ха-ха, шутка"]) expect(isSeriousForSticker(t)).toBe(false);
  });
});

describe("сторож «стикер уходит только через дверь»", () => {
  const SRC = path.resolve(__dirname, "../src");
  const walk = (dir: string): string[] => readdirSync(dir).flatMap((f) => {
    const p = path.join(dir, f);
    return statSync(p).isDirectory() ? (f === "generated" ? [] : walk(p)) : p.endsWith(".ts") ? [p] : [];
  });
  /** Файлы, где вообще вызывается sendStickerById: сама дверь и обёртка Bot API. */
  const ALLOWED = new Set(["lib/shabnamRoles/groupDoor.ts", "telegram/api.ts"]);
  const rel = (p: string) => path.relative(SRC, p).split(path.sep).join("/");

  it("sendStickerById зовут только groupDoor.ts и api.ts", () => {
    const offenders = walk(SRC).filter((p) => !ALLOWED.has(rel(p)) && /\bsendStickerById\s*\(/u.test(readFileSync(p, "utf8"))).map(rel);
    expect(offenders).toEqual([]);
  });

  it("выбор стикера не зовёт Telegram, а «жизнь» отдаёт file_id двери", () => {
    const pick = readFileSync(path.join(SRC, "lib/shabnamLife/stickerPick.ts"), "utf8");
    expect(pick).not.toMatch(/telegram\/api\.js|sendStickerById|sendHtmlMessage/u);
    const wake = readFileSync(path.join(SRC, "lib/shabnamLife/wake.ts"), "utf8");
    expect(wake).toMatch(/postToTeamGroup\(/u);
    expect(wake).toMatch(/stickerFileId: sticker,/u);
    expect(wake).not.toMatch(/sendStickerById/u);
    expect(wake).toMatch(/pickOwnSticker\(/u);
  });

  it("сторож видит поломку", () => {
    const bad = 'import { sendStickerById } from "../../telegram/api.js";\nawait sendStickerById(chat, id);';
    expect(/\bsendStickerById\s*\(/u.test(bad)).toBe(true);
  });
});

describe("серьёзные темы (ревью 30.11.2026): фразы, проходившие мимо обоих фильтров", () => {
  const phrases = [
    "спор с клиентом", "поругались", "конфликт с хозяином", "денег нет", "премия будет", "бонус срезали",
    "аз кор озод карданд", "его уволили", "поспорили из-за квартиры", "баҳс бо мизоҷ", "ҷанҷол дар дафтар", "музд надоданд", "поссорились с агентом",
  ];
  for (const text of phrases) {
    it(`«${text}»: серьёзно для стикера (и для живых реплик: тот же список)`, () => {
      expect(isSeriousForSticker(text)).toBe(true);
      expect(seriousTopicText(text)).toBe(true);
      expect(pickStickerForMood([deal], { text: "сделка скоро", contextText: text, audience: "team", recentUsed: [] })).toBeNull();
    });
  }
  it("спокойные слова не блокируются («спорт» — не «спор»)", () => {
    for (const t of ["спорт в выходные", "спасибо, всё отлично", "показ прошёл, ура", "Шабнам, доброе утро"]) expect(isSeriousForSticker(t)).toBe(false);
  });
});
