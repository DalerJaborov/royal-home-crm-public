/**
 * РЕВЬЮ 23.12.2026 (тексты синтетические, по образцу живых):
 *  - покупатель пишет «как объявление» («Продается квартира 2 комнаты цена») — это вопрос, не seller_ad: не скрываем, не
 *    удаляем, «как продавцу» не пишем; настоящее объявление с номером по-прежнему ловится;
 *  - жалоба про агента, цену, фото — не клевета, её не скрываем; скрываем только призыв к другим вместе с обвинением;
 *  - интерес к объекту поста («Интересует», «Мехарам», «Хаст?») — ответ нужен; оценка цены без вопроса — не вопрос о цене.
 */
import { describe, expect, it } from "vitest";
import { decidePublicComment } from "../src/lib/customerPublicModerationPolicy.js";
import { customerPublicLanguage, customerPublicSellerOffer } from "../src/ai/customerAgentConversationPolicy.js";
import { customerPublicRequestedFacts } from "../src/lib/customerPropertyFactIntent.js";
import { customerPublicUnaskedFacts } from "../src/ai/customerAgentRenderer.js";

const DEFAULTS = { smear: true, deleteAfterRefusedHide: false };

const BUYERS_LIKE_ADVERT = [
  "Продается квартира 2 комнаты цена",
  "Продается 3 комн 5 этаж сколько",
  "Эта квартира продается 3 комнаты нарх",
  "Продаётся 2 комнатная в Сино цена какая",
  "Продается дом 6 соток сколько стоит",
  "Квартира продается? цена",
  "Продается ли эта квартира и почем",
  "Продается 1 комнатная 40 кв цена пожалуйста",
  "продается квартира 3 комнаты 9 этаж цена",
  "Продажа 2 комнатной цена",
  "Эта хона фуруши? нархаш чанд",
  "Хонаи фуруши 3 хонага нархаш",
  "Хонаи фуруши 3 хонага нархаш чанд",
  "Хавли фуруши 6 сотик нарх",
  "Фуруши 2 хонага 5 ошёна нархш",
  "Хона фуруши нархи охир чанд",
  "Фурӯши хонаи 3 ҳуҷрагӣ нархаш чанд",
  "Ин хона фуруши аст? нарх",
  "Хона мефурушед? нархаш чанд",
  "Хонаи 2 хонага фуруши нархи чанд",
  "Xonai furushi 3 xonaga narxi chand",
  "furushi xona narx",
  "Xona furushi narxash chand",
  "Prodaetsya kvartira tsena",
  "Furushi 2 xonaga narxw",
  "Продается квартира цена в долларах",
  "Продается дом сколько",
  "Хона фуруши чанд пул",
  "Продается 2 комн. 60 м2 цена?",
  "Фуруши хонаи 4 хонага нархи",
];

const REAL_ADVERTS_WITH_CONTACT = [
  "Продаю квартиру 2 комнаты, 65 м2, цена 650000 сомони, +992987654321",
  "Срочно продаю участок 6 соток в Гиссаре, звоните 918123456",
  "Хавлии фуруши дорем 6 сотик, ватсап 918123456",
  "Хонаи фуруши дорем 3хонага 72кв нарх 700000 сомон тел 918123456",
  "Продается 3 комнатная, 5 этаж, ремонт, 85000$, звоните 935001122",
  "Фуруши хонаи 2 хонага 60кв, нарх 420 000 сомонӣ, тел 900112233",
  "Мефурӯшам хонаамро, 3 хонагӣ, 6 ошёна, тел 988776655",
  "Срочна замини фуруши тарафи калхоз 3сотик хучатош 💯 номер 888000103",
  "Продаю дом в Вахдате 8 соток, документы готовы, 917000111",
  "Продаю 2 комнатную 55 кв, цена 380 000 сомони, тел 927001122",
  "Продается квартира в 84 мкр, 2 комнаты, собственник, 909090909",
  "Фуруши хавли 5 сотик дар Рудаки, занг занед 939393939",
  "Продаю 1 комнатную 38 м2 цена 300 тыс сомони, ватсап 918000222",
  "Хонаи 3 хонага фуруши, ремонти нав, 85 кв, нарх 690000, тел 985000333",
  "Продам участок 10 соток с домом, торг, 907000444",
];

describe("покупатель, написавший как объявление, — не продавец", () => {
  it.each(BUYERS_LIKE_ADVERT)("%s", (text) => {
    const d = decidePublicComment(text, DEFAULTS);
    expect(d.plan?.category).not.toBe("seller_ad");
    expect(d.plan?.steps ?? []).not.toContain("delete");
    expect(d.plan?.steps ?? []).not.toContain("hide");
    expect(customerPublicSellerOffer(text)).toBe(false);
  });
});

