/**
 * КАРТОЧКА ОБЪЕКТА ПОД ПОСТОМ — ТОЛЬКО НА ВОПРОС ОБ ОБЪЕКТЕ (охота 22.12.2026, поток C, пункт 1).
 * Живые комментарии за 10 дней (перефразированы, без имён и номеров): на «Салом», молитву, похвалу, шутку, замечание
 * и разговор двух людей уходила карточка «цена, этаж, Бале, ҳоло дастрас аст». Корень: пустой список спрошенного
 * значил «показать все факты, какие выбрала модель». Здесь — дверь спрошенного, показчик, ядро и адресат.
 */
import { describe, expect, it, vi } from "vitest";
import { runCustomerAgentTurn, type CustomerAgentModelTurn, type CustomerCoreFrame, type CustomerCorePorts } from "../src/ai/customerAgentCore.js";
import { renderCustomerAgentDecision, customerPublicUnaskedFacts } from "../src/ai/customerAgentRenderer.js";
import { createProviderOperation } from "../src/ai/providerContract.js";
import { customerPublicRequestedFacts } from "../src/lib/customerPropertyFactIntent.js";
import { classifyPublicCommentAddressee } from "../src/lib/customerPublicAddressee.js";
import { CUSTOMER_AGENT_SYSTEM } from "../src/ai/customerAgentPrompt.js";

const hash = "a".repeat(64);
const facts = { propertyId: "00000000-0000-4000-8000-000000000001", shortId: 252, price: "980000", currency: "TJS" as const,
  availability: "AVAILABLE" as const, publicAddress: "Synthetic district, Душанбе", addressPolicy: "district_city_only" as const,
  builder: null, publicLink: null, updatedAt: "2026-12-15T00:00:00.000Z", signature: hash };
const card = { kind: "facts" as const, facts, kinds: ["price", "address", "availability"] as const };
const CARD_WORDS = /980|252|нарх|цена|дастрас|доступен|Ҷойгиршавӣ|Расположение/iu;

// Перефразы живых комментариев 14–22.12 (номера и имена убраны).
const NOT_ABOUT_OBJECT = [
  "Салом", "Салом.", "Salom alekum", "Старый дом🤦🤦", "Охикошке хами хонаи ман мебуд армон😂", "Ай потолог об намечака",
  "Боварам..намбиеоед", "Ин чхели хона ки кухниш дар калидор", "Чоизисти бехтарин будас", "Худованд насиб кунад омин",
  "Хона бомба 🔥 машала", "Просто нет слов моя мечта", "400 та шава ма харидор",
];

describe("дверь спрошенного под постом (customerPublicRequestedFacts)", () => {
  it.each(NOT_ABOUT_OBJECT)("ничего об объекте не спрошено: %s", text => {
    expect(customerPublicRequestedFacts(text, { hasPropertyContext: true })).toEqual([]);
  });
  it.each([
    ["Сино да кучоай ва чанд сум", ["price", "address"]],
    ["Хамияхушру фахмоне сино куохай", ["address"]],
    ["Ин кичой н. Сино бошад пуратар карда мефахмонден?", ["address"]],
    ["Асалому алейкум чансумай сразу нархшам наменависи", ["price"]],
    ["Салом. Ин чанд этажа дом бошад?", ["characteristics"]],
    ["narxw", ["price"]],
    ["Чанд?", ["price"]],
    ["Есть ещё?", ["availability"]],
    ["Ещё не продана?", ["availability"]],
  ] as const)("спрошено: %s", (text, kinds) => {
    expect(customerPublicRequestedFacts(text, { hasPropertyContext: true })).toEqual(kinds);
  });
  it("оценка цены вопросом о цене не считается", () => {
    for (const text of ["Бехад кимат", "Киматттт", "Дорого"]) expect(customerPublicRequestedFacts(text, { hasPropertyContext: true })).toEqual([]);
  });
});

describe("показчик: факты объекта под постом только на вопрос", () => {
  it.each(NOT_ABOUT_OBJECT)("без вопроса карточки нет: %s", inputText => {
    const text = renderCustomerAgentDecision({ decision: { kind: "reply", refs: ["e0"], social: "greet", question: "none" },
      evidence: [{ ref: "e0", value: card }], surface: "public_comment", language: "tg", inputText, requestedFacts: [],
      knownPhoneSource: "none", maxOutputChars: 2000 });
    expect(text ?? "").not.toMatch(CARD_WORDS);
  });
  it("на вопрос о цене — только цена, без «ҳоло дастрас аст»", () => {
    const text = renderCustomerAgentDecision({ decision: { kind: "reply", refs: ["e0"], social: "none", question: "none" },
      evidence: [{ ref: "e0", value: card }], surface: "public_comment", language: "tg", inputText: "Сино да кучоай ва чанд сум",
      requestedFacts: customerPublicRequestedFacts("Сино да кучоай ва чанд сум", { hasPropertyContext: true }), knownPhoneSource: "none", maxOutputChars: 2000 });
    expect(text).toMatch(/980 000/u);
    expect(text).toMatch(/Synthetic district/u);
    expect(text).not.toMatch(/дастрас/u);
  });
  it("в личке пустой список по-прежнему значит «все выбранные факты»", () => {
    const text = renderCustomerAgentDecision({ decision: { kind: "reply", refs: ["e0"], social: "none", question: "none" },
      evidence: [{ ref: "e0", value: card }], surface: "dm", language: "ru", inputText: "Расскажите про объект", requestedFacts: [],
      knownPhoneSource: "none", maxOutputChars: 2000 });
    expect(text).toMatch(/980 000/u);
  });
});

