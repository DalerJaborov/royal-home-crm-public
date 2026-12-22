import { describe, expect, it } from "vitest";
import { claimsPrivateReply, stripFalsePrivateClaim } from "../src/telegram/assistantGroupDmClaim.js";
import { GROUP_PHONE_ASK_DM, GROUP_PHONE_SENT } from "../src/telegram/assistantGroupPrivacy.js";

/**
 * «ОТВЕТИЛА В ЛИЧКУ» БЕЗ ЛИЧКИ (ревью 22.12.2026): в группе такое заявление допустимо только если в этом ходе в личку
 * реально что-то ушло. Запрет боту = промпт + код; здесь код.
 */
const FALSE_CLAIMS = [
  "Ответила вам в личку.",
  "Готово, отправила вам в личные сообщения.",
  "Написала вам в личку, посмотрите.",
  "Я вам в личку ответила",
  "Скинула в ЛС.",
  "Ҷавобро ба паёми шахсии шумо фиристодам.",
  "Ба паёми шахсӣ навиштам.",
  "Ba payomi shaxsi firistodam.",
  "Мадина, отправила вам в личку.",
  "Номер отправила в личные сообщения!",
  "Ответ отправлен вам в личку.",
];
/** Рассказ о других людях и о клиентах: заявления о себе нет, вырезать нечего. */
const ABOUT_OTHERS = [
  "Вчера в личку написали 12 клиентов.",
  "Клиент написал в личку в 14:00, ответьте ему.",
  "Мадина отправила фото в личку клиенту.",
  "Клиентка написала в личку Instagram.",
  "Она ответила ему в личке.",
  "Кто написал в личку?",
  "Бот ответил клиенту в личке.",
  "Мизоҷ ба личка навишт, ҷавоб диҳед.",
];
const HONEST = [
  "Спросите меня в личке.",
  "Объект ОБ-000123, цена 80 000. Вопросы по клиентам лучше в личке.",
  "Дар паёми шахсӣ аз ман пурсед.",
  "Номер в группу не пишу. Спросите меня в личке.",
];

describe("ложное «ответила в личку»", () => {
  it("заявление без реальной отправки заменяется на «Спросите меня в личке»", () => {
    for (const text of FALSE_CLAIMS) {
      expect(claimsPrivateReply(text), text).toBe(true);
      const out = stripFalsePrivateClaim(text, { privateSent: false });
      expect(claimsPrivateReply(out), out).toBe(false);
      expect(out, text).toMatch(/Спросите меня в личке|Дар паёми шахсӣ аз ман пурсед/);
    }
  });
  it("остальной текст не трогается; одно предложение заменяется, а не весь ответ", () => {
    expect(stripFalsePrivateClaim("Объект ОБ-000123 на Сино. Ответила вам в личку.", { privateSent: false })).toBe("Объект ОБ-000123 на Сино. Спросите меня в личке.");
  });
  it("если в личку реально ушло (номер) — текст как есть", () => {
    expect(stripFalsePrivateClaim(`Вот объект.\n\n${GROUP_PHONE_SENT.ru}`, { privateSent: true })).toBe(`Вот объект.\n\n${GROUP_PHONE_SENT.ru}`);
    expect(stripFalsePrivateClaim(GROUP_PHONE_SENT.tg, { privateSent: true })).toBe(GROUP_PHONE_SENT.tg);
  });
  it("честные фразы и подсказки о личке не трогаются; подсказка не обещает «там сделаю/отправлю»", () => {
    for (const text of [...HONEST, ...ABOUT_OTHERS]) expect(stripFalsePrivateClaim(text, { privateSent: false }), text).toBe(text);
    for (const text of [GROUP_PHONE_ASK_DM.ru, GROUP_PHONE_ASK_DM.tg]) expect(text).not.toMatch(/там|он ҷо|отправл|мефиристам/i);
  });
});
