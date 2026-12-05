import { randomInt } from "node:crypto";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { prisma } from "../src/db.js";
import * as gemini from "../src/ai/geminiClient.js";
import * as tg from "../src/telegram/api.js";
import {
  DEFAULT_PACING, enterChatSeries, pacingSleep, pendingReactionCount, reactPaced, resetPacingForTests, runPacedSeries, runWithPacingYield, splitLiveSpeech,
  splitLiveSpeechAll, stopPacedSeries, tidyPart, type SeriesStep,
} from "../src/lib/shabnamPacing.js";
import { sendAssistantReply } from "../src/telegram/assistantDelivery.js";
import { splitHumanMessages } from "../src/telegram/assistantReply.js";
import { considerLiveChime, resetLiveStreaksForTests } from "../src/telegram/assistantGroupLive.js";
import { assistantTurnSlotsForTests, ASSISTANT_CONCURRENT_TURNS, runInAssistantLane } from "../src/telegram/assistantBot.js";
import { claimsUnperformedAction } from "../src/lib/shabnamLife/publishGuards.js";
import { __resetShutdownStateForTests, beginShutdown } from "../src/lib/shutdownState.js";
import { groupQuietPlugin } from "../src/ai/assistant/tools/groupQuietTool.js";
import type { AssistantActor } from "../src/ai/assistant/actor.js";

// Независимое ревью ветки fix/shabnam-life-fixes-30-11 (30.11.2026): пробы ревью (probe.mts, probe2.mts) и находки
// B2, «стоп» посреди серии, сон в общем слоте, перемешивание серий, тире в диапазонах — живыми функциями, с настоящими
// очередями и таймерами, а не заглушками модуля темпа. B1 (реакция держит очередь группы) — в
// shabnam-pacing-queue.unit.test.ts на настоящем адаптере группы.

vi.mock("../src/ai/geminiClient.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../src/ai/geminiClient.js")>()),
  callGemini: vi.fn(),
}));
vi.mock("../src/telegram/api.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../src/telegram/api.js")>()),
  sendHtmlMessage: vi.fn(async () => ({ message_id: 1 })),
  sendMessage: vi.fn(async () => ({ message_id: 1 })),
  sendChatAction: vi.fn(async () => undefined),
  setMessageReaction: vi.fn(async () => "sent"),
}));

const html = vi.mocked(tg.sendHtmlMessage);
const callGemini = vi.mocked(gemini.callGemini);
const unique = randomInt(100_000, 900_000);
// Своя группа на каждый тест: брошенная упавшим тестом серия не держит очередь соседнего.
let groupChat = "";
let groupSeq = 0;
const usedChats: string[] = [];
let agentId = "";
let settingsBefore: Record<string, unknown> | null = null;
const sentTexts = () => html.mock.calls.map((c) => String(c[1]));

/** Сон, который отпускает тест вручную: пауза серии «висит», пока тест не скажет. */
function heldSleep() {
  const waiting: Array<() => void> = [];
  let calls = 0;
  let open = false;
  // «Печатает…» длиннее 4 с — несколько снов подряд: после releaseAll остальные проходят сразу.
  const sleep = (_ms: number) => new Promise<void>((resolve) => { calls += 1; if (open) resolve(); else waiting.push(resolve); });
  return { sleep, calls: () => calls, releaseAll: () => { open = true; while (waiting.length) waiting.shift()!(); } };
}
const tick = () => new Promise<void>((resolve) => setImmediate(resolve));
/** Дождаться условия настоящим временем (серия ходит в базу за тишиной группы). */
async function until(cond: () => boolean, ms = 5_000): Promise<void> {
  const end = Date.now() + ms;
  while (!cond() && Date.now() < end) await new Promise((resolve) => setTimeout(resolve, 5));
}