describe("решение под постом без вопроса об объекте", () => {
  const evidence = [{ ref: "e0", value: card }];
  const base = { evidence, surface: "public_comment" as const, requestedFacts: [] as const, inputText: "Салом" };
  it("приветствие остаётся приветствием, без карточки", () => {
    expect(customerPublicUnaskedFacts({ ...base, decision: { kind: "reply", refs: ["e0"], social: "greet", question: "none" } }))
      .toEqual({ kind: "reply", refs: [], social: "greet", question: "none" });
  });
  it("похвала и молитва — спасибо без карточки", () => {
    expect(customerPublicUnaskedFacts({ ...base, decision: { kind: "reply", refs: ["e0"], social: "thank", question: "none" } }))
      .toEqual({ kind: "reply", refs: [], social: "thank", question: "none" });
  });
  it("«Понял.» + карточка на шутку — молчание", () => {
    expect(customerPublicUnaskedFacts({ ...base, decision: { kind: "reply", refs: ["e0"], social: "acknowledge", question: "none" } }))
      .toEqual({ kind: "skip", reason: "no_reply_needed" });
    expect(customerPublicUnaskedFacts({ ...base, decision: { kind: "clarify", refs: ["e0"], social: "none", question: "property" } }))
      .toEqual({ kind: "skip", reason: "no_reply_needed" });
  });
  it("вопрос об объекте решение не трогает", () => {
    expect(customerPublicUnaskedFacts({ ...base, requestedFacts: ["price"], decision: { kind: "reply", refs: ["e0"], social: "none", question: "none" } })).toBeNull();
  });
  it("промпт закреплён (смена — только новой парой обновления), поэтому правило держит код; адресат other_person в промпте уже есть", () => {
    expect(CUSTOMER_AGENT_SYSTEM).toMatch(/other_person и reaction без вопроса к компании — skip/u);
  });
});

describe("ядро: модель выбрала карточку на «Салом» — уходит только приветствие, на шутку — ничего", () => {
  function fixture(inputText: string, decision: Record<string, unknown>) {
    const controller = new AbortController();
    const operation = createProviderOperation({ managed: true, deadlineAt: Date.now() + 30_000, maxAttempts: 8, signal: controller.signal,
      accountant: { reserve: async () => true, settle: async () => {} }, supports: () => true });
    const frame: CustomerCoreFrame = { surface: "public_comment", language: "tg", inputText, knownPhoneSource: "none",
      requestedFacts: customerPublicRequestedFacts(inputText, { hasPropertyContext: true }),
      revision: { id: hash, coreHash: hash, modelSchemaHash: hash, toolSchemaHash: hash, rendererHash: hash, knowledgeSchemaHash: hash, knowledgeSourceHash: hash,
        providerProfileHash: hash, providerPolicyHash: hash, promptHash: hash,
        limits: { maxRounds: 3, maxToolCalls: 4, maxInputChars: 20_000, maxOutputChars: 2000, maxModelOutputTokens: 1024, deadlineMs: 30_000 } },
      startedAt: Date.now(), operation, tools: [{ name: "get_property_facts", description: "Read public facts" }] };
    const read: CustomerAgentModelTurn = { text: "", calls: [{ name: "get_property_facts", args: { kinds: ["price", "address", "availability"] }, id: "r1" }],
      modelParts: [{ functionCall: { name: "get_property_facts", args: { kinds: ["price", "address", "availability"] }, id: "r1" } }] };
    const modelTurn = vi.fn<CustomerCorePorts["modelTurn"]>().mockResolvedValueOnce(read)
      .mockResolvedValueOnce({ text: JSON.stringify(decision), calls: [], modelParts: [] });
    const ports: CustomerCorePorts = { modelTurn, assertCurrent: async () => true, requestStop: reason => controller.abort(reason), observeLateToolResult: () => {},
      executeAllowedTool: async () => ({ status: "observed", observation: card }) };
    return { frame, ports };
  }
  it("«Салом» → «Ассалому алайкум!» без цены", async () => {
    const f = fixture("Салом", { kind: "reply", refs: ["e0"], social: "greet", question: "none" });
    const result = await runCustomerAgentTurn(f.frame, f.ports);
    expect(result).toMatchObject({ status: "ready" });
    if (result.status !== "ready") throw new Error("ready expected");
    expect(result.text).not.toMatch(CARD_WORDS);
    expect(result.text).toMatch(/алайкум|алейкум/iu);
  });
  it("шутка «Охикошке хами хонаи ман мебуд» → молчание", async () => {
    const f = fixture("Охикошке хами хонаи ман мебуд армон😂", { kind: "reply", refs: ["e0"], social: "acknowledge", question: "none" });
    const result = await runCustomerAgentTurn(f.frame, f.ports);
    expect(result).toMatchObject({ status: "ready", decision: { kind: "skip", reason: "no_reply_needed" }, text: "" });
  });
});

describe("разговор людей между собой — не нам", () => {
  const own = new Set(["royal.home.tj"]);
  it.each(["@friend_1 шумо сохиби хонаен чии", "@friend_1 смотри какой дом", "@friend_1 ты видел?"])("молчание: %s", text => {
    expect(classifyPublicCommentAddressee({ text, parent: "none", ownUsernames: own })).toMatchObject({ kind: "reply_to_other", skip: true });
  });
  it.each(["@friend_1 нархаш чанд?", "@royal.home.tj что:?", "@friend_1 вакансия есть?", "@friend_1 дорого"])("к нам: %s", text => {
    expect(classifyPublicCommentAddressee({ text, parent: "none", ownUsernames: own }).skip).toBe(false);
  });
});
