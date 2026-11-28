import { describe, expect, it } from "vitest";
import { assistantNameAddress, looksLikeFollowUpToAssistant } from "../src/telegram/assistantName.js";
import { unaddressedLessonRequest } from "../src/telegram/assistantGroupParticipation.js";
import { assistantGroupFixture as fixture } from "./helpers/assistantGroupFixture.js";

/**
 * ЖАЛОБА ВЛАДЕЛЬЦА 28.11.2026 («сто раз»): Шабнам в рабочей группе молчит, даже когда её зовут по имени, и отвечает
 * только после /ai. Прод-группа, сообщение 1091 от привязанного сотрудника — первая строка корпуса ниже, дословно.
 * Корпус — реальные формы из групп: имя в начале без знака, со знаком, в конце, ласково, по-таджикски, голосом,
 * в подписи к фото; и рассказ о ней в третьем лице, где она должна только слушать.
 */
const ADDRESS = [
  "Шабнам уроки отправишь где сказано про то как выбираются обложки",
  "Шабнам, уроки отправишь?",
  "Шабнам: какой статус ОБ-123",
  "Шабнамчун хонахои заминира ёб",
  "Шабнам ҷон, ин чӣ?",
  "Шабнам, ин чӣ?",
  "Скажи, Шабнам, где ролик",
  "Как выбираются обложки Шабнам?",
  "Где ролик, Шабнам?",
  "Спасибо Шабнам",
  "а ты Шабнам знаешь где ключи",
  "Ассалом Шабнам ин хона чанд пул",
  "Можно урок 10 отправить, Шабнам",
  "Шабнам пришли фото",
  "Кто такая Шабнам?",
];
const MENTION = [
  "Бедная Шабнам столько старается",
  "Шабнам завтра придёт",
  "А Шабнам завтра придёт?",
  "Наша Шабнам, найди документ",
  "я спросила у Шабнам вчера",
  "вчера Шабнам сказала",
  "Позвони Шабнам",
  "Я уже написал Шабнам.",
  "Коллеги, Шабнам теперь умеет присылать уроки",
  "Шабнам гуфт, ки меояд",
  "Ребята, вы видели, что Шабнам сделала?",
  "ба Шабнамҷон гуфтам",
  "Шабнамро пайваст кунед",
  "Мушовир чун омад",
];

describe("имя Шабнам в любом месте фразы (28.11.2026)", () => {
  it.each(ADDRESS)("обращение: %s", (text) => {
    expect(assistantNameAddress(text)).toMatchObject({ kind: "address" });
  });
  it.each(MENTION)("о ней, а не к ней (слушает): %s", (text) => {
    expect(assistantNameAddress(text)).toEqual({ kind: "mention" });
  });
  it.each(["привет всем", "Шабнамчик, привет", "Мадина, найди объект"])("имени нет: %s", (text) => {
    expect(assistantNameAddress(text)).toBeNull();
  });

  it("сообщение 1091 уходит модели, просьба без имени", async () => {
    const f = fixture();
    expect(await f.send(ADDRESS[0])).toBe(true);
    expect(f.run).toHaveBeenCalledOnce();
    expect(f.run.mock.calls[0]?.[0]).toEqual([
      { role: "user", content: "уроки отправишь где сказано про то как выбираются обложки" },
    ]);
  });

  it.each(ADDRESS.slice(1))("привязанному отвечает: %s", async (text) => {
    const f = fixture();
    expect(await f.send(text)).toBe(true);
    expect(f.run.mock.calls.length + f.plain.mock.calls.length + f.html.mock.calls.length + f.reaction.mock.calls.length).toBeGreaterThan(0);
  });

  it("имя в середине вырезается из просьбы вместе со знаками", () => {
    const f = fixture();
    expect(f.adapter.addressedToBot(f.message("Где ролик, Шабнам?"), "fixture_bot")).toEqual({ addressed: true, text: "Где ролик?" });
    expect(f.adapter.addressedToBot(f.message("Скажи, Шабнам, где ролик"), "fixture_bot")).toEqual({ addressed: true, text: "Скажи где ролик" });
  });

  it("рассказ о ней: модели нет, живая беседа слышит, что о ней сказали", async () => {
    const f = fixture();
    expect(await f.send("Бедная Шабнам столько старается")).toBe(false);
    expect(f.run).not.toHaveBeenCalled();
    expect(f.liveChime).toHaveBeenCalledOnce();
    expect(f.liveChime.mock.calls[0]?.[0]).toMatchObject({ mentionedAssistant: true });
  });

  it("рубильник выключен — прежнее правило: 1091 не обращение", () => {
    const f = fixture();
    expect(f.adapter.addressedToBot(f.message(ADDRESS[0]), "fixture_bot", { byName: false }).addressed).toBe(false);
    expect(f.adapter.addressedToBot(f.message("Шабнам, найди"), "fixture_bot", { byName: false }).addressed).toBe(true);
  });

  it("непривязанному по имени — та же дверь короткой подсказки (#474), модели нет", async () => {
    const f = fixture();
    f.setLinked(false);
    expect(await f.send("Где ролик, Шабнам?")).toBe(true);
    expect(f.offer).toHaveBeenCalledExactlyOnceWith(expect.anything(), "addressed");
    expect(f.run).not.toHaveBeenCalled();
  });
});