beforeAll(async () => {
  agentId = (await prisma.agent.create({ data: { fullName: "Темп Ревью", phone: `+992972${unique}` } })).id;
  settingsBefore = await prisma.settings.findUnique({ where: { id: "singleton" }, select: {
    shabnamGroupLiveEnabled: true, shabnamGroupLiveShadowEnabled: true, shabnamGroupUnaddressedEnabled: true, shabnamGroupQuietSmartEnabled: true, shabnamHumanPacingEnabled: true,
  } });
  await prisma.settings.upsert({ where: { id: "singleton" }, create: { id: "singleton" }, update: {} });
});
beforeEach(async () => {
  html.mockClear();
  callGemini.mockReset();
  resetPacingForTests();
  resetLiveStreaksForTests();
  groupChat = String(-960_000_000 - unique * 10 - ++groupSeq);
  usedChats.push(groupChat);
  await prisma.assistantTelegramGroup.deleteMany({ where: { chatId: groupChat } });
  await prisma.assistantTelegramGroup.create({ data: { chatId: groupChat, registeredByAgentId: agentId, contextEnabledAt: new Date() } });
});
afterEach(() => { vi.useRealTimers(); resetPacingForTests(); });
afterAll(async () => {
  if (settingsBefore) await prisma.settings.update({ where: { id: "singleton" }, data: settingsBefore });
  await prisma.assistantTelegramGroup.deleteMany({ where: { chatId: { in: usedChats } } });
  await prisma.agent.delete({ where: { id: agentId } }).catch(() => undefined);
});

const para = (n: number) => Array.from({ length: 6 }, (_, i) => `Мысль ${n}.${i + 1}: это довольно длинное живое предложение без списков и ссылок, чтобы показать, как режется текст`).join(". ") + ".";
const PROBE2 = [para(1), para(2), para(3)].join("\n|||\n");

describe("B2: длинный ответ не теряет хвост", () => {
  it("проба ревью: три абзаца живой речи — не больше шести кусков и ни одна мысль не потеряна", () => {
    const pieces = splitLiveSpeechAll(splitHumanMessages(PROBE2));
    expect(pieces.length).toBeLessThanOrEqual(6);
    const joined = pieces.join(" ");
    for (let n = 1; n <= 3; n++) for (let i = 1; i <= 6; i++) expect(joined).toContain(`Мысль ${n}.${i}:`);
  });
  it("частей больше, чем мест: хвост склеивается в последний кусок, ничего не выброшено", () => {
    const many = Array.from({ length: 9 }, (_, i) => `Часть ${i + 1}.`);
    const pieces = splitLiveSpeechAll(many, 6);
    expect(pieces).toHaveLength(6);
    expect(pieces[5]).toBe("Часть 6.\n\nЧасть 7.\n\nЧасть 8.\n\nЧасть 9.");
  });
  it("та же проба через настоящую дверь доставки: все мысли дошли до Telegram", async () => {
    await sendAssistantReply(groupChat, PROBE2, { scope: "group", written: [], pacing: DEFAULT_PACING, pacingRand: () => 0, pacingSleep: async () => {} });
    expect(html.mock.calls.length).toBeGreaterThan(1);
    expect(html.mock.calls.length).toBeLessThanOrEqual(6);
    const all = sentTexts().join(" ");
    for (let n = 1; n <= 3; n++) for (let i = 1; i <= 6; i++) expect(all).toContain(`Мысль ${n}.${i}:`);
  });
});

