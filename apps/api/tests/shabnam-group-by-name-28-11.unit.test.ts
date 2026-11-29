import { describe, expect, it } from "vitest";
import { assistantNameAddress, looksLikeFollowUpToAssistant } from "../src/telegram/assistantName.js";
import { unaddressedLessonRequest } from "../src/telegram/assistantGroupParticipation.js";
import { assistantGroupFixture as fixture } from "./helpers/assistantGroupFixture.js";

/**
 * ЖАЛОБА ВЛАДЕЛЬЦА 28.11.2026 («сто раз»): Шабнам в рабочей группе молчит, даже когда её зовут по имени, и отвечает
 * только после /ai. Прод-группа, сообщение 1091 от привязанного сотрудника — первая строка корпуса, дословно.
 * Три класса (решение владельца 28.11): A — обращение, полный ход; B — о ней говорят, только живая реплика с её
 * рамками; C — не о ней (клиентка Шабнам, «скажи Шабнам», цитата, @ник), тишина и никаких трат.
 */
const A = [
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
  "Шабнам где ролик?",
  "Кто такая Шабнам?",
  // Повторное ревью 28.11.2026: глагол 3-го лица дальше по фразе при рабочем предмете или вопросе «кто/сколько» — к ней.
  "Шабнам сколько стоит ОБ-55",
  "Шабнам кто ведёт ОБ-12?",
  "Шабнам заявка пришла?",
  "Шабнам видео по ОБ-12 скинула?",
  "Шабнам 2 комн в Сино есть?",
];
const B = [
  "Бедная Шабнам столько старается",
  "Шабнам тупит",
  "Шабнам дура",
  "Шабнам правильно ответила?",
  "Шабнам хуб кор мекунад",
  "Шабнам кай меояд?",
  "Шабнам не берёт трубку",
  "Шабнам в отпуске",
  "Шабнам завтра придёт",
  "А Шабнам завтра придёт?",
  "Наша Шабнам, найди документ",
  "я спросила у Шабнам вчера",
  "вчера Шабнам сказала",
  "Я уже написал Шабнам.",
  "Коллеги, Шабнам теперь умеет присылать уроки",
  "Шабнам гуфт, ки меояд",
  "Ребята, вы видели, что Шабнам сделала?",
  "Мадина, Шабнам где?",
  "ба Шабнамҷон гуфтам",
  "Шабнамро пайваст кунед",
  "вы как думаете, Шабнам правильно ответила?",
];
const C = [
  "Мадина, скажи Шабнам что показ перенесли",
  "передай спасибо Шабнам",
  "Покажите Шабнам объект",
  "Позвони Шабнам",
  "звонила клиентка Шабнам",
  "Клиент пишет: «Шабнам, где ключи?»",
  "Я Шабнам, помощница из Royal Home",
  "@shabnam_bot привет",
  "Сайт https://shabnam.tj открыли?",
  "Мушовир чун омад",
  // Заметка о клиентке с этим именем: телефон или «2 комн», «400к» сразу после имени.
  "Шабнам 93 123 45 67 ищет двушку",
  "Шабнам Сино 2 комн 400к",
];

describe("имя Шабнам: три класса (28.11.2026)", () => {
  it.each(A)("A, обращение: %s", (text) => {
    expect(assistantNameAddress(text)).toMatchObject({ kind: "address" });
  });
  it.each(B)("B, о ней (живая реплика): %s", (text) => {
    expect(assistantNameAddress(text)).toEqual({ kind: "mention" });
  });
  it.each(C)("C, не о ней (тишина): %s", (text) => {
    expect(assistantNameAddress(text)).toEqual({ kind: "other" });
  });
  it.each(["привет всем", "Шабнамчик, привет", "Мадина, найди объект"])("имени нет: %s", (text) => {
    expect(assistantNameAddress(text)).toBeNull();
  });

  it("сообщение 1091 уходит модели, просьба без имени", async () => {
    const f = fixture();
    expect(await f.send(A[0])).toBe(true);
    expect(f.run).toHaveBeenCalledOnce();
    expect(f.run.mock.calls[0]?.[0]).toEqual([
      { role: "user", content: "уроки отправишь где сказано про то как выбираются обложки" },
    ]);
  });

  it.each(A.slice(1))("A: привязанному отвечает — %s", async (text) => {
    const f = fixture();
    expect(await f.send(text)).toBe(true);
    expect(f.run.mock.calls.length + f.plain.mock.calls.length + f.html.mock.calls.length + f.reaction.mock.calls.length).toBeGreaterThan(0);
  });

  it("имя в середине вырезается из просьбы вместе со знаками", () => {
    const f = fixture();
    expect(f.adapter.addressedToBot(f.message("Где ролик, Шабнам?"), "fixture_bot")).toEqual({ addressed: true, text: "Где ролик?" });
    expect(f.adapter.addressedToBot(f.message("Скажи, Шабнам, где ролик"), "fixture_bot")).toEqual({ addressed: true, text: "Скажи где ролик" });
  });

  it.each(B.slice(0, 8))("B: модели нет, живая беседа слышит, что о ней сказали — %s", async (text) => {
    const f = fixture();
    expect(await f.send(text)).toBe(false);
    expect(f.run).not.toHaveBeenCalled();
    expect(f.liveChime).toHaveBeenCalledOnce();
    expect(f.liveChime.mock.calls[0]?.[0]).toMatchObject({ mentionedAssistant: true });
  });

  it.each(C.slice(0, 7))("C: ни модели, ни живой реплики — %s", async (text) => {
    const f = fixture();
    expect(await f.send(text)).toBe(false);
    expect(f.run).not.toHaveBeenCalled();
    expect(f.liveChime).not.toHaveBeenCalled();
  });

  it("непривязанному по имени — та же дверь короткой подсказки (#474), модели нет", async () => {
    const f = fixture();
    f.setLinked(false);
    expect(await f.send("Где ролик, Шабнам?")).toBe(true);
    expect(f.offer).toHaveBeenCalledExactlyOnceWith(expect.anything(), "addressed");
    expect(f.run).not.toHaveBeenCalled();
  });
});