describe("настоящее объявление с номером по-прежнему ловится", () => {
  it.each(REAL_ADVERTS_WITH_CONTACT)("%s", (text) => {
    expect(decidePublicComment(text, DEFAULTS).plan?.category).toBe("seller_ad");
  });
});

it("объявление БЕЗ контакта — не модерируется вовсе (ведём как в main)", () => {
  for (const text of ["Салом катлавани фуруши дорем дар Апачон", "Мефурӯшам хонаамро, 3 хонагӣ, 6 ошёна"]) {
    expect(decidePublicComment(text, DEFAULTS).plan).toBeNull();
  }
});

describe("жалоба по делу не скрывается; скрывается призыв к другим с обвинением", () => {
  it.each([
    "Ваши агенты врут про цену",
    "Агент сказал одну цену, а на деле другая, врут",
    "Фото фейк, в реальности хуже",
    "Это обман, цены завышены",
    "Дуруг мегуен",
    "Риелторы все обманщики",
    "Хуб нест, дуруг мегуен ки ремонт нав",
  ])("%s", (text) => {
    expect(decidePublicComment(text, DEFAULTS).plan?.steps ?? []).not.toContain("hide");
  });
  it.each([
    "Не покупайте у них, они все врут и обманывают людей",
    "Онҳо дуруг мегӯянд, харид накунед",
    "Они врут, не рискуйте, лучше к Ахмаду обращайтесь",
  ])("%s", (text) => {
    expect(decidePublicComment(text, DEFAULTS).plan?.category).toBe("smear");
  });
});

describe("интерес к объекту поста — ответ нужен", () => {
  it.each(["Интересует", "Хочу эту квартиру", "Мехарам", "Маълумот дихед", "Хаст?", "Хона хануз хаст?"])("%s", (text) => {
    expect(customerPublicRequestedFacts(text, { hasPropertyContext: true }).length).toBeGreaterThan(0);
  });
  it("оценка цены без вопроса — не вопрос о цене; с вопросом — вопрос", () => {
    expect(customerPublicRequestedFacts("Хуб хона, нархаш баланд", { hasPropertyContext: true })).toEqual([]);
    expect(customerPublicRequestedFacts("Нархаш баланд, чанд?", { hasPropertyContext: true })).toContain("price");
  });
  it("«сколько» в конце объявления-вопроса — цена, «сколько комнат» — характеристики", () => {
    expect(customerPublicRequestedFacts("Продается 3 комн 5 этаж сколько", { hasPropertyContext: true })).toContain("price");
    expect(customerPublicRequestedFacts("Сколько комнат?", { hasPropertyContext: true })).not.toContain("price");
  });
});

describe("вопрос к нам без распознанного вида — сотруднику, а не молчание и не карточка", () => {
  const evidence = [{ ref: "p1", value: { kind: "facts" } }] as never;
  const base = { evidence, surface: "public_comment" as const, requestedFacts: [] };
  const decision = { kind: "reply", refs: ["p1"], social: "none", question: "none" } as never;
  it("«У вас ипотека есть?» → escalate", () => {
    expect(customerPublicUnaskedFacts({ ...base, decision, inputText: "У вас ипотека есть?" })).toEqual({ kind: "escalate", reason: "needs_staff" });
  });
  it("«Ипотека есть?» и «Шумо … доред?» → сотруднику; «Ты кто?» → молчание", () => {
    for (const t of ["Ипотека есть? звоните 900000001", "Шумо хонаи 3 хонаги доред?"]) {
      expect(customerPublicUnaskedFacts({ ...base, decision, inputText: t })).toEqual({ kind: "escalate", reason: "needs_staff" });
    }
    expect(customerPublicUnaskedFacts({ ...base, decision, inputText: "Ты кто?" })).toEqual({ kind: "skip", reason: "no_reply_needed" });
  });
  it("«Ин хона кадом махалла?» — вопрос об адресе", () => {
    expect(customerPublicRequestedFacts("Ин хона кадом махалла? ман хамсоя", { hasPropertyContext: true })).toContain("address");
  });
  it("«Аминь» → молчание", () => {
    expect(customerPublicUnaskedFacts({ ...base, decision, inputText: "Аминь" })).toEqual({ kind: "skip", reason: "no_reply_needed" });
  });
});

it("«Машаллах, Аллох баракат дихад» — таджикский", () => {
  expect(customerPublicLanguage("Машаллах, Аллох баракат дихад")).toBe("tg");
});