describe("нарезка: пробы ревью", () => {
  const RANGES = "Есть хороший вариант в Сино, ОБ-1234, три комнаты, ремонт свежий, цена 85 000–90 000 $, торг возможен. Хозяин просит 2–3 дня на ответ, но показ можно сделать уже завтра после обеда, если клиенту удобно. Ещё есть похожий вариант ОБ-1250 на Шохмансуре, там чуть дешевле и этаж 5–6, но без мебели, это надо уточнить у хозяина.";
  it("диапазоны цен, дней и этажей остаются диапазонами; словесное тире — запятая", () => {
    const joined = splitLiveSpeech(RANGES).join(" ");
    expect(joined).toContain("85 000–90 000 $");
    expect(joined).toContain("2–3 дня");
    expect(joined).toContain("этаж 5–6");
    expect(joined).not.toMatch(/85 000, 90 000|2, 3 дня|5, 6,/u);
    expect(tidyPart("Потрудились — молодцы")).toBe("Потрудились, молодцы");
    expect(tidyPart("Цена 85 000 — 90 000 $")).toBe("Цена 85 000–90 000 $");
  });
  it("жирный через границу предложений не режется (иначе голые звёздочки и разорванный тег)", () => {
    const md = "**Важно: завтра в десять собрание всей команды в офисе на Рудаки, просьба не опаздывать и взять с собой ноутбуки. Будем разбирать новые объекты и планы на декабрь, а также поговорим о бонусах за ноябрь.** Кто не сможет прийти, напишите заранее руководителю, чтобы он знал.";
    expect(splitLiveSpeech(md)).toEqual([md]);
    const tag = md.replace(/^\*\*/u, "<b>").replace(/\.\*\*/u, ".</b>");
    expect(splitLiveSpeech(tag)).toEqual([tag]);
    // Жирное внутри одного предложения нарезке не мешает.
    const inside = "**Напоминание для всех:** завтра собрание в десять, просьба не опаздывать, будем разбирать новые объекты. Кто не сможет, напишите руководителю заранее. Ещё раз спасибо за ноябрь, вы молодцы, продажи выросли, и это видно по каждому из вас. Давайте так же и в декабре.";
    expect(splitLiveSpeech(inside).length).toBeGreaterThan(1);
  });
  it("очень длинное предложение режется по запятой, а не посреди фразы («…а если не»)", () => {
    const long = "Клиент Фарход очень хочет посмотреть квартиру сегодня вечером и просил передать, что его номер для связи остался прежним и он ждёт звонка от агента сразу после шести вечера, а если не получится сегодня, то завтра утром до десяти он тоже свободен и готов подъехать в любой район города без проблем, лишь бы квартира была с ремонтом и мебелью и не дороже 700 $ в месяц, с залогом за один месяц.";
    const parts = splitLiveSpeech(long);
    expect(parts.length).toBeGreaterThan(1);
    for (const part of parts.slice(0, -1)) expect(part).toMatch(/,$/u);
    expect(parts.some((p) => /а если не$/u.test(p))).toBe(false);
  });
  it("длинное предложение без запятых не режется между разрядами числа («в 1 | 250 000 сомони»)", () => {
    const longNum = "Хозяин готов уступить и отдать квартиру на Сино с хорошим ремонтом и всей мебелью и техникой за итоговую цену в 1 250 000 сомони если клиент внесёт задаток до конца этой недели и подпишет договор у нотариуса в понедельник утром без дополнительных условий и отсрочек по оплате остатка суммы";
    // Проба ревью (probe3.mts): разрез сдвигается вступлением разной длины — перебираем, где он ляжет на число.
    for (let pad = 0; pad < 60; pad += 3) {
      const parts = splitLiveSpeech(`Слушайте ${"очень ".repeat(pad / 3)}${longNum}`);
      expect(parts.length).toBeGreaterThan(1);
      expect(parts.join(" ")).toContain("1 250 000 сомони");
      for (const [i, part] of parts.slice(0, -1).entries()) {
        expect(/\p{N}$/u.test(part.trim()) && /^\p{N}/u.test(parts[i + 1]!.trim()), `pad=${pad}`).toBe(false);
      }
    }
  });
  it("ссылка-карточка `[ОБ-5](/properties/…)` в живом тексте — структура: ответ не режется", () => {
    const text = `Посмотрите [ОБ-5](/properties/abc), ${"очень светлая квартира с хорошим ремонтом и видом на парк, хозяин готов к торгу. ".repeat(4)}`;
    expect(splitLiveSpeech(text)).toEqual([text]);
  });
});

