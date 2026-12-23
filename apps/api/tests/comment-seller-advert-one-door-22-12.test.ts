/**
 * ОБЪЯВЛЕНИЯ ПРОДАВЦОВ ПОД ПОСТОМ — ОДНА ДВЕРЬ (охота 22.12.2026, поток C, пункт 2).
 * Модерация и ответ бота читают `detectSellerAdvert`; покупатель и продавец, который просит нас помочь, — клиенты.
 * Тексты — перефразы живых комментариев 14–22.12, номера синтетические.
 */
import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { detectSellerAdvert } from "../src/lib/publicCommentAbuse.js";
import { decidePublicComment } from "../src/lib/customerPublicModerationPolicy.js";
import { customerPublicSellerOffer } from "../src/ai/customerAgentConversationPolicy.js";

const ON = { smear: true, deleteAfterRefusedHide: false };

describe("объявление продавца — скрыть (план seller_ad), бот приглашает в личку", () => {
  it.each([
    // «харидора дар ватсап нависен» — продавец зовёт покупателей, а не покупатель.
    "Хонаи фуруши дар 103-мкр 3-хонага 90-кв дар доми 15-ошиёна, ремонти замонави, харидора дар ватсап нависен 900000001",
    // Анкета «• Этаж: 13 … ТЕЛ:».
    "ХОНАИ ФУРУШИ СРОЧНА\n• Район: Шохмансур\n• Ремонт: коробка\n• Количество комнат: 2\n• Площадь: 67 м\n• Этаж: 13\nТЕЛ: 900000001",
  ])("%s", text => {
    expect(detectSellerAdvert(text, { withoutPhone: true })).not.toBeNull();
    expect(decidePublicComment(text, ON).plan?.category).toBe("seller_ad");
    expect(customerPublicSellerOffer(text)).toBe(true);
  });
});

// Ревью 23.12.2026: без чужого контакта объявление не модерируется (не скрываем и не удаляем); ответ — как в main:
// продавцу своим словом бот предлагает написать в личку.
describe("объявление без номера, ссылки и @ — не скрывать", () => {
  it.each([
    ["Салом катлавани фуруши дорем дар Апачон", true],
    ["ХОНАИ ФУРУШИ ДАР 112МКР НАВАСТРОЙКА 6 ЭТАЖ 68КВ 2ХОНАГА СРОЧНО", false],
    ["Дар Руссия хонаи замини фурухта мешавад 10 сотик 5 дара хона", false],
    ["Мефурӯшам хонаамро, 3 хонагӣ, 6 ошёна", true],
    ["Мо хавли дорем 6 сотих, хама шароит", false],
  ] as const)("%s", (text, sellerReply) => {
    expect(decidePublicComment(text, ON).plan).toBeNull();
    expect(detectSellerAdvert(text, { withoutPhone: false })).toBeNull();
    // Ответ «как продавцу» — как в main: первое лицо или свой номер.
    expect(customerPublicSellerOffer(text)).toBe(sellerReply);
  });
});

describe("клиент — никогда не скрывать и не удалять", () => {
  it.each([
    "продаю квартиру, помогите",
    "Хочу продать свою квартиру, помогите пожалуйста",
    "Хонаи фуруши доред? нархаш чанд",
    "Продается ли эта квартира?",
    "Хочу купить 2 комнатную, мой номер 900000001",
    "Ин хона фурухта шуд?",
    "3 хонага даркор, 6 ошёна",
    "Обещали перезвонить и обманули",
    "Хона дорем, мехохем фурушем, ёрӣ диҳед",
  ])("%s", text => {
    expect(decidePublicComment(text, ON).plan).toBeNull();
    expect(detectSellerAdvert(text, { withoutPhone: true })).toBeNull();
  });
  it("продавец просит нас помочь — бот приглашает его в личку (клиент агентства)", () => {
    expect(customerPublicSellerOffer("продаю квартиру, помогите")).toBe(true);
    expect(decidePublicComment("продаю квартиру, помогите", ON).buyerIntent).toBe(true);
  });
});

it("сторож: у ответа бота нет своего списка слов продавца — только дверь", () => {
  const source = readFileSync(new URL("../src/ai/customerAgentConversationPolicy.ts", import.meta.url), "utf8");
  const start = source.indexOf("export function customerPublicSellerOffer");
  const body = source.slice(start, source.indexOf("export function customerPublicSellerOfferText"));
  expect(body).toMatch(/detectSellerAdvert\(/u);
  expect(source).not.toMatch(/const (SELL_WORD|FIRST_PERSON_SELL|BUYER_QUESTION)\s*=/u);
});
