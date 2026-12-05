import { describe, expect, it } from "vitest";
import { casualizeChatText, isChitChatRequest } from "../src/telegram/assistantCasualText.js";
import { humanizeAssistantText } from "../src/telegram/assistantHumanText.js";
import { directAssistantVoice } from "../src/telegram/assistantVoiceDirection.js";
import { assistantStyle, CASUAL_CHAT_RULE } from "../src/ai/assistant/personaStyle.js";

/**
 * ШАБНАМ ПЕРЕПИСЫВАЕТСЯ КАК ОБЫЧНЫЙ ЧЕЛОВЕК (владелец 06.12.2026): «ха-ха и подобные слишком пунктуальные правильные
 * убери все. Пусть будет ахаха». Класс: беседа меняется, всё рабочее остаётся байт в байт.
 */
/** Просьба-болтовня: только на неё фильтр вообще работает. */
const CHAT = { request: "как дела?" };
const send = (raw: string) => casualizeChatText(humanizeAssistantText(raw), CHAT);

describe("беседа", () => {
  it.each([
    ["Ха-ха, рада, что вам весело 😄", "ахаха 😄"],
    ["Рада поднять вам настроение! 😊", "😊"],
    ["Ха-ха-ха, это точно.", "ахахаха, это точно"],
    ["Ну ха-ха.", "ну ахаха"],
    ["Пожалуйста! Всегда рада помочь.", "Пожалуйста!"],
    ["Спасибо, очень приятно.", "спасибо, очень приятно"],
    ["Привет! Как настроение?", "привет! Как настроение?"],
    ["Хорошо, поняла.", "Хорошо, поняла"],
    ["Хорошо, раҳмат барои пешниҳод.", "Хорошо, раҳмат барои пешниҳод"],
    ["Ой, это мило. Я тоже так думаю.", "ой, это мило. Я тоже так думаю"],
    ["Ахаха, ну вы даёте. 😂", "ахаха, ну вы даёте 😂"],
    ["Ага. ||| Бывает.", "ага ||| Бывает"],
    ["Обращайтесь 🙂", "Обращайтесь 🙂"],
    ["Рада помочь!", "😁"],
    ["Ну не знаю...", "ну не знаю..."],
  ])("«%s» → «%s»", (raw, expected) => {
    expect(send(raw)).toBe(expected);
  });

  it("смысл не меняется: таджикское «ха-ха» (да-да), многоточие, сокращения, имя с большой буквы", () => {
    for (const text of ["Ха-ха, ман омадам", "ҳа-ҳа, майлаш", "Фрукты, овощи и т.д.", "Фаридун, молодец", "Если что, обращайтесь"]) {
      expect(casualizeChatText(text, CHAT)).toBe(text);
    }
    expect(casualizeChatText("Рада, что вам нравится наш новый офис.", CHAT)).toBe("Рада, что вам нравится наш новый офис");
  });
});

describe("рабочее и черновики не трогаются", () => {
  it.each([
    "Показ завтра в 10:00.",
    "ОБ-000104 у монтажёра третий день.",
    "Цена 600 000 сомони.",
    "Цена семьсот тысяч сомони.",
    "Записала. Напомню вечером.",
    "Готово.",
    "Отправила клиенту.",
    "Тайёр, сабт кардам.",
    "Нарх дигар шуд.",
    "Позвоните +992 900 00 00 00.",
    "[Карточка](/properties/104) готова.",
    "Вот ссылка: https://royalhome.tj/properties/12.",
    "• первый пункт.\n• второй пункт.",
    "Вот текст:\n\nУютное место для всей семьи.",
    "Поздравляю с днём рождения. Счастья вам.",
    "Продаётся уютная квартира в центре.",
    "Светлая и тёплая, у парка. Дом новый.",
    "Примите соболезнования. Очень жаль.",
    "Клиент написал «ха-ха».",
    "Первый абзац длинного рабочего ответа, где объясняется порядок действий для всей команды.\n\nВторой абзац того же ответа, где перечислено, что делать дальше и кому именно это поручить сегодня.",
  ])("«%s» байт в байт", (text) => {
    expect(casualizeChatText(text, CHAT)).toBe(text);
  });
});