describe("«стоп» и «помолчи» обрывают начатую серию на каждом шаге", () => {
  const steps = (log: string[]): Array<SeriesStep<void>> => ["первое", "второе", "третье"].map((t) => ({ kind: "text" as const, chars: 50, send: async () => { log.push(t); } }));

  it("серия на двери: «стоп» во время паузы — следующие куски не уходят", async () => {
    const log: string[] = [];
    const held = heldSleep();
    const run = runPacedSeries(steps(log), { chatId: groupChat, cfg: DEFAULT_PACING, sleep: held.sleep, rand: () => 0 });
    await until(() => held.calls() > 0);
    expect(log).toEqual(["первое"]);
    stopPacedSeries(groupChat);
    held.releaseAll();
    await run;
    expect(log).toEqual(["первое"]);
    expect(held.calls()).toBe(1);
  });

  it("тишина, записанная в базу другим процессом посреди серии, тоже обрывает её", async () => {
    const log: string[] = [];
    const held = heldSleep();
    const run = runPacedSeries(steps(log), { chatId: groupChat, cfg: DEFAULT_PACING, sleep: held.sleep, rand: () => 0 });
    await until(() => held.calls() > 0);
    await prisma.assistantTelegramGroup.update({ where: { chatId: groupChat }, data: { proactiveMutedUntil: new Date(Date.now() + 30 * 60_000) } });
    held.releaseAll();
    await run;
    expect(log).toEqual(["первое"]);
  });

  // Второе ревью 30.11.2026: рабочий ответ человеку не обрезается молча — остаток уходит сразу, без пауз.
  it("рабочий ответ кусками: «стоп» после первого куска — остаток уходит сразу, без новых пауз, ни одна мысль не потеряна", async () => {
    const held = heldSleep();
    const done = sendAssistantReply(groupChat, PROBE2, { scope: "group", written: [], pacing: DEFAULT_PACING, pacingRand: () => 0, pacingSleep: held.sleep });
    await until(() => held.calls() > 0);
    expect(html).toHaveBeenCalledTimes(1);
    const sleptBeforeStop = held.calls();
    stopPacedSeries(groupChat);
    held.releaseAll();
    expect(await done).toBe(true);
    expect(html.mock.calls.length).toBeGreaterThan(1);
    // Дотягивается только начатая пауза (не длиннее 9 с — до трёх снов по 4 с), новых пауз нет.
    expect(held.calls()).toBeLessThanOrEqual(sleptBeforeStop + 2);
    const all = sentTexts().join(" ");
    for (let n = 1; n <= 3; n++) for (let i = 1; i <= 6; i++) expect(all).toContain(`Мысль ${n}.${i}:`);
  });

  it("болтовня живой беседы (dropOnStop): «стоп» после первого куска — остальные не уходят", async () => {
    const held = heldSleep();
    const done = sendAssistantReply(groupChat, PROBE2, { scope: "group", written: [], dropOnStop: true, pacing: DEFAULT_PACING, pacingRand: () => 0, pacingSleep: held.sleep });
    await until(() => held.calls() > 0);
    expect(html).toHaveBeenCalledTimes(1);
    stopPacedSeries(groupChat);
    held.releaseAll();
    expect(await done).toBe(true);
    expect(html).toHaveBeenCalledTimes(1);
  });

  it("живая беседа: «помолчи» понято моделью — серия в группе обрывается, подтверждение уходит СРАЗУ, мимо очереди серий (M11)", async () => {
    await prisma.settings.update({ where: { id: "singleton" }, data: { shabnamGroupLiveEnabled: true, shabnamGroupLiveShadowEnabled: false, shabnamGroupUnaddressedEnabled: true, shabnamGroupQuietSmartEnabled: true } });
    // Чужая серия держит очередь чата (пауза «печатает…» 2–9 с).
    const log: string[] = [];
    const held = heldSleep();
    const series = runPacedSeries(steps(log), { chatId: groupChat, cfg: DEFAULT_PACING, sleep: held.sleep, rand: () => 0 });
    await until(() => held.calls() > 0);
    expect(log).toEqual(["первое"]);
    // Ждущая реакция в этой группе: тишина по базе её не видит — снимает только stopPacedSeries (N21).
    const reacted = vi.fn(async () => "sent" as const);
    expect(await reactPaced(groupChat, 55, "👍", { cfg: DEFAULT_PACING, send: reacted })).toBe("scheduled");
    callGemini.mockResolvedValue({ quiet: true, quietMinutes: 20 });
    const deliver = vi.fn((reply: string, opts?: { urgent?: boolean }) => sendAssistantReply(groupChat, reply, {
      scope: "group", mode: "text", written: [], urgent: opts?.urgent, pacing: DEFAULT_PACING, pacingSleep: held.sleep,
    }));
    const outcome = await Promise.race([
      considerLiveChime({ chatId: groupChat, messageId: 7, text: "Шабнам, хватит уже, помолчите", fromTelegramId: 970_000_000 + unique, isBot: false, isForwarded: false, senderIsChat: false }, deliver),
      new Promise<"blocked">((resolve) => setTimeout(() => resolve("blocked"), 2_000)),
    ]);
    expect(outcome).toMatchObject({ kind: "quiet" });
    expect(deliver).toHaveBeenCalledWith(expect.any(String), { urgent: true });
    expect(html).toHaveBeenCalledTimes(1); // подтверждение ушло, пока чужая серия ещё «печатает»
    expect(pendingReactionCount()).toBe(0);
    held.releaseAll();
    await series;
    expect(log).toEqual(["первое"]);
  });
});