describe("рубильник ВЫКЛ — прежнее поведение везде", () => {
  it("1091 не обращение, «Шабнам, найди» обращение", () => {
    const f = fixture();
    expect(f.adapter.addressedToBot(f.message(A[0]), "fixture_bot", { byName: false }).addressed).toBe(false);
    expect(f.adapter.addressedToBot(f.message("Шабнам, найди"), "fixture_bot", { byName: false }).addressed).toBe(true);
  });

  it("в обработчике: 1091, урок без имени и продолжение без имени — молча; голосовое в тишине не расшифровывается", async () => {
    const f = fixture();
    f.setByName(false);
    expect(await f.send(A[0])).toBe(false);
    expect(await f.send("Можно урок 10 отправить?", { message_id: 11 })).toBe(false);
    await f.send("Шабнам, помоги", { message_id: 12 });
    f.run.mockClear();
    expect(await f.send("Можно урок 10 отправить. И вообще расскажи", { message_id: 13 })).toBe(false);
    expect(f.run).not.toHaveBeenCalled();
    await f.send("Шабнам, помолчи", { message_id: 14 });
    f.media.mockClear();
    expect(await f.send("", { voice: { file_id: "v", duration: 9 }, message_id: 15 })).toBe(false);
    expect(f.media).not.toHaveBeenCalled();
  });
});

