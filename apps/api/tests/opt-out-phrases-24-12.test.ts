import { describe, expect, it } from "vitest";
import { isOptOutMessage, isOptOutReplyLine, negatesInterest, OPT_OUT_REPLY_LINES } from "../src/lib/optOutPhrases.js";
import { customerOptOutTurnStep, optOutReleaseIntent, optOutReplyLine } from "../src/lib/customerOptOut.js";
import { isOptOutMessage as legacyName } from "../src/lib/botFollowUps.js";

/**
 * Поток O (24.12.2026): одна дверь «не пишите мне». Корпус — ru, tg кириллицей и латиницей, uz, опечатки; вторая половина —
 * похожие фразы, которые отказом НЕ являются (просьба ответить, слова продавца про объект, просьба о времени звонка).
 * Живой случай 18.12: «Я не хочу покупать дом. Удаляй меня» — ни ответа, ни отметки.
 */
const OPT_OUT: readonly string[] = [
  "Я не хочу покупать дом. Удаляй меня",
  "не пишите мне",
  "Не пишите мне больше",
  "больше не пишите",
  "Больше мне не пишите пожалуйста",
  "не пиши мне",
  "не пешите мне",
  "непишите мне больше",
  "удалите меня",
  "удалите меня из базы",
  "Удали меня",
  "удолите меня пожалуйста",
  "удалите мой номер",
  "удалите мои данные",
  "отпишите меня",
  "отпишите меня от рассылки",
  "хочу отписаться",
  "стоп",
  "Стоп!",
  "STOP",
  "хватит мне писать",
  "перестаньте писать",
  "не беспокойте меня",
  "отстаньте",
  "не надо мне писать",
  "прошу больше не писать",
  "не звоните мне больше",
  "больше не звоните",
  "не звоните мне",
  "дигар нанависед",
  "ба ман нанависед",
  "Дигар ба ман нанависед",
  "дигар занг назанед",
  "ба ман занг назанед",
  "рақамамро нест кунед",
  "ракамамро нест кунед",
  "digar nanavised",
  "ba man nanavised",
  "zang nazaned",
  "menga yozmang",
  "boshqa yozmang",
  "bezovta qilmang",
  "raqamimni o'chiring",
  "менга ёзманг",
  "unsubscribe",
];

const NOT_OPT_OUT: readonly string[] = [
  "не хочу эту квартиру",
  "Не хочу эту, покажите другую",
  "не звоните сегодня, позвоните завтра",
  "не звоните мне сегодня, я на работе",
  "не пишите цену, скажите голосом",
  "удалите объявление, квартиру продали",
  "удалите объявление",
  "не надо 3 комнаты, ищу двушку",
  "почему мне никто не пишет?",
  "отпишите, пожалуйста, цену",
  "отпишите мне по этой квартире",
  "не беспокойтесь, я подойду сам",
  "не беспокоит",
  "стоп, а сколько стоит?",
  "стоп а цена какая",
  "Ипотека лозим нест, нақд мехарам",
  "больше не надо двушку, ищу трёшку",
  "напишите мне в WhatsApp",
  "пишите мне сюда",
  "можно не писать номер?",
  "нархро нависед",
  "имрӯз занг назанед, пагоҳ занг занед",
  "занг занед",
  "хочу 2-комнатную в Сино",
  "спасибо",
  "ок",
  "сколько стоит квартира?",
  "дом продаю, удалите старое объявление",
  "бастакорӣ",
  "баста кардед?",
  "не надо звонить, напишите здесь",
  "удалите фото с кухней, я пришлю новые",
  "салом",
  "menga yozing",
  "мне писать сюда или в телеграм?",
  "мне пишите сюда",
  "Мне пишите в WhatsApp, а не в инстаграм",
];

describe("одна дверь «не пишите мне» (корпус)", () => {
  it("корпус не меньше 60 фраз, половина — не отказ", () => {
    expect(OPT_OUT.length + NOT_OPT_OUT.length).toBeGreaterThanOrEqual(60);
    expect(NOT_OPT_OUT.length).toBeGreaterThanOrEqual(30);
  });
  it.each(OPT_OUT)("отказ: %s", (text) => {
    expect(isOptOutMessage(text)).toBe(true);
  });
  it.each(NOT_OPT_OUT)("не отказ: %s", (text) => {
    expect(isOptOutMessage(text)).toBe(false);
  });
  it("старое имя в botFollowUps — та же дверь", () => {
    expect(legacyName).toBe(isOptOutMessage);
  });
});

describe("снятие отметки: новое обращение о деле", () => {
  it.each(["хочу 2-комнатную", "Есть двушка в Сино?", "Сколько стоит квартира на Шохмансуре?", "хочу продать квартиру", "+992 900 00 00 00"])(
    "снимает: %s", (text) => expect(optOutReleaseIntent(text)).toBe(true));
  it.each(["ок", "спасибо", "не пишите мне", "Я не хочу покупать дом", "я же сказал, не нужна мне квартира", "хона намехоҳам", "почему вы мне писали"])(
    "не снимает: %s", (text) => expect(optOutReleaseIntent(text)).toBe(false));
  it("отрицание интереса узнаётся", () => {
    expect(negatesInterest("не хочу покупать дом")).toBe(true);
    expect(negatesInterest("хочу купить дом")).toBe(false);
  });
});

describe("шаг хода: одна фраза, потом тишина", () => {
  const line = OPT_OUT_REPLY_LINES.ru;
  it("первый отказ — фраза; повтор после фразы — тишина", () => {
    expect(customerOptOutTurnStep({ text: "не пишите мне", marked: false, lastBotText: "Какой район вас интересует?" })).toBe("reply");
    expect(customerOptOutTurnStep({ text: "удалите меня", marked: true, lastBotText: line })).toBe("quiet");
  });
  it("«ок / спасибо» после фразы — тишина; без фразы — обычный путь", () => {
    expect(customerOptOutTurnStep({ text: "ок", marked: true, lastBotText: line })).toBe("quiet");
    expect(customerOptOutTurnStep({ text: "Спасибо", marked: true, lastBotText: OPT_OUT_REPLY_LINES.tg })).toBe("quiet");
    expect(customerOptOutTurnStep({ text: "ок", marked: true, lastBotText: "Агент свяжется с вами." })).toBe("none");
  });
  it("собственное обращение после отказа — обычный ответ", () => {
    expect(customerOptOutTurnStep({ text: "хочу 2-комнатную", marked: true, lastBotText: line })).toBe("none");
    expect(customerOptOutTurnStep({ text: "почему вы мне писали?", marked: true, lastBotText: line })).toBe("none");
  });
  it("фраза на языке клиента, на «вы»/«шумо», без вопроса и без приглашения вернуться", () => {
    expect(optOutReplyLine("tg")).toBe(OPT_OUT_REPLY_LINES.tg);
    expect(optOutReplyLine("ru")).toBe(OPT_OUT_REPLY_LINES.ru);
    expect(optOutReplyLine(null)).toBe(OPT_OUT_REPLY_LINES.ru);
    for (const text of Object.values(OPT_OUT_REPLY_LINES)) {
      expect(text).not.toMatch(/[?？]/u);
      expect(text).not.toMatch(/(^|\s)(ты|тебе|ту)(\s|$|[,.!])/iu);
      expect(text).not.toMatch(/передума|пишите\s+нам|вернит|баргард|нависед/iu);
      expect(isOptOutReplyLine(text)).toBe(true);
    }
    expect(isOptOutReplyLine("Хорошо")).toBe(false);
  });
});