describe("серии двух людей в одной группе не перемешиваются", () => {
  it("второй ответ ждёт, пока первый уйдёт целиком; срочное идёт без очереди", async () => {
    const words = ["утром", "днём", "вечером", "ночью"];
    const A = words.map((w) => `Первая мысль про показ ${w}: клиент подтвердил время и ждёт агента у подъезда, всё спокойно.`).join(" ");
    const B = words.map((w) => `Вторая мысль про задаток ${w}: хозяин согласен подождать до пятницы, но просит расписку.`).join(" ");
    const sleep = () => new Promise<void>((resolve) => setImmediate(resolve));
    const base = { scope: "group" as const, written: [] as string[], pacing: DEFAULT_PACING, pacingRand: () => 0, pacingSleep: sleep };
    await Promise.all([sendAssistantReply(groupChat, A, base), sendAssistantReply(groupChat, B, base)]);
    const who = sentTexts().map((t) => (t.includes("Первая мысль") ? "A" : "B"));
    expect(who.filter((w) => w === "A").length).toBeGreaterThan(1);
    expect(who.filter((w) => w === "B").length).toBeGreaterThan(1);
    // Кто первый — неважно; важно, что смена говорящего одна: A A A B B B, а не A B A B.
    expect(who.filter((w, i) => i > 0 && w !== who[i - 1]).length).toBe(1);
  });
  it("очередь серии чата не вечна: зависшая серия держит следующую не дольше потолка", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    await enterChatSeries("pv-hang"); // никогда не отпускается
    let entered = false;
    void enterChatSeries("pv-hang").then(() => { entered = true; });
    await vi.advanceTimersByTimeAsync(119_000);
    expect(entered).toBe(false);
    await vi.advanceTimersByTimeAsync(1_500);
    expect(entered).toBe(true);
  });
});

describe("сон не держит общий слот помощницы", () => {
  it("пауза серии отдаёт слот и забирает его обратно", async () => {
    const events: string[] = [];
    const slot = { release: () => { events.push("release"); }, reacquire: async () => { events.push("reacquire"); } };
    const log: string[] = [];
    await runWithPacingYield(slot, () => runPacedSeries(
      [{ kind: "text", chars: 10, send: async () => { log.push("1"); } }, { kind: "text", send: async () => { log.push("2"); } }],
      { chatId: "pv-slot", cfg: DEFAULT_PACING, rand: () => 0, sleep: async () => { events.push("sleep"); } },
    ));
    expect(log).toEqual(["1", "2"]);
    expect(events).toEqual(["release", "sleep", "reacquire"]);
  });
  it("настоящие очереди: восемь ходов в паузе «печатает…» не мешают девятому начаться", async () => {
    const held = heldSleep();
    const lanes = Array.from({ length: ASSISTANT_CONCURRENT_TURNS }, (_, i) => runInAssistantLane(`review-slot-${unique}-${i}`, () => runPacedSeries(
      [{ kind: "text", chars: 10, send: async () => undefined }, { kind: "text", send: async () => undefined }],
      { chatId: `pv-${unique}-${i}`, cfg: DEFAULT_PACING, rand: () => 0, sleep: held.sleep },
    ), async () => undefined));
    await until(() => held.calls() >= ASSISTANT_CONCURRENT_TURNS);
    expect(held.calls()).toBe(ASSISTANT_CONCURRENT_TURNS);
    let ninth = false;
    const nine = runInAssistantLane(`review-slot-${unique}-9`, async () => { ninth = true; }, async () => undefined);
    await until(() => ninth, 1_000);
    expect(ninth).toBe(true); // раньше девятый ждал, пока восемь «спят» в своих слотах
    held.releaseAll();
    await Promise.all([...lanes, nine]);
    expect(assistantTurnSlotsForTests()).toEqual({ running: 0, waiting: 0 });
  });
});