describe("ревью 06.12: черновики для людей и таджикский разговор", () => {
  it.each([
    "Напиши благодарность клиенту", "составь ответ", "Переведи на русский", "ответь ему вежливо", "Что ей ответить?",
    "нужен текст", "ба мизоҷ ҷавоб деҳ", "инро тарҷума кун", "матн навис", "давай другой вариант",
  ])("просьба «%s» — ответ байт в байт", (request) => {
    for (const text of ["Спасибо за доверие! Обращайтесь в любое время.", "Спасибо, что выбрали нас."]) {
      expect(casualizeChatText(text, { request })).toBe(text);
    }
  });

  it("дежурное «Обращайтесь…» отдельной фразой больше не режется", () => {
    expect(casualizeChatText("Пожалуйста! Обращайтесь в любое время", CHAT)).toBe("Пожалуйста! Обращайтесь в любое время");
  });

  it.each([
    { ...CHAT, requestLanguage: "tg" as const }, { ...CHAT, requestLanguage: "mixed" as const }, { ...CHAT, chatLanguage: "tg" as const },
    { request: "Шумо чӣ хел? Хуб?" },
  ])("смех не трогаем: %o", (ctx) => {
    expect(casualizeChatText("Ха-ха, это точно", ctx)).toBe("Ха-ха, это точно");
  });

  it("русский разговор по-прежнему «ахаха»", () => {
    expect(casualizeChatText("Ха-ха, это точно", { request: "ну вы даёте", requestLanguage: "ru" })).toBe("ахаха, это точно");
  });
});

describe("повторное ревью 06.12: фильтр только на явную болтовню", () => {
  const draft = "Спасибо за доверие. Хорошего вам вечера.";

  it.each([
    "поблагодари клиента коротко", "что сказать покупателю?", "скажи хозяину спасибо", "поблагодари её от меня",
    "ответь Нозиме что я опоздаю", "передай спасибо", "спасибо, а теперь поблагодари продавца", "ба соҳибхона раҳмат гӯ",
    "как дела у объекта 5", "что-нибудь совсем незнакомое", "", undefined,
  ])("просьба «%s» — ответ байт в байт", (request) => {
    expect(isChitChatRequest(request)).toBe(false);
    for (const text of [draft, "Ха-ха, это точно."]) expect(casualizeChatText(text, { request })).toBe(text);
  });

  it.each([
    "как дела?", "ты смешная", "спасибо", "ахаха", "Шабнам, привет!", "ну вы даёте 😂", "😂", "раҳмат",
  ])("болтовня «%s» — фильтр работает", (request) => {
    expect(isChitChatRequest(request)).toBe(true);
    expect(casualizeChatText("Хорошо, поняла.", { request })).toBe("Хорошо, поняла");
  });

  it("её собственная реплика без просьбы тоже переписывается", () => {
    expect(casualizeChatText("Ха-ха, это точно.", { ownInitiative: true })).toBe("ахаха, это точно");
  });
});

describe("голос и промпт", () => {
  it("новый смех озвучивается смехом, а не читается буквами", () => {
    for (const laugh of ["Ахаха, вы даёте!", "ахах вы даёте!", "Хаха, вы даёте!", "Ха-ха, вы даёте!"]) {
      expect(directAssistantVoice(laugh, true)).toBe("[giggling] вы даёте!");
    }
  });

  it("выключатель выключен — голос как раньше: смехом считается только «ха-ха»", () => {
    expect(directAssistantVoice("Ха-ха, вы даёте!")).toBe("[giggling] вы даёте!");
    for (const laugh of ["Ахаха, вы даёте!", "Хаха, вы даёте!"]) expect(directAssistantVoice(laugh)).toBe(laugh);
  });

  it("правило только в Telegram и только при включённом выключателе", () => {
    const on = assistantStyle("telegram", { group: true, persona: true, casual: true });
    expect(on).toContain(CASUAL_CHAT_RULE);
    expect(on).toContain("«ахах», «ахаха»");
    expect(on).toContain("«Ахаха,»");
    expect(on).not.toContain("{{LAUGH}}");
    const off = assistantStyle("telegram", { group: true, persona: true });
    expect(off).not.toContain(CASUAL_CHAT_RULE);
    expect(off).toContain("(«ха-ха»)");
    expect(off).toContain("«Ха-ха,»");
    expect(off).not.toContain("{{LAUGH}}");
    expect(assistantStyle("crm", { persona: true, casual: true })).not.toContain(CASUAL_CHAT_RULE);
  });
});