describe("продолжение разговора без имени (сообщение 1095)", () => {
  it("тот же человек после обращения: «Можно урок 10 отправить. И вообще расскажи…» уходит модели", async () => {
    const f = fixture();
    await f.send(A[0]);
    expect(await f.send("Можно урок 10 отправить. И вообще расскажи ещё как выбирается автоматически", { message_id: 11 })).toBe(true);
    expect(f.run).toHaveBeenCalledTimes(2);
  });
  it.each([
    "поставь чайник", "Мадина, расскажи как прошёл показ", "у клиента день рождения", "Можно уйти пораньше?",
    "Коллеги, расскажите кто завтра дежурит", "Ребята, отправьте отчёт", "Всем покажите новые объекты",
  ])("болтовня и обращение к людям в окне мимо: %s", (text) => {
    expect(looksLikeFollowUpToAssistant(text)).toBe(false);
  });
  it.each(["Можно урок 10 отправить", "расскажи ещё", "а можешь голосом?", "Дарси 5-ро фирист"])("продолжение к ней: %s", (text) => {
    expect(looksLikeFollowUpToAssistant(text)).toBe(true);
  });
  it("ответ на сообщение другого человека в окне — их разговор", async () => {
    const f = fixture();
    await f.send(A[0]);
    f.run.mockClear();
    await f.send("расскажи как прошёл показ", { message_id: 11, reply_to_message: { chat: { id: -100 }, from: { id: 5, is_bot: false } } as never });
    expect(f.run).not.toHaveBeenCalled();
  });
  it.each([
    ["Можно урок 10 отправить", true], ["Где урок про обложки?", true], ["Дарси 3 куҷо?", true], ["Где видеоурок по CRM?", true],
    ["У сына сегодня урок", false], ["У сына завтра урок?", false], ["Есть урок английского?", false], ["Мадина, урок 5 отправь", false],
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

  it("голосовое с именем доходит и когда группа попросила тишины; без имени — молчит", async () => {
    const f = fixture();
    await f.send("Шабнам, помолчи");
    f.plain.mockClear();
    f.media.mockResolvedValue({ extraction: { transcript: "Шабнам уроки отправишь" } });
    expect(await f.send("", { voice: { file_id: "v", duration: 9 }, message_id: 11 })).toBe(true);
    expect(f.run).toHaveBeenCalledOnce();
    f.media.mockResolvedValue({ extraction: { transcript: "Какие варианты есть в Сино?" } });
    expect(await f.send("", { voice: { file_id: "v2", duration: 9 }, message_id: 12 })).toBe(false);
    expect(f.run).toHaveBeenCalledOnce();
  });

  it("выключен «без обращения» — неадресованное голосовое не расшифровывается (прежняя гарантия)", async () => {
    const f = fixture();
    f.setUnaddressed(false);
    expect(await f.send("", { voice: { file_id: "v", duration: 9 } })).toBe(false);
    expect(f.media).not.toHaveBeenCalled();
  });

  it("режим «слушает»: без памяти группы не расшифровывает, с памятью — слушает и отвечает по имени", async () => {
    const f = fixture();
    f.setGroupMode("LISTEN");
    expect(await f.send("", { voice: { file_id: "v", duration: 9 } })).toBe(false);
    expect(f.media).not.toHaveBeenCalled();
    f.setContext(true);
    f.media.mockResolvedValue({ extraction: { transcript: "Шабнам, какой статус ОБ-123?" } });
    expect(await f.send("", { voice: { file_id: "v", duration: 9 }, message_id: 11 })).toBe(true);
    expect(f.media).toHaveBeenCalledOnce();
  });

  it("длинное голосовое (40 минут) расшифровывается, в очереди человека, а не группы", async () => {
    const f = fixture();
    f.media.mockResolvedValue({ extraction: { transcript: "Шабнам, расскажи про обложки" } });
    expect(await f.send("", { voice: { file_id: "v", duration: 40 * 60 } })).toBe(true);
    expect(f.media).toHaveBeenCalledOnce();
    expect(f.run).toHaveBeenCalledOnce();
  });

  it("«Шабнам, помолчи» голосом — включает тишину, а не теряется", async () => {
    const f = fixture();
    f.media.mockResolvedValue({ extraction: { transcript: "Шабнам, помолчи" } });
    expect(await f.send("", { voice: { file_id: "v", duration: 5 } })).toBe(true);
    // «Помолчи по смыслу» (28.11.2026, shabnamGroupQuietSmartEnabled): 15 минут и время в подтверждении.
    expect(f.plain).toHaveBeenCalledWith("-100", expect.stringContaining("Хорошо, поняла. До "), 10);
  });

  it("голосом «Шабнам, помолчи» при ВЫКЛ «помолчи по смыслу» — прежние полчаса", async () => {
    const f = fixture();
    f.setSwitch("shabnamGroupQuietSmartEnabled", false);
    f.media.mockResolvedValue({ extraction: { transcript: "Шабнам, помолчи" } });
    expect(await f.send("", { voice: { file_id: "v", duration: 5 } })).toBe(true);
    expect(f.plain).toHaveBeenCalledWith("-100", "Хорошо. Полчаса отвечаю только на прямые обращения.", 10);
  });

  it("фото с подписью «Шабнам» — смотрит фото в очереди человека, а не «Слушаю»", async () => {
    const f = fixture();
    f.media.mockResolvedValue({ text: "Извлечено из файла: кухня, ремонт", extraction: { transcript: "", readableText: "", visualDescription: "кухня" } } as never);
    expect(await f.send("", { text: undefined, caption: "Шабнам", photo: [{ file_id: "p", width: 1, height: 1 }] } as never)).toBe(true);
    expect(f.plain).not.toHaveBeenCalledWith("-100", "Слушаю. Что нужно сделать?", 10);
    expect(f.run).toHaveBeenCalledOnce();
    expect(JSON.stringify(f.run.mock.calls[0]?.[0])).toContain("кухня, ремонт");
  });

  it("видео с именем без слов — честный короткий ответ, а не тишина (рубильник «слышит и видит» ВЫКЛ)", async () => {
    const f = fixture();
    f.setSwitch("shabnamGroupHearSeeEnabled", false);
    expect(await f.send("", { text: undefined, caption: "Шабнам", video: { file_id: "v" } } as never)).toBe(true);
    expect(f.plain).toHaveBeenCalledWith("-100", "Видео пока смотреть не умею. Напишите словами, что нужно, и помогу.", 10);
    expect(f.run).not.toHaveBeenCalled();
  });
});