describe("боевой режим: темп из настроек, без параметров (ревью 30.11.2026, п. 5)", () => {
  it("ответ мозга в группе режется сам и идёт с паузами «печатает…» настоящим временем", async () => {
    const saved = globalThis.__rhPacingSleep;
    globalThis.__rhPacingSleep = undefined;
    const pacingBefore = await prisma.settings.findUnique({ where: { id: "singleton" }, select: {
      shabnamPacingPauseMinSec: true, shabnamPacingPauseMaxSec: true, shabnamPacingPauseCapSec: true,
    } });
    // Самые короткие паузы, какие позволяют настройки (пол 1 с), чтобы тест шёл секунды, а не минуту.
    await prisma.settings.update({ where: { id: "singleton" }, data: {
      shabnamHumanPacingEnabled: true, shabnamPacingPauseMinSec: 1, shabnamPacingPauseMaxSec: 1, shabnamPacingPauseCapSec: 1,
    } });
    try {
      const text = ["утром", "днём", "вечером", "ночью"].map((w) => `Мысль про показ ${w}: клиент подтвердил время и ждёт агента у подъезда, всё спокойно.`).join(" ");
      const started = Date.now();
      expect(await sendAssistantReply(groupChat, text, { scope: "group", mode: "text", written: [] })).toBe(true);
      const pieces = html.mock.calls.length;
      expect(pieces).toBeGreaterThan(1);
      expect(Date.now() - started).toBeGreaterThanOrEqual((pieces - 1) * 1_000 - 50);
      expect(sentTexts().join(" ")).toContain("ночью");
      expect(vi.mocked(tg.sendChatAction)).toHaveBeenCalled();
    } finally {
      globalThis.__rhPacingSleep = saved;
      if (pacingBefore) await prisma.settings.update({ where: { id: "singleton" }, data: pacingBefore });
    }
  });
});

describe("ложное «отправила» о коллеге", () => {
  it("«Кстати, Ноза уже отправила…» — о другом человеке, не её слова; «Я уже отправила» — её", () => {
    expect(claimsUnperformedAction("Кстати, Ноза уже отправила всем урок")).toBeNull();
    expect(claimsUnperformedAction("Ноза сегодня тоже сделала три показа")).toBeNull();
    expect(claimsUnperformedAction("Я уже отправила")).toBe("отправила");
    expect(claimsUnperformedAction("Кстати, уже отправила всем урок")).toBe("отправила");
    expect(claimsUnperformedAction("Утром отправила отчёт")).toBe("отправила");
  });
});