describe("продолжение разговора без имени (сообщение 1095)", () => {
  it("тот же человек после обращения: «Можно урок 10 отправить. И вообще расскажи…» уходит модели", async () => {
    const f = fixture();
    await f.send(ADDRESS[0]);
    expect(await f.send("Можно урок 10 отправить. И вообще расскажи ещё как выбирается автоматически", { message_id: 11 })).toBe(true);
    expect(f.run).toHaveBeenCalledTimes(2);
  });
  it.each(["поставь чайник", "Мадина, расскажи как прошёл показ", "у клиента день рождения"])("болтовня в окне мимо: %s", (text) => {
    expect(looksLikeFollowUpToAssistant(text)).toBe(false);
  });
  it.each(["Можно урок 10 отправить", "расскажи ещё", "а можешь голосом?", "Дарси 5-ро фирист"])("продолжение к ней: %s", (text) => {
    expect(looksLikeFollowUpToAssistant(text)).toBe(true);
  });
  it("ответ на сообщение другого человека в окне — их разговор", async () => {
    const f = fixture();
    await f.send(ADDRESS[0]);
    f.run.mockClear();
    await f.send("расскажи как прошёл показ", { message_id: 11, reply_to_message: { chat: { id: -100 }, from: { id: 5, is_bot: false } } as never });
    expect(f.run).not.toHaveBeenCalled();
  });
  it.each([
    ["Можно урок 10 отправить", true], ["Где урок про обложки?", true], ["Дарси 3 куҷо?", true],
    ["У сына сегодня урок", false], ["Мадина, урок отправь", false],
  ] as const)("урок без имени: %s → %s", (text, expected) => {
    expect(unaddressedLessonRequest(text)).toBe(expected);
  });
});

describe("голосовое и фото с именем", () => {
  it("голосовое с именем в конце — обращение", async () => {
    const f = fixture();
    f.media.mockResolvedValue({ extraction: { transcript: "Как выбираются обложки, Шабнам?" } });
    expect(await f.send("", { voice: { file_id: "v", duration: 9 } })).toBe(true);
    expect(f.run).toHaveBeenCalledOnce();
  });

  it("голосовое с именем доходит и когда группа попросила тишины", async () => {
    const f = fixture();
    await f.send("Шабнам, помолчи");
    f.plain.mockClear();
    f.media.mockResolvedValue({ extraction: { transcript: "Шабнам уроки отправишь" } });
    expect(await f.send("", { voice: { file_id: "v", duration: 9 }, message_id: 11 })).toBe(true);
    expect(f.run).toHaveBeenCalledOnce();
    // Без имени в тишине — молчит, хотя расшифровка была.
    f.media.mockResolvedValue({ extraction: { transcript: "Какие варианты есть в Сино?" } });
    expect(await f.send("", { voice: { file_id: "v2", duration: 9 }, message_id: 12 })).toBe(false);
    expect(f.run).toHaveBeenCalledOnce();
  });

  it("«Шабнам, помолчи» голосом — включает тишину, а не теряется", async () => {
    const f = fixture();
    f.media.mockResolvedValue({ extraction: { transcript: "Шабнам, помолчи" } });
    expect(await f.send("", { voice: { file_id: "v", duration: 5 } })).toBe(true);
    expect(f.plain).toHaveBeenCalledWith("-100", "Хорошо. Полчаса отвечаю только на прямые обращения.", 10);
  });

  it("фото с подписью «Шабнам» — смотрит фото, а не «Слушаю»", async () => {
    const f = fixture();
    f.media.mockResolvedValue({ text: "Извлечено из файла: кухня, ремонт", extraction: { transcript: "", readableText: "", visualDescription: "кухня" } } as never);
    expect(await f.send("", { text: undefined, caption: "Шабнам", photo: [{ file_id: "p", width: 1, height: 1 }] } as never)).toBe(true);
    expect(f.plain).not.toHaveBeenCalledWith("-100", "Слушаю. Что нужно сделать?", 10);
    expect(f.run).toHaveBeenCalledOnce();
    expect(JSON.stringify(f.run.mock.calls[0]?.[0])).toContain("кухня, ремонт");
  });

  it("видео с именем без слов — честный короткий ответ, а не тишина", async () => {
    const f = fixture();
    expect(await f.send("", { text: undefined, caption: "Шабнам", video: { file_id: "v" } } as never)).toBe(true);
    expect(f.plain).toHaveBeenCalledWith("-100", "Видео пока смотреть не умею. Напишите словами, что нужно, и помогу.", 10);
    expect(f.run).not.toHaveBeenCalled();
  });
});
