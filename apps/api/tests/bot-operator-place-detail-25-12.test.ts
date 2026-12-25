import { describe, expect, it } from "vitest";
import { catalogQueryDetails, decide, initialOperatorState, operatorLeadNote } from "../src/ai/operator/decide.js";
import type { OperatorContext, OperatorState, Understanding } from "../src/ai/operator/types.js";

/**
 * РАЙОН В ПАМЯТИ БОТА И В ЗАМЕТКЕ АГЕНТУ (25.12.2026). Досье уже чистит lib/clientPlace.ts, а бот писал слова клиента как есть:
 * «кучо?» («где?») ложилось районом, вопрос о районе считался отвеченным, агент читал в заявке «район: кучо».
 */
const u = (over: Partial<Understanding> = {}): Understanding => ({
  source: "model", role: null, question: "none", aboutThisProperty: false, details: {}, hasDetails: false, phone: null,
  callback: { when: null, textOnly: false, noCall: false }, language: "tg", languageHint: null, greeting: null, greetingOnly: false,
  ackOnly: false, thanksOnly: false, adOpener: false, bargain: false, rude: false, botQuestion: false, offTopic: false, complaint: false,
  job: { asked: null, openKey: null }, attachments: { voice: "none", ownPost: false, foreignPost: false, media: false }, hasText: true,
  outsidePlace: null, quote: "", ...over,
});
const ctx: OperatorContext = {
  channel: "WHATSAPP", phoneKnown: true, leadExists: false, leadPending: false, cardAgentActive: true,
  noAgentWhen: { ru: "завтра с 09:30", tg: "пагоҳ аз соати 09:30" }, recruiterPath: false, ad: { topic: null, propertyId: null }, focus: null,
  callbackWhen: { ru: "в ближайшее время", tg: "ба зудӣ" }, maxPhoneAsks: 2, vacancies: { open: [], contactPhone: null },
  brandName: "Royal Home", officePhone: null, sellerCommissionPercent: 2, outOfArea: false,
};
const buyer = (details: Partial<OperatorState["details"]> = {}): OperatorState => {
  const state = initialOperatorState();
  return { ...state, role: "buyer", details: { ...state.details, ...details } };
};

describe("место, названное клиентом", () => {
  it.each([["кучо?", null], ["фарке надора", null], ["новостройка", null], ["Душанбе", null], ["сино", "Сино"], ["назди Корвон", "назди Корвон"], ["кӯчаи Айнӣ", "кӯчаи Айнӣ"]])(
    "«%s» в памяти бота: %s", (said, stored) => {
      expect(decide(buyer(), u({ hasDetails: true, details: { district: said }, quote: said }), ctx).state.details.district).toBe(stored);
    });

  it("встречный вопрос не стирает уже названный район", () => {
    const { state } = decide(buyer({ district: "Сино" }), u({ hasDetails: true, details: { district: "кучо" }, quote: "кучо?" }), ctx);
    expect(state.details.district).toBe("Сино");
  });

  it("вопрос к каталогу: тот же разбор места, остальное на месте", () => {
    expect(catalogQueryDetails({ rooms: 2, placeText: "кучо", budgetMaxTjs: 400_000 })).toEqual({ rooms: "2", budget: "400000 TJS" });
    expect(catalogQueryDetails({ districtName: "Сино" })).toEqual({ district: "Сино" });
  });

  it("«кучо» вместо района: вопрос о районе остаётся незакрытым", () => {
    const { steps } = decide(initialOperatorState(), u({ role: "buyer", hasDetails: true, details: { rooms: "2", budget: "400 ҳазор", district: "кучо" }, quote: "2 хона кучо" }), ctx);
    expect(steps.find(step => step.key === "lead_and_details_missing")?.vars.missing).toEqual(["district"]);
  });
});

describe("заметка агенту", () => {
  const note = (details: Partial<OperatorState["details"]>) => operatorLeadNote(buyer(details), u(), ctx);

  it("старая память с «кучо»: строки «район» нет", () => {
    expect(note({ rooms: "2", district: "кучо" })).toBe("Ищет недвижимость. комнат: 2");
  });

  it("сумма той же фразой, что в досье; непонятная остаётся словами клиента", () => {
    expect(note({ budget: "300000-500000 TJS" })).toContain("сумма: от 300 тыс. до 500 тыс.");
    expect(note({ budget: "20000" })).toContain("(взнос?)");
    expect(note({ budget: "то нархи бозор" })).toContain("сумма: то нархи бозор");
  });
});