// Второе ревью 30.11.2026: выкат посреди серии. Ответ отмечается обработанным только после доставки, остановка
// ждёт фон 2,5 с, серия идёт до ~45 с — недосланный ход пришёл бы снова с повтором первых кусков.
describe("остановка процесса посреди серии: паузы не спим, остаток уходит сразу", () => {
  afterEach(() => { __resetShutdownStateForTests(); });
  it("серия на двери: после beginShutdown ни одной паузы, все шаги ушли", async () => {
    const log: string[] = [];
    const sleep = vi.fn(async () => {});
    beginShutdown();
    await runPacedSeries(["раз", "два", "три"].map((t) => ({ kind: "text" as const, chars: 80, send: async () => { log.push(t); } })),
      { chatId: groupChat, cfg: DEFAULT_PACING, sleep, rand: () => 1, firstDelayMs: [2_000, 4_000] });
    expect(log).toEqual(["раз", "два", "три"]);
    expect(sleep).not.toHaveBeenCalled();
  });
  it("ответ мозга кусками: остановка во время паузы — остальные куски без новых пауз", async () => {
    const held = heldSleep();
    const done = sendAssistantReply(groupChat, PROBE2, { scope: "group", written: [], pacing: DEFAULT_PACING, pacingRand: () => 0, pacingSleep: held.sleep });
    await until(() => held.calls() > 0);
    const slept = held.calls();
    beginShutdown();
    held.releaseAll();
    expect(await done).toBe(true);
    expect(held.calls()).toBe(slept);
    const all = sentTexts().join(" ");
    for (let n = 1; n <= 3; n++) for (let i = 1; i <= 6; i++) expect(all).toContain(`Мысль ${n}.${i}:`);
  });
  it("настоящий сон паузы обрывается остановкой (без подмены сна)", async () => {
    const saved = globalThis.__rhPacingSleep;
    globalThis.__rhPacingSleep = undefined;
    try {
      const started = Date.now();
      const nap = pacingSleep(30_000);
      setTimeout(() => beginShutdown(), 50);
      await nap;
      expect(Date.now() - started).toBeLessThan(2_000);
    } finally {
      globalThis.__rhPacingSleep = saved;
    }
  });
});

// Второе ревью 30.11.2026, N19: «помолчи» инструментом модели (set_group_quiet) обрывает серию и снимает ждущие реакции
// в этом процессе сразу, а не только записью в базу (ждущую реакцию тишина по базе не видит).
describe("set_group_quiet: тишина обрывает начатое в этом процессе", () => {
  const actorFor = async (): Promise<AssistantActor> => {
    const group = await prisma.assistantTelegramGroup.findUniqueOrThrow({ where: { chatId: groupChat }, select: { createdAt: true } });
    return {
      id: agentId, role: "DIRECTOR", surface: "telegram-group", canViewAllClients: true, canViewPhone: false, canViewReports: true,
      canViewFinance: false, canViewAllDeals: true, canAssignClients: false, canEditForeignProperties: false, canModerate: false,
      canRequestChange: false, groupChat: { chatId: groupChat, registeredAt: group.createdAt.getTime() },
    } as AssistantActor;
  };
  it("тишина на 30 минут: ждущая реакция снята, серия дальше не идёт", async () => {
    const reacted = vi.fn(async () => "sent" as const);
    expect(await reactPaced(groupChat, 56, "👍", { cfg: DEFAULT_PACING, send: reacted })).toBe("scheduled");
    const log: string[] = [];
    const held = heldSleep();
    const series = runPacedSeries(["первое", "второе"].map((t) => ({ kind: "text" as const, chars: 50, send: async () => { log.push(t); } })),
      { chatId: groupChat, cfg: DEFAULT_PACING, sleep: held.sleep, rand: () => 0 });
    await until(() => held.calls() > 0);
    expect(await groupQuietPlugin.run({ minutes: 30 }, { actor: await actorFor() })).toMatchObject({ quiet: true });
    expect(pendingReactionCount()).toBe(0);
    held.releaseAll();
    await series;
    expect(log).toEqual(["первое"]);
    expect(reacted).not.toHaveBeenCalled();
  });
  it("«снова отвечай» (minutes = 0) ждущую реакцию не трогает", async () => {
    expect(await reactPaced(groupChat, 57, "👍", { cfg: DEFAULT_PACING, send: vi.fn(async () => "sent" as const) })).toBe("scheduled");
    expect(await groupQuietPlugin.run({ minutes: 0 }, { actor: await actorFor() })).toMatchObject({ quiet: false });
    expect(pendingReactionCount()).toBe(1);
  });
});
