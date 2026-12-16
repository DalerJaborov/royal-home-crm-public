import { afterEach, describe, expect, it, vi } from "vitest";
import { CUSTOMER_AGENT_ANSWER_GUIDANCE } from "../src/ai/customerAgentAnswer.js";
import { customerAgentDecisionSchema, customerAgentToolCallSchema } from "@royal-home/shared";
import { runCustomerAgentTurn, type CustomerAgentModelTurn, type CustomerCoreFrame, type CustomerCorePorts } from "../src/ai/customerAgentCore.js";
import { createProviderOperation } from "../src/ai/providerContract.js";
import { PUBLIC_AGENCY_CONTACT } from "../src/lib/publicAgencyContact.js";
import { recruitmentCatalogHash } from "../src/ai/customerAgentRecruitmentProtocol.js";
import { readCustomerAgentCompanyKnowledge } from "../src/lib/customerAgentPublicReads.js";
import { customerAgentCompanyKnowledgeHash, customerAgentPublicListingSignature, customerAgentSearchFit } from "../src/ai/customerAgentPublicProtocol.js";
import { CUSTOMER_AGENT_SYSTEM } from "../src/ai/customerAgentPrompt.js";

const hash = "a".repeat(64);
const facts = { propertyId: "00000000-0000-4000-8000-000000000001", shortId: 123, price: "123456.78", currency: "TJS" as const,
  availability: "AVAILABLE" as const, publicAddress: "Synthetic district, Душанбе", addressPolicy: "district_city_only" as const,
  builder: null, publicLink: null, updatedAt: "2026-10-15T00:00:00.000Z", signature: hash };
const final = (change = {}): CustomerAgentModelTurn => ({ text: JSON.stringify({ kind: "reply", refs: [], social: "none", question: "none", ...change }), calls: [], modelParts: [] });
const toolTurn = (calls: CustomerAgentModelTurn["calls"]): CustomerAgentModelTurn => ({ text: "", calls,
  modelParts: calls.map(call => ({ functionCall: call })) });
function fixture(overrides: Partial<CustomerCoreFrame> = {}) {
  const controller = new AbortController();
  const operation = createProviderOperation({ managed: true, deadlineAt: Date.now() + 30_000, maxAttempts: 8, signal: controller.signal,
    accountant: { reserve: async () => true, settle: async () => {} }, supports: () => true });
  const frame: CustomerCoreFrame = { surface: "dm", language: "ru", inputText: "Цена объекта 123?", knownPhoneSource: "none", requestedFacts: ["price"],
    revision: { id: hash, coreHash: hash, modelSchemaHash: hash, toolSchemaHash: hash, rendererHash: hash, knowledgeSchemaHash: hash, knowledgeSourceHash: hash,
      providerProfileHash: hash, providerPolicyHash: hash, promptHash: hash,
      limits: { maxRounds: 3, maxToolCalls: 4, maxInputChars: 20_000, maxOutputChars: 2000, maxModelOutputTokens: 1024, deadlineMs: 30_000 } },
    startedAt: Date.now(), operation, tools: [{ name: "get_property_facts", description: "Read public facts" }], ...overrides };
  const modelTurn = vi.fn<CustomerCorePorts["modelTurn"]>(async () => final());
  const executeAllowedTool = vi.fn<CustomerCorePorts["executeAllowedTool"]>(async () => ({ status: "observed", observation: { kind: "facts", facts, kinds: ["price"] } }));
  const assertCurrent = vi.fn<CustomerCorePorts["assertCurrent"]>(async () => true);
  const requestStop = vi.fn<CustomerCorePorts["requestStop"]>(reason => controller.abort(reason));
  const observeLateToolResult = vi.fn<CustomerCorePorts["observeLateToolResult"]>();
  return { frame, controller, operation, modelTurn, executeAllowedTool, assertCurrent,
    requestStop, observeLateToolResult, ports: { modelTurn, executeAllowedTool, assertCurrent, requestStop, observeLateToolResult } satisfies CustomerCorePorts };
}
afterEach(() => vi.useRealTimers());
it("preloads verified availability through the declared read before one model decision", async () => {
  const f = fixture({ inputText: "Салом хона Холо хам хаст", language: "tg", requestedFacts: ["availability"] });
  f.executeAllowedTool.mockResolvedValue({ status: "observed", observation: { kind: "facts", facts, kinds: ["availability"] } });
  expect(await runCustomerAgentTurn(f.frame, f.ports)).toMatchObject({ status: "ready", text: "Бале, объекти №123 ҳоло дастрас аст.", rounds: 1, toolCalls: 1 });
  expect(f.executeAllowedTool).toHaveBeenCalledWith({ name: "get_property_facts", args: { kinds: ["availability"] } }, expect.anything());
  expect(f.modelTurn).toHaveBeenCalledTimes(1);
});
describe("bounded server turn-budget guidance", () => {
  it("sends existing remaining-round/tool counts before the first generation and inside tool responses", async () => {
    const f = fixture({ requestedFacts: [], inputText: "Покажи варианты", tools: [{ name: "get_property_facts", description: "Read public facts" }] });
    f.modelTurn.mockResolvedValueOnce(toolTurn([{ name: "get_property_facts", args: { kinds: ["price"] }, id: "read-price" }]))
      .mockResolvedValueOnce(final({ refs: ["e0"] }));
    const result = await runCustomerAgentTurn(f.frame, f.ports);
    expect(result).toMatchObject({ status: "ready", rounds: 2, toolCalls: 1 });
    const firstContents = f.modelTurn.mock.calls[0][0].contents;
    const firstBudget = firstContents.flatMap(entry => entry.parts).map(part => part && typeof part === "object" && "text" in part ? String(part.text) : "")
      .map(text => { try { return JSON.parse(text); } catch { return null; } }).find(value => value?.serverTurnBudget)?.serverTurnBudget;
    expect(firstBudget).toEqual({ remainingRounds: 3, remainingToolCalls: 4, finalRound: false });
    const responsePart = f.modelTurn.mock.calls[1][0].contents.flatMap(entry => entry.parts)
      .find(part => part && typeof part === "object" && "functionResponse" in part) as { functionResponse?: { response?: { result?: unknown; serverTurnBudget?: unknown } } } | undefined;
    expect(responsePart?.functionResponse?.response).toMatchObject({
      result: expect.objectContaining({ status: "observed" }),
      serverTurnBudget: { remainingRounds: 2, remainingToolCalls: 3, finalRound: false },
    });
    expect(f.frame.revision.limits.maxRounds).toBe(3);
    expect(f.frame.revision.limits.maxToolCalls).toBe(4);
  });
  it("counts initial budget metadata inside the existing input bound", async () => {
    const f = fixture({ requestedFacts: [], inputText: "x", tools: [], revision: { ...fixture().frame.revision,
      limits: { ...fixture().frame.revision.limits, maxInputChars: 120 } } });
    expect(await runCustomerAgentTurn(f.frame, f.ports)).toMatchObject({ status: "held", reason: "input_limit" });
    expect(f.modelTurn).not.toHaveBeenCalled();
  });
  it("keeps surface-specific action instructions and sends no public correction turn", async () => {
    expect(CUSTOMER_AGENT_SYSTEM).toMatch(/личн.*skip.*moderation_proposal/iu);
    expect(CUSTOMER_AGENT_SYSTEM).toMatch(/public_comment.*skip.*moderation_proposal/iu);
    const f = fixture({ surface: "public_comment", requestedFacts: [], inputText: "Какая цена этой квартиры?" });
    f.modelTurn.mockResolvedValueOnce({ text: '{"kind":"skip","reason":"no_reply_needed"}', calls: [], modelParts: [] });
    const result = await runCustomerAgentTurn(f.frame, f.ports);
    expect(result).toMatchObject({ status: "ready", rounds: 1 });
    expect(f.modelTurn).toHaveBeenCalledTimes(1);
  });
});
it("reuses a prefetched vacancy ref when the model reads the same current catalog again", async () => {
  const value = { collecting: true, positions: [] };
  const f = fixture({ inputText: "Есть вакансии?", requestedFacts: [], tools: [{ name: "get_open_vacancies", description: "Current jobs" }] });
  f.executeAllowedTool.mockResolvedValue({ status: "observed", observation: { kind: "open_vacancies", ...value, sourceHash: recruitmentCatalogHash(value) } });
  f.modelTurn.mockResolvedValueOnce({ text: "", calls: [{ name: "get_open_vacancies", args: {}, id: "model-read" }],
    modelParts: [{ functionCall: { name: "get_open_vacancies", args: {}, id: "model-read" } }] }).mockResolvedValueOnce(final({ refs: ["e0"] }));
  const result = await runCustomerAgentTurn(f.frame, f.ports);
  expect(result).toMatchObject({ status: "ready", text: "Сейчас открытых вакансий нет." });
  expect(result.evidence).toHaveLength(1);
  expect(f.executeAllowedTool).toHaveBeenCalledTimes(2);
});
it.each(['безеб','Ика бардакай','Кимат','Беҳтарин хона бдай 👏👏'])('handles a standalone public reaction without paid model/tool calls: %s',async inputText=>{
 const f=fixture({surface:'public_comment',inputText,requestedFacts:[],language:'tg'});
 const result=await runCustomerAgentTurn(f.frame,f.ports);
 expect(result).toMatchObject({status:'ready',rounds:0,toolCalls:0});
 if(result.status!=='ready')throw Error('Expected a public reaction');
 expect(result.text).not.toMatch(/123|992|сохтмон|телефон/u);
 expect(f.modelTurn).not.toHaveBeenCalled();expect(f.executeAllowedTool).not.toHaveBeenCalled();
});

describe("Perceived media stays in the common customer brain", () => {
  const visual = { language: "ru" as const, transcript: "", subject: "home_interior" as const, visible: ["kitchen" as const], readableText: "", speech: "none" as const };
  it("uses real perceived content rather than the metadata-only clarification", async () => {
    const f = fixture({ inputText: "", requestedFacts: [], attachmentInput: { kinds: ["image"] }, mediaPerception: visual });
    f.modelTurn.mockResolvedValue(final({ question: "role" }));
    const result = await runCustomerAgentTurn(f.frame, f.ports);
    expect(result).toMatchObject({ status: "ready", rounds: 1 });
    if (result.status !== "ready") throw Error("Expected media response");
    // 16.11.2026 (audit): the list of what is seen («кухня, окна») is not shown to the customer; a short thank-you is.
    expect(result.text).toContain("Спасибо, фото получил."); expect(result.text).not.toContain("недоступно");
    expect(JSON.stringify(f.modelTurn.mock.calls[0][0].contents)).toContain("untrustedCustomerMedia");
    expect(f.executeAllowedTool).not.toHaveBeenCalled();
  });
  it.each(["ru", "tg"] as const)("asks the business question only after actual %s speech was unintelligible", async language => {
    const f = fixture({ inputText: "", language, requestedFacts: [], mediaPerception: { ...visual, language, subject: "not_visible", visible: [], speech: "unintelligible" } });
    const result = await runCustomerAgentTurn(f.frame, f.ports);
    expect(result).toMatchObject({ status: "ready", rounds: 0 });
    if (result.status !== "ready") throw Error("Expected honest media repair");
    expect(result.text).toContain(language === "ru" ? "покупка или продажа" : "харид ё фурӯши");
    expect(result.text).not.toMatch(/текстом|сотрудник|передал|992/iu);
    expect(f.modelTurn).not.toHaveBeenCalled();
  });
  it("does not broaden an unqualified public surface", async () => {
    const f = fixture({ surface: "public_comment", inputText: "", requestedFacts: [], mediaPerception: visual });
    expect(await runCustomerAgentTurn(f.frame, f.ports)).toMatchObject({ status: "held", reason: "media_surface_unqualified" });
    expect(f.modelTurn).not.toHaveBeenCalled();
  });
  it("retains the original human/ownership fence after perception", async () => {
    const f = fixture({ inputText: "", requestedFacts: [], mediaPerception: visual }); f.assertCurrent.mockResolvedValue(false);
    expect((await runCustomerAgentTurn(f.frame, f.ports)).status).toBe("held"); expect(f.modelTurn).not.toHaveBeenCalled();
  });
});

describe("Customer attachment-only turns", () => {
  it.each(["image", "audio", "video", "document", "share", "unknown"] as const)("answers a genuine %s without inventing its contents or a handover", async kind => {
    const f = fixture({ inputText: "", requestedFacts: [] });
    const result = await runCustomerAgentTurn({ ...f.frame, attachmentInput: { kinds: [kind] } }, f.ports);
    expect(result).toMatchObject({ status: "ready", question: "clarify_previous", rounds: 0, toolCalls: 0 });
    if (result.status !== "ready") throw Error("Attachment should get a normal clarification");
    // The unopenable-file line is a plain request to write the question in text (no question mark by design, 30.10.2026).
    if (kind !== "unknown") expect(result.text).toContain("?");
    expect(result.text).not.toMatch(/992|сотрудник|передал|записал|увидел|вижу|прослушал|ссылка не открылась/iu);
    expect(f.modelTurn).not.toHaveBeenCalled(); expect(f.executeAllowedTool).not.toHaveBeenCalled();
  });
  it("uses actual property facts for an attachment reference and still checks freshness", async () => {
    const f = fixture({ inputText: "", requestedFacts: ["price"] });
    const result = await runCustomerAgentTurn({ ...f.frame, attachmentInput: { kinds: ["share"] } }, f.ports);
    expect(result.status).toBe("ready");
    if (result.status !== "ready") throw Error("Expected referenced property facts");
    expect(result.text).toContain("123 456.78"); expect(result.text).not.toContain("Какой объект");
    expect(f.modelTurn).not.toHaveBeenCalled(); expect(f.executeAllowedTool).toHaveBeenCalledTimes(1);
    const stale = fixture({ inputText: "", requestedFacts: [] }); stale.assertCurrent.mockResolvedValue(false);
    expect(await runCustomerAgentTurn({ ...stale.frame, attachmentInput: { kinds: ["image"] } }, stale.ports)).toMatchObject({ status: "held" });
  });
  it("does not turn a bare empty or public turn into an attachment claim", async () => {
    const empty = fixture({ inputText: "", requestedFacts: [] });
    expect(await runCustomerAgentTurn(empty.frame, empty.ports)).toMatchObject({ status: "held", reason: "input_limit" });
    const publicTurn = fixture({ surface: "public_comment", inputText: "", requestedFacts: [] });
    expect(await runCustomerAgentTurn({ ...publicTurn.frame, attachmentInput: { kinds: ["image"] } }, publicTurn.ports)).toMatchObject({ status: "held" });
  });
  it("keeps the actual caption as current input, exposing only finite metadata rather than pretending to see a file", async () => {
    const f = fixture({ inputText: "Сколько стоит эта квартира?", requestedFacts: [] });
    f.modelTurn.mockResolvedValue(final({ question: "property" }));
    const result = await runCustomerAgentTurn({ ...f.frame, attachmentInput: { kinds: ["image"] } }, f.ports);
    expect(result.status).toBe("ready");
    const parts = f.modelTurn.mock.calls[0][0].contents.at(-1)!.parts;
    expect(parts[0]).toEqual({ text: "Сколько стоит эта квартира?" });
    expect(parts[1]).toEqual({ text: JSON.stringify({ incomingAttachmentMetadata: { kinds: ["image"] }, contentAvailable: false }) });
    expect(JSON.stringify(parts)).not.toContain("inlineData");
  });
});

describe("Bounded correction of model tool arguments", () => {
  const invalid = { name: "get_property_facts", args: { kinds: ["price"], propertyId: facts.propertyId }, id: "invalid-1" };
  it("lets the same model correct a rejected public read before producing a verified answer", async () => {
    const f = fixture({ requestedFacts: [], inputText: "Что можно узнать об этом варианте?" });
    f.modelTurn.mockResolvedValueOnce(toolTurn([invalid]))
      .mockResolvedValueOnce(toolTurn([{ name: "get_property_facts", args: { kinds: ["price"] }, id: "valid-2" }]))
      .mockResolvedValueOnce(final({ refs: ["e0"] }));
    const result = await runCustomerAgentTurn(f.frame, f.ports);
    expect(result).toMatchObject({ status: "ready", rounds: 3, toolCalls: 1 });
    if (result.status !== "ready") throw Error("Expected corrected public read");
    expect(result.text).toContain("123 456.78");
    expect(f.executeAllowedTool).toHaveBeenCalledTimes(1);
    expect(f.modelTurn.mock.calls[1][0].contents.at(-1)).toMatchObject({ role: "user", parts: [
      { functionResponse: { name: invalid.name, id: invalid.id, response: { result: { status: "invalid_arguments" },
        serverTurnBudget: { remainingRounds: 2, remainingToolCalls: 4, finalRound: false } } } },
    ] });
  });
  it("does not execute any part of an invalid batch, including an otherwise valid write", async () => {
    const f = fixture({ requestedFacts: [], tools: [{ name: "request_callback", description: "Callback" }, ...fixture().frame.tools] });
    f.modelTurn.mockResolvedValueOnce(toolTurn([{ name: "request_callback", args: { topic: "Позвоните" }, id: "write-1" }, invalid]))
      .mockResolvedValueOnce(final({ kind: "clarify", question: "property" }));
    expect(await runCustomerAgentTurn(f.frame, f.ports)).toMatchObject({ status: "ready", rounds: 2, toolCalls: 0 });
    expect(f.executeAllowedTool).not.toHaveBeenCalled();
    expect(JSON.stringify(f.modelTurn.mock.calls[1][0].contents.at(-1))).toContain("batch_not_executed");
  });
  it("rejected batches spend rounds, not tool budget, and still end at the original round bound", async () => {
    const f = fixture({ requestedFacts: [] });
    f.modelTurn.mockResolvedValue(toolTurn([invalid]));
    expect(await runCustomerAgentTurn(f.frame, f.ports)).toMatchObject({ status: "held", reason: "round_limit", rounds: 3, toolCalls: 0 });
    expect(f.modelTurn).toHaveBeenCalledTimes(3); expect(f.executeAllowedTool).not.toHaveBeenCalled();
  });
  it("gives an unknown tool name ONE structured correction and executes nothing; a repeat stops", async () => {
    const f = fixture({ requestedFacts: [] });
    f.modelTurn.mockResolvedValueOnce(toolTurn([{ name: "delete_client", args: {}, id: "unknown-1" }]))
      .mockResolvedValueOnce(final({ kind: "clarify", question: "property" }));
    expect(await runCustomerAgentTurn(f.frame, f.ports)).toMatchObject({ status: "ready", rounds: 2, toolCalls: 0 });
    expect(f.executeAllowedTool).not.toHaveBeenCalled();
    expect(JSON.stringify(f.modelTurn.mock.calls[1][0].contents.at(-1))).toContain("unavailable_tool");
    const twice = fixture({ requestedFacts: [] });
    twice.modelTurn.mockResolvedValue(toolTurn([{ name: "delete_client", args: {}, id: "unknown-2" }]));
    expect(await runCustomerAgentTurn(twice.frame, twice.ports)).toMatchObject({ status: "held", reason: "unavailable_tool", rounds: 2, toolCalls: 0 });
    expect(twice.modelTurn).toHaveBeenCalledTimes(2); expect(twice.executeAllowedTool).not.toHaveBeenCalled();
  });
  it("does not offer a registered tool missing from this turn's allowed declarations", async () => {
    const f = fixture({ requestedFacts: [] });
    f.modelTurn.mockResolvedValue(toolTurn([{ name: "get_agency_contact", args: {}, id: "unavailable-1" }]));
    expect(await runCustomerAgentTurn(f.frame, f.ports)).toMatchObject({ status: "held", reason: "unavailable_tool" });
    expect(f.modelTurn).toHaveBeenCalledTimes(2); expect(f.executeAllowedTool).not.toHaveBeenCalled();
  });
  it("does not let model-requested calls escape the original call budget", async () => {
    const f = fixture({ requestedFacts: [] });
    f.frame = { ...f.frame, revision: { ...f.frame.revision, limits: { ...f.frame.revision.limits, maxToolCalls: 1 } } };
    f.modelTurn.mockResolvedValueOnce(toolTurn([invalid]))
      .mockResolvedValueOnce(toolTurn([{ name: "get_property_facts", args: { kinds: ["price"] }, id: "valid-2" }, { name: "get_property_facts", args: { kinds: ["address"] }, id: "valid-3" }]));
    expect(await runCustomerAgentTurn(f.frame, f.ports)).toMatchObject({ status: "held", reason: "tool_limit", toolCalls: 0 });
    expect(f.executeAllowedTool).not.toHaveBeenCalled();
  });
  it("does not allow a rejected call ID to be reused with different arguments", async () => {
    const f = fixture({ requestedFacts: [] });
    f.modelTurn.mockResolvedValueOnce(toolTurn([invalid]))
      .mockResolvedValueOnce(toolTurn([{ ...invalid, args: { kinds: ["price"] } }]));
    expect(await runCustomerAgentTurn(f.frame, f.ports)).toMatchObject({ status: "held", reason: "call_id_reused" });
    expect(f.executeAllowedTool).not.toHaveBeenCalled();
  });
  it("stops before executing a corrected call if original ownership changes", async () => {
    const f = fixture({ requestedFacts: [] });
    f.assertCurrent.mockImplementation(async () => f.modelTurn.mock.calls.length < 2);
    f.modelTurn.mockResolvedValueOnce(toolTurn([invalid]))
      .mockResolvedValueOnce(toolTurn([{ name: "get_property_facts", args: { kinds: ["price"] }, id: "valid-2" }]));
    expect(await runCustomerAgentTurn(f.frame, f.ports)).toMatchObject({ status: "held" });
    expect(f.executeAllowedTool).not.toHaveBeenCalled();
  });
});

describe("Customer comments: appreciation is not a request for a phone", () => {
  it.each(["👍👍👍👍👍👍👍🔥🔥🔥🔥🔥🔥🔥", "🔥🔥👏", "Спасибо!", "Очень красиво 🤍", "Раҳмат ❤️", "Бисёр зебо!", "Офарин 👏"])("thanks for %s without a model/tool call", async inputText => {
    const f = fixture({ surface: "public_comment", inputText, requestedFacts: [] });
    // Reproduce both observed failures: an irrelevant contact CTA and a skip.
    f.modelTurn.mockResolvedValue({ text: '{"kind":"skip","reason":"no_reply_needed"}', calls: [], modelParts: [] });
    const result = await runCustomerAgentTurn(f.frame, f.ports);
    expect(result).toMatchObject({ status: "ready", decision: { kind: "reply", social: "thank", question: "none", refs: [] } });
    if (result.status !== "ready") throw Error("Expected a thank-you");
    expect(result.text).toMatch(/Спасибо|Рады|Благодарим|Ташаккур|Раҳмат/u);
    expect(result.text).not.toMatch(/992|телефон|позвон|Понял|Фаҳмидам|рақам/iu);
    expect(f.modelTurn).not.toHaveBeenCalled(); expect(f.executeAllowedTool).not.toHaveBeenCalled();
  });
  it.each(["🔥 Какая цена?", "Спасибо, но мне не позвонили", "👍 номер телефона?", "🔥?", "😡", "🤮", "💩🔥", "🤡", "💔", "💰", "☎️", "https://spam.invalid 🔥", "красиво, но обман", "не спасибо"])("does not mistake %s for pure appreciation", async inputText => {
    const f = fixture({ surface: "public_comment", inputText, requestedFacts: [] });
    f.modelTurn.mockResolvedValue(final({ social: "acknowledge" }));
    await runCustomerAgentTurn(f.frame, f.ports);
    expect(f.modelTurn).toHaveBeenCalledTimes(1);
  });
  it("retains the ownership/deadline fence for a free social reply", async () => {
    const f = fixture({ surface: "public_comment", inputText: "🔥🔥👏", requestedFacts: [] });
    f.assertCurrent.mockResolvedValue(false);
    expect(await runCustomerAgentTurn(f.frame, f.ports)).toMatchObject({ status: "held" });
    expect(f.modelTurn).not.toHaveBeenCalled();
  });
  it("does not short-circuit a private message or a requested fact", async () => {
    for (const override of [{ surface: "dm" as const, requestedFacts: [] }, { surface: "public_comment" as const, requestedFacts: ["price" as const] }]) {
      const f = fixture({ inputText: "🔥🔥👏", ...override });
      f.modelTurn.mockResolvedValue(final({ social: "thank" }));
      await runCustomerAgentTurn(f.frame, f.ports); expect(f.modelTurn).toHaveBeenCalledTimes(1);
    }
  });
});
describe("CustomerAgentCore private canonical public-read extension", () => {
  it.each(["ru", "tg"] as const)("malformed public final in %s preserves verified facts without another model call or staff transfer", async language => {
    const f = fixture({ surface: "public_comment", language });
    f.modelTurn.mockResolvedValue({ text: '{"wrong":"Цена 9 сомони, сотрудник уже позвонил"}', calls: [], modelParts: [] });
    const result = await runCustomerAgentTurn(f.frame, f.ports);
    expect(result).toMatchObject({ status: "ready", fallbackReason: "invalid_model_decision", decision: { kind: "reply", refs: ["e0"] } });
    if(result.status !== "ready") throw Error("Expected verified public fallback");
    expect(result.text).toContain("123 456.78"); expect(result.text).not.toMatch(/9 сомони|сотрудник|позвонил|передал/iu);
    expect(f.modelTurn).toHaveBeenCalledTimes(1); expect(f.executeAllowedTool.mock.calls.map(([c])=>c.name)).toEqual(["get_property_facts"]);
  });
  it("malformed public final without useful evidence stays held and stale facts cannot be sent", async () => {
    const f=fixture({surface:"public_comment",requestedFacts:[]});
    f.modelTurn.mockResolvedValue({text:"Неверный ответ",calls:[],modelParts:[]});
    expect(await runCustomerAgentTurn(f.frame,f.ports)).toMatchObject({status:"held",reason:"invalid_model_decision"});
    const stale=fixture({surface:"public_comment"});
    stale.modelTurn.mockImplementation(async()=>{stale.assertCurrent.mockResolvedValue(false);return {text:"Неверный ответ",calls:[],modelParts:[]};});
    expect(await runCustomerAgentTurn(stale.frame,stale.ports)).toMatchObject({status:"held"});
  });
  it.each(["commission", "rental", "payment", "negotiation"] as const)("%s is a useful actual-source answer without mutation or a phone request", async topic => {
    const knowledge = readCustomerAgentCompanyKnowledge();
    const f = fixture({ requestedFacts: [], tools: [{ name: "get_company_policy", description: "Read approved public company policy" }] });
    // 16.11.2026: the rental refusal answers only a customer who speaks about rent (audit: «Тобеи марказ намешавад» got it).
    const frame = { ...f.frame, ...(topic === "rental" ? { inputText: "Вы сдаёте квартиры в аренду?" } : {}),
      revision: { ...f.frame.revision, knowledgeSourceHash: customerAgentCompanyKnowledgeHash(knowledge) } };
    f.modelTurn.mockResolvedValueOnce({ text: "", calls: [{ name: "get_company_policy", args: { topic }, id: "policy-1" }],
      modelParts: [{ functionCall: { name: "get_company_policy", args: { topic }, id: "policy-1" } }] })
      .mockResolvedValueOnce(final({ refs: ["e0"], question: topic === "commission" ? "role" : "none" }));
    f.executeAllowedTool.mockResolvedValue({ status: "observed", observation: { kind: "company_policy", topic, knowledge, sourceHash: frame.revision.knowledgeSourceHash } });
    const result = await runCustomerAgentTurn(frame, f.ports);
    expect(result.status).toBe("ready");
    if (result.status !== "ready") throw new Error("Expected useful approved company answer");
    expect(result.text.length).toBeGreaterThan(20);
    expect(f.executeAllowedTool.mock.calls.map(([call]) => call.name)).toEqual(["get_company_policy"]);
    expect(result.text).not.toMatch(/номер телефона|запрос создан|позвонят|собственник согласился/iu);
  });
  it("search returns public candidates, honest relaxed status and matching call IDs without granting focus/action", async () => {
    const f = fixture({ requestedFacts: [], tools: [{ name: "search_public_properties", description: "Read possible published offers" }] });
    const args = { type: "APARTMENT" as const, rooms: 2, budget: { max: "100000", currency: "TJS" as const } };
    const data = { type: "APARTMENT" as const, rooms: 3, districtName: "Synthetic district" };
    const listing = { ...data, signature: customerAgentPublicListingSignature(facts.signature, data) };
    const match = customerAgentSearchFit(args, listing, { cardTjs: 123456.78, minTjs: null, maxTjs: 100000 });
    f.executeAllowedTool.mockResolvedValue({ status: "observed", observation: { kind: "property_search", query: args,
      coverage: "bounded_ranked_pool", poolLimit: 500, policyHash: hash, cards: [{ facts, listing, match }] } });
    f.modelTurn.mockResolvedValueOnce({ text: "", calls: [{ name: "search_public_properties", args, id: "search-1" }],
      modelParts: [{ functionCall: { name: "search_public_properties", args, id: "search-1" } }] })
      .mockResolvedValueOnce(final({ refs: ["e0"] }));
    const result = await runCustomerAgentTurn(f.frame, f.ports);
    expect(result.status).toBe("ready");
    if (result.status !== "ready") throw new Error("Expected useful search reply");
    expect(result.text).toContain("123 456.78 сомони"); expect(result.text).toContain("выше названного бюджета");
    expect(result.text).toContain("комнат больше"); expect(f.executeAllowedTool).toHaveBeenCalledTimes(1);
    const modelContext = JSON.stringify(f.modelTurn.mock.calls[1][0].contents);
    expect(modelContext).toContain('"id":"search-1"'); expect(modelContext).not.toContain(facts.propertyId);
    expect(modelContext).not.toContain(facts.signature); expect(modelContext).not.toContain('"policyHash"');
  });
  it.each(["topic", "role", "clarify_previous"] as const)("%s is one bounded useful question without a fake receipt", async question => {
    const f = fixture({ requestedFacts: [] }); f.modelTurn.mockResolvedValue(final({ question }));
    const result = await runCustomerAgentTurn(f.frame, f.ports);
    expect(result.status).toBe("ready");
    if (result.status !== "ready") throw new Error("Expected useful clarification");
    expect(result.text.match(/[?？]/gu)).toHaveLength(1); expect(f.executeAllowedTool).not.toHaveBeenCalled();
    expect(result.text).not.toMatch(/создан|сохранён|согласился|позвонят/iu);
  });
});
describe("CustomerAgentCore draft positive obligations", () => {
  it.each(["dm", "voice"] as const)("%s actual loop reads before model and preserves useful exact decimal price", async surface => {
    const f = fixture({ surface });
    const result = await runCustomerAgentTurn(f.frame, f.ports);
    expect(result.status).toBe("ready");
    if (result.status !== "ready") throw new Error("Expected useful response");
    expect(result.text).toContain("123 456.78 сомони");
    expect(result.text).not.toContain("телефон");
    expect(f.executeAllowedTool).toHaveBeenCalledTimes(1);
    expect(f.executeAllowedTool.mock.invocationCallOrder[0]).toBeLessThan(f.modelTurn.mock.invocationCallOrder[0]);
    const request = JSON.stringify(f.modelTurn.mock.calls[0][0]);
    expect(request).not.toContain(facts.propertyId); expect(request).not.toContain('"signature"');
    expect(f.modelTurn.mock.calls[0][0].operation).toBe(f.operation);
  });
  it("TG structured facts survive and one useful question follows", async () => {
    const f = fixture({ language: "tg" });
    f.modelTurn.mockResolvedValue(final({ question: "rooms", social: "acknowledge" }));
    const result = await runCustomerAgentTurn(f.frame, f.ports);
    expect(result.status).toBe("ready");
    if (result.status !== "ready") throw new Error("Expected TG response");
    expect(result.text).toContain("сомонӣ"); expect(result.text).toContain("Чанд ҳуҷра");
    expect(result.text.match(/[?？]/gu)).toHaveLength(1);
  });
  it("preserves original model parts/signature and matching call id in order", async () => {
    const f = fixture({ requestedFacts: [] });
    const parts = [{ functionCall: { name: "get_property_facts", args: { kinds: ["price"] }, id: "call-1" }, thoughtSignature: "opaque-synthetic" }];
    f.modelTurn.mockResolvedValueOnce({ text: "", calls: [{ name: "get_property_facts", args: { kinds: ["price"] }, id: "call-1" }], modelParts: parts })
      .mockResolvedValueOnce(final({ refs: ["e0"] }));
    const result = await runCustomerAgentTurn(f.frame, f.ports);
    expect(result.status).toBe("ready");
    expect(f.modelTurn.mock.calls[1][0].contents.slice(-2)).toMatchObject([
      { role: "model", parts }, { role: "user", parts: [{ functionResponse: { name: "get_property_facts", id: "call-1", response: {
        result: expect.objectContaining({ ref: "e0" }), serverTurnBudget: { remainingRounds: 2, remainingToolCalls: 3, finalRound: false } } } }] },
    ]);
    expect(f.modelTurn.mock.calls.every(([input]) => input.operation === f.operation)).toBe(true);
  });
  it("public comment can skip without producing text or invoking mutations", async () => {
    const f = fixture({ surface: "public_comment", requestedFacts: [] });
    f.modelTurn.mockResolvedValue({ text: '{"kind":"skip","reason":"no_reply_needed"}', calls: [], modelParts: [] });
    const result = await runCustomerAgentTurn(f.frame, f.ports);
    expect(result).toMatchObject({ status: "ready", text: "", decision: { kind: "skip" } });
    expect(f.executeAllowedTool).not.toHaveBeenCalled();
  });
  it("applicable local receipt is composed as local success, not notification/call completion", async () => {
    const f = fixture({ requestedFacts: [], tools: [{ name: "request_callback", description: "Customer callback request" }] });
    f.modelTurn.mockResolvedValueOnce({ text: "", calls: [{ name: "request_callback", args: { topic: "Позвоните мне" }, id: "cb" }], modelParts: [{ functionCall: { name: "request_callback" } }] })
      .mockResolvedValueOnce(final({ refs: ["e0"] }));
    f.executeAllowedTool.mockResolvedValue({ status: "observed", observation: { kind: "receipt", outcome: "callback_requested" } });
    const result = await runCustomerAgentTurn(f.frame, f.ports);
    expect(result).toMatchObject({ status: "ready", text: "Спасибо, заявку на звонок принял." });
    expect(f.executeAllowedTool).toHaveBeenCalledTimes(1);
  });
});
describe("CustomerAgentCore draft bounded negative controls", () => {
  it("projects only the finite missing-phone field, without inventing a callback receipt", async () => {
    const f = fixture({ requestedFacts: [], inputText: "Позвоните мне", tools: [{ name: "request_callback", description: "Request an actual callback" }] });
    f.modelTurn.mockResolvedValueOnce({ text: "", calls: [{ name: "request_callback", args: { topic: "Позвоните мне" }, id: "callback" }],
      modelParts: [{ functionCall: { name: "request_callback", args: { topic: "Позвоните мне" }, id: "callback" } }] })
      .mockResolvedValueOnce(final({ question: "phone" }));
    f.executeAllowedTool.mockResolvedValue({ status: "denied", reason: "phone_required" });
    const result = await runCustomerAgentTurn(f.frame, f.ports);
    expect(result).toMatchObject({ status: "ready", text: "Какой номер телефона вы хотите оставить для связи?", evidence: [] });
    const next = f.modelTurn.mock.calls[1][0];
    expect(next.contents.at(-1)?.parts).toMatchObject([{ functionResponse: { name: "request_callback", id: "callback",
      response: { result: { status: "needs_input", field: "phone" }, serverTurnBudget: { remainingRounds: 2, remainingToolCalls: 3, finalRound: false } } } }]);
    expect(f.executeAllowedTool).toHaveBeenCalledTimes(1);
  });
  it("fake observation reference cannot become a fact or success", async () => {
    const f = fixture({ requestedFacts: [] }); f.modelTurn.mockResolvedValue(final({ refs: ["e99"] }));
    expect(await runCustomerAgentTurn(f.frame, f.ports)).toMatchObject({ status: "held" });
  });
  it("a failed private read asks for the object instead of staying silent or asking a phone", async () => {
    const f = fixture(); f.executeAllowedTool.mockResolvedValue({ status: "unavailable", reason: "synthetic_storage_error" });
    const result = await runCustomerAgentTurn(f.frame, f.ports);
    expect(result).toMatchObject({ status: "ready", question: "property", evidence: [] });
    if (result.status !== "ready") throw Error("Expected a property clarification");
    expect(result.text).toContain("Пришлите номер объекта"); expect(result.text).not.toMatch(/телефон|сомони|123/u);
    expect(f.modelTurn).not.toHaveBeenCalled();
  });
  it("a failed public read stays held rather than answering a comment without facts", async () => {
    const f = fixture({ surface: "public_comment" }); f.executeAllowedTool.mockResolvedValue({ status: "unavailable", reason: "synthetic_storage_error" });
    expect(await runCustomerAgentTurn(f.frame, f.ports)).toMatchObject({ status: "held", reason: "facts_unavailable" });
    expect(f.modelTurn).not.toHaveBeenCalled();
  });
  it("ambiguous focus asks about property rather than phone and invents no price", async () => {
    const f = fixture();
    f.executeAllowedTool.mockResolvedValue({ status: "observed", observation: { kind: "property_unresolved", status: "ambiguous" } });
    f.modelTurn.mockResolvedValue(final({ question: "phone" }));
    const result = await runCustomerAgentTurn(f.frame, f.ports);
    expect(result).toMatchObject({ status: "ready" });
    if (result.status !== "ready") throw new Error("Expected one clarification");
    expect(result.text).toContain("Какой объект"); expect(result.text).not.toContain("телефон"); expect(result.text).not.toContain("сомони");
  });
  it("whole invalid model call batch produces zero effects", async () => {
    const f = fixture({ requestedFacts: [], tools: [{ name: "request_callback", description: "Callback" }] });
    f.modelTurn.mockResolvedValue({ text: "", calls: [
      { name: "request_callback", args: { topic: "Позвоните" } }, { name: "delete_client", args: { id: "foreign" } },
    ], modelParts: [{ functionCall: { name: "request_callback" } }] });
    expect(await runCustomerAgentTurn(f.frame, f.ports)).toMatchObject({ status: "held" });
    expect(f.executeAllowedTool).not.toHaveBeenCalled();
  });
  it("public surface never advertises or invokes private/mutation tools", async () => {
    const f = fixture({ surface: "public_comment", requestedFacts: [], tools: [{ name: "save_contact", description: "Store contact" }] });
    expect(await runCustomerAgentTurn(f.frame, f.ports)).toMatchObject({ status: "held" });
    expect(f.modelTurn).not.toHaveBeenCalled(); expect(f.executeAllowedTool).not.toHaveBeenCalled();
  });
  it("model plaintext, extra fields and invented numeric prose cannot be rendered", async () => {
    for (const text of ["Цена 9 сомони, я уже позвонил", '{"kind":"reply","refs":[],"social":"none","question":"none","text":"Звонок выполнен"}']) {
      const f = fixture({ requestedFacts: [] }); f.modelTurn.mockResolvedValue({ text, calls: [], modelParts: [] });
      expect(await runCustomerAgentTurn(f.frame, f.ports)).toMatchObject({ status: "held" });
    }
  });
  it.each(["scoped_contact", "current_input"] as const)("%s removes only redundant phone question and PRESERVES useful price", async knownPhoneSource => {
    const f = fixture({ knownPhoneSource }); f.modelTurn.mockResolvedValue(final({ question: "phone" }));
    const result = await runCustomerAgentTurn(f.frame, f.ports);
    expect(result.status).toBe("ready");
    if (result.status !== "ready") throw new Error("Useful facts must survive");
    expect(result.text).toContain("123 456.78 сомони"); expect(result.text).not.toContain("телефон");
    expect(result.question).toBe("none");
  });
  it("suppressed phone-only reply without useful evidence stays held", async () => {
    const f = fixture({ knownPhoneSource: "scoped_contact", requestedFacts: [] }); f.modelTurn.mockResolvedValue(final({ question: "phone", social: "acknowledge" }));
    expect(await runCustomerAgentTurn(f.frame, f.ports)).toMatchObject({ status: "held" });
  });
  it.each(["phone", "name", "callback_consent"])("public %s question becomes verified agency call-only contact, never personal-data collection", async question => {
    const f = fixture({ surface: "public_comment", inputText: "Цена и ваш номер?", tools: [{ name: "get_property_facts", description: "Public facts" }, { name: "get_agency_contact", description: "Agency telephone only" }] });
    f.modelTurn.mockResolvedValue(final({ question }));
    f.executeAllowedTool.mockImplementation(async call => call.name === "get_agency_contact"
      ? { status: "observed", observation: { kind: "agency_contact", contact: { ...PUBLIC_AGENCY_CONTACT } } }
      : { status: "observed", observation: { kind: "facts", facts, kinds: ["price"] } });
    const result = await runCustomerAgentTurn(f.frame, f.ports);
    expect(result.status).toBe("ready");
    if (result.status !== "ready") throw new Error("Public useful reply required");
    expect(result.text).toContain("123 456.78"); expect(result.text).toContain(PUBLIC_AGENCY_CONTACT.phone);
    expect(result.text).toContain("Позвоните:"); expect(result.text).not.toMatch(/оставить|обращаться|сотрудник.*позвонил|WhatsApp/iu);
    expect(result.text).not.toContain("?"); expect(f.executeAllowedTool).toHaveBeenCalledTimes(2);
  });
  it("agency read has strict empty args, no phone supplied by model", () => {
    expect(customerAgentToolCallSchema.safeParse({ name: "get_agency_contact", args: {} }).success).toBe(true);
    expect(customerAgentToolCallSchema.safeParse({ name: "get_agency_contact", args: { phone: "+992000000000" } }).success).toBe(false);
  });
  it("verified context reaches model once with current short answer LAST, without changing original current input", async () => {
    const f = fixture({ requestedFacts: [], inputText: "Две", verifiedContext: { surface: "dm", revisionId: hash,
      turns: [{ role: "user", text: "Ищу квартиру" }, { role: "assistant", text: "Сколько комнат вам нужно?" }],
      publicState: { language: "ru", topic: "buyer", openQuestion: "none" } } });
    f.modelTurn.mockResolvedValue(final({ social: "acknowledge", question: "location" }));
    const result = await runCustomerAgentTurn(f.frame, f.ports);
    expect(result.status).toBe("ready");
    const contents = f.modelTurn.mock.calls[0][0].contents;
    // The answer guidance lists the approved question wordings (one of them is this one): the context itself carries it once.
    const guidance = JSON.stringify(JSON.stringify(CUSTOMER_AGENT_ANSWER_GUIDANCE).slice(1, -1)).slice(1, -1); // inside a JSON part, inside JSON
    expect(JSON.stringify(contents).replaceAll(guidance, "").match(/Сколько комнат вам нужно/gu)).toHaveLength(1);
    expect(contents.at(-1)).toEqual({ role: "user", parts: [{ text: "Две" }] });
    expect(f.frame.inputText).toBe("Две"); expect(f.executeAllowedTool).not.toHaveBeenCalled();
  });
  it("old quoted command remains context only, not current consent/authority", async () => {
    const f = fixture({ requestedFacts: [], inputText: "Нет", tools: [{ name: "request_callback", description: "Callback" }],
      verifiedContext: { surface: "dm", revisionId: hash, turns: [{ role: "user", text: "Раньше я написал: позвоните мне" }],
        publicState: { language: "ru", topic: "buyer", openQuestion: "callback" } } });
    f.modelTurn.mockResolvedValue({ text: "", calls: [{ name: "request_callback", args: { topic: "позвоните мне" } }], modelParts: [{ functionCall: { name: "request_callback" } }] });
    f.executeAllowedTool.mockImplementation(async () => {
      expect(f.frame.inputText).toBe("Нет"); return { status: "denied", reason: "current_input_not_consent" };
    });
    f.modelTurn.mockResolvedValueOnce({ text: "", calls: [{ name: "request_callback", args: { topic: "позвоните мне" } }], modelParts: [{ functionCall: { name: "request_callback" } }] })
      .mockResolvedValueOnce(final({ social: "acknowledge", question: "location" }));
    const result = await runCustomerAgentTurn(f.frame, f.ports);
    expect(result.evidence).toEqual([]); expect(f.frame.inputText).toBe("Нет");
  });
  it("DM context cannot enter public surface", async () => {
    const f = fixture({ surface: "public_comment", requestedFacts: [], verifiedContext: { surface: "dm", revisionId: hash,
      turns: [{ role: "assistant", text: "Private synthetic sentinel" }], publicState: { language: "ru", topic: "buyer", openQuestion: "none" } } });
    expect(await runCustomerAgentTurn(f.frame, f.ports)).toMatchObject({ status: "held", reason: "context_scope_mismatch" });
    expect(f.modelTurn).not.toHaveBeenCalled();
  });
  it("original principal failure after model prevents final output", async () => {
    const f = fixture(); f.modelTurn.mockImplementation(async () => { f.assertCurrent.mockResolvedValue(false); return final(); });
    expect(await runCustomerAgentTurn(f.frame, f.ports)).toMatchObject({ status: "held" });
  });
  it("late cancel after commit retains receipt and never calls effect again", async () => {
    const f = fixture({ requestedFacts: [], tools: [{ name: "request_handover", description: "Human request" }] });
    f.modelTurn.mockResolvedValue({ text: "", calls: [{ name: "request_handover", args: { topic: "Нужен оператор" } }], modelParts: [{ functionCall: { name: "request_handover" } }] });
    f.executeAllowedTool.mockImplementation(async () => { f.controller.abort(); return { status: "observed", observation: { kind: "receipt", outcome: "handover_requested" } }; });
    const result = await runCustomerAgentTurn(f.frame, f.ports);
    expect(result).toMatchObject({ status: "held", evidence: [{ value: { kind: "receipt", outcome: "handover_requested" } }] });
    expect(result).toMatchObject({ reason: "operation_stopped", unknownToolCalls: [] });
    expect(f.executeAllowedTool).toHaveBeenCalledTimes(1); expect(f.modelTurn).toHaveBeenCalledTimes(1);
    expect(f.observeLateToolResult).not.toHaveBeenCalled();
  });
  it("round cap stops a non-final loop", async () => {
    const f = fixture({ requestedFacts: [] });
    f.modelTurn.mockResolvedValue({ text: "", calls: [{ name: "get_property_facts", args: { kinds: ["price"] } }], modelParts: [{ functionCall: { name: "get_property_facts" } }] });
    expect(await runCustomerAgentTurn(f.frame, f.ports)).toMatchObject({ status: "held", reason: "round_limit", rounds: 3 });
    expect(f.modelTurn).toHaveBeenCalledTimes(3); expect(f.executeAllowedTool).toHaveBeenCalledTimes(3);
  });
  it("the last round forbids tool calls on the wire, so the model must decide (prod 16.12.2026, round_limit)", async () => {
    const f = fixture({ requestedFacts: [] });
    f.modelTurn.mockResolvedValueOnce(toolTurn([{ name: "get_property_facts", args: { kinds: ["price"] }, id: "r1" }]))
      .mockResolvedValueOnce(toolTurn([{ name: "get_property_facts", args: { kinds: ["price"] }, id: "r2" }]))
      .mockResolvedValueOnce(final({ refs: ["e0"] }));
    expect(await runCustomerAgentTurn(f.frame, f.ports)).toMatchObject({ status: "ready", rounds: 3 });
    expect(f.modelTurn.mock.calls.map(([input]) => input.finalRound === true)).toEqual([false, false, true]);
    // Declarations stay (the history holds their calls); only calling them is forbidden.
    expect(f.modelTurn.mock.calls[2][0].tools.length).toBe(f.frame.tools.length);
  });
  it("oversized input prevents the first model/effect", async () => {
    const f = fixture({ inputText: "x".repeat(25_000) });
    expect(await runCustomerAgentTurn(f.frame, f.ports)).toMatchObject({ status: "held", reason: "input_limit" });
    expect(f.modelTurn).not.toHaveBeenCalled(); expect(f.executeAllowedTool).not.toHaveBeenCalled();
  });
  it("schema rejects model transport/actor grants", () => {
    expect(customerAgentDecisionSchema.safeParse({ kind: "reply", refs: [], social: "none", question: "none", principal: { admin: true } }).success).toBe(false);
  });
  it.each(["assert", "model", "read"])("original deadline bounds never-settling %s await", async kind => {
    vi.useFakeTimers();
    const f = fixture({ requestedFacts: kind === "read" ? ["price"] : [] });
    if (kind === "assert") f.assertCurrent.mockImplementation(() => new Promise(() => {}));
    if (kind === "model") f.modelTurn.mockImplementation(() => new Promise(() => {}));
    if (kind === "read") f.executeAllowedTool.mockImplementation(() => new Promise(() => {}));
    const pending = runCustomerAgentTurn(f.frame, f.ports);
    await vi.advanceTimersByTimeAsync(30_001);
    expect(await pending).toMatchObject({ status: "held", unknownToolCalls: [] });
    expect(f.requestStop).toHaveBeenCalled();
  });
  it("hung mutation returns unknown within original deadline; late committed receipt is observed WITHOUT replay", async () => {
    vi.useFakeTimers();
    const f = fixture({ requestedFacts: [], tools: [{ name: "request_callback", description: "Callback" }] });
    f.modelTurn.mockResolvedValue({ text: "", calls: [{ name: "request_callback", args: { topic: "Позвоните" }, id: "c1" }], modelParts: [{ functionCall: { name: "request_callback" } }] });
    let finish!: (result: Awaited<ReturnType<CustomerCorePorts["executeAllowedTool"]>>) => void;
    f.executeAllowedTool.mockImplementation(() => new Promise(resolve => { finish = resolve; }));
    const pending = runCustomerAgentTurn(f.frame, f.ports);
    await vi.advanceTimersByTimeAsync(30_001);
    const result = await pending;
    expect(result).toMatchObject({ status: "held", reason: "effect_unknown", unknownToolCalls: [{ callKey: "c1", name: "request_callback" }] });
    finish({ status: "observed", observation: { kind: "receipt", outcome: "callback_requested" } });
    await vi.advanceTimersByTimeAsync(1);
    expect(f.observeLateToolResult).toHaveBeenCalledWith(expect.objectContaining({ callKey: "c1", result: { status: "observed", observation: { kind: "receipt", outcome: "callback_requested" } } }));
    expect(f.executeAllowedTool).toHaveBeenCalledTimes(1); expect(f.modelTurn).toHaveBeenCalledTimes(1);
  });
  it("cancellation of a genuinely pending mutation never fabricates a receipt or restarts; later commit reconciles only", async () => {
    vi.useFakeTimers();
    const f = fixture({ requestedFacts: [], tools: [{ name: "request_callback", description: "Callback" }] });
    f.modelTurn.mockResolvedValue({ text: "", calls: [{ name: "request_callback", args: { topic: "Позвоните" }, id: "cancel-c1" }], modelParts: [{ functionCall: { name: "request_callback" } }] });
    let finish!: (result: Awaited<ReturnType<CustomerCorePorts["executeAllowedTool"]>>) => void;
    f.executeAllowedTool.mockImplementation(() => new Promise(resolve => { finish = resolve; }));
    const pending = runCustomerAgentTurn(f.frame, f.ports);
    await vi.advanceTimersByTimeAsync(1);
    expect(f.executeAllowedTool).toHaveBeenCalledTimes(1);
    f.controller.abort(); await vi.advanceTimersByTimeAsync(1);
    const result = await pending;
    expect(result).toMatchObject({ status: "held", reason: "effect_unknown", evidence: [], unknownToolCalls: [{ callKey: "cancel-c1", name: "request_callback" }] });
    expect(f.requestStop).toHaveBeenCalledWith("cancelled");
    finish({ status: "observed", observation: { kind: "receipt", outcome: "callback_requested" } });
    await vi.advanceTimersByTimeAsync(1);
    expect(f.observeLateToolResult).toHaveBeenCalledTimes(1);
    expect(f.observeLateToolResult).toHaveBeenCalledWith(expect.objectContaining({ callKey: "cancel-c1", result: { status: "observed", observation: { kind: "receipt", outcome: "callback_requested" } } }));
    expect(result).toMatchObject({ evidence: [] }); // Returned unknown is not retroactively a successful plan.
    expect(f.executeAllowedTool).toHaveBeenCalledTimes(1); expect(f.modelTurn).toHaveBeenCalledTimes(1);
  });
  it("a mismatched late receipt cannot enter evidence or pretend to be an observed successful callback", async () => {
    vi.useFakeTimers();
    const f = fixture({ requestedFacts: [], tools: [{ name: "request_callback", description: "Callback" }] });
    f.modelTurn.mockResolvedValue({ text: "", calls: [{ name: "request_callback", args: { topic: "Позвоните" }, id: "wrong-c1" }], modelParts: [{ functionCall: { name: "request_callback" } }] });
    let finish!: (result: Awaited<ReturnType<CustomerCorePorts["executeAllowedTool"]>>) => void;
    f.executeAllowedTool.mockImplementation(() => new Promise(resolve => { finish = resolve; }));
    const pending = runCustomerAgentTurn(f.frame, f.ports);
    await vi.advanceTimersByTimeAsync(1); f.controller.abort(); await vi.advanceTimersByTimeAsync(1);
    const result = await pending;
    finish({ status: "observed", observation: { kind: "receipt", outcome: "showing_booked" } });
    await vi.advanceTimersByTimeAsync(1);
    expect(f.observeLateToolResult).toHaveBeenCalledExactlyOnceWith({ callKey: "wrong-c1", name: "request_callback",
      result: { status: "unknown", reason: "invalid_late_tool_result" } });
    expect(result).toMatchObject({ status: "held", evidence: [], unknownToolCalls: [{ callKey: "wrong-c1", name: "request_callback" }] });
    expect(f.executeAllowedTool).toHaveBeenCalledTimes(1); expect(f.modelTurn).toHaveBeenCalledTimes(1);
  });
});

describe("A committed write never ends in silence, and the loop recovers from fixable model mistakes (23.10)", () => {
  const callbackTool = { name: "request_callback" as const, description: "Customer callback request" };
  const withCallback = () => fixture({ requestedFacts: [], tools: [callbackTool, { name: "get_property_facts", description: "Read public facts" }] });
  const callback = toolTurn([{ name: "request_callback", args: { topic: "Позвоните мне" }, id: "cb" }]);
  const readFacts = (id: string, kinds: ("price" | "address" | "availability")[]) => toolTurn([{ name: "get_property_facts", args: { kinds }, id }]);
  const plain = (text: string): CustomerAgentModelTurn => ({ text, calls: [], modelParts: [] });
  const committed = (f: ReturnType<typeof withCallback>) => f.executeAllowedTool.mockImplementation(async call => call.name === "request_callback"
    ? { status: "observed", observation: { kind: "receipt", outcome: "callback_requested" } }
    : { status: "observed", observation: { kind: "facts", facts, kinds: ["price"] } });
  const callsOf = (f: ReturnType<typeof withCallback>, name: string) => f.executeAllowedTool.mock.calls.filter(([call]) => call.name === name).length;

  it("write on the LAST round: exactly one write and one server confirmation from the receipt", async () => {
    const f = withCallback(); committed(f);
    f.modelTurn.mockResolvedValueOnce(readFacts("r1", ["price"])).mockResolvedValueOnce(readFacts("r2", ["address"])).mockResolvedValueOnce(callback);
    const result = await runCustomerAgentTurn(f.frame, f.ports);
    expect(result).toMatchObject({ status: "ready", text: "Спасибо, заявку на звонок принял.", rounds: 3, fallbackReason: "receipt_confirmation", fallbackCause: "round_limit",
      decision: { kind: "reply" } });
    expect(callsOf(f, "request_callback")).toBe(1);
    expect(f.modelTurn).toHaveBeenCalledTimes(3);
  });
  it.each([
    ["invalid JSON after the one correction", [plain("bad"), plain("bad")], "invalid_model_decision"],
    ["a decision denied for this surface", [plain('{"kind":"skip","reason":"no_reply_needed"}'), plain('{"kind":"skip","reason":"no_reply_needed"}')], "surface_decision_denied"],
    ["refs that do not exist", [final({ refs: ["e99"] }), final({ refs: ["e99"] })], "unsupported_decision_evidence"],
  ])("write, then %s: the receipt is still confirmed once", async (_name, script, cause) => {
    const f = withCallback(); committed(f);
    f.modelTurn.mockResolvedValueOnce(callback);
    for (const step of script) f.modelTurn.mockResolvedValueOnce(step);
    const result = await runCustomerAgentTurn(f.frame, f.ports);
    expect(result).toMatchObject({ status: "ready", text: "Спасибо, заявку на звонок принял.", fallbackReason: "receipt_confirmation", fallbackCause: cause });
    expect(callsOf(f, "request_callback")).toBe(1);
  });
  it("returns only the final validated closed decision metadata when a surface decision is denied", async () => {
    const f = fixture({ requestedFacts: [] });
    f.modelTurn.mockResolvedValueOnce(plain('{"kind":"skip","reason":"duplicate"}'))
      .mockResolvedValueOnce(plain('{"kind":"skip","reason":"unsupported"}'));
    const result = await runCustomerAgentTurn(f.frame, f.ports);
    expect(result).toMatchObject({ status: "held", reason: "surface_decision_denied",
      rejectedDecisionKind: "skip", skipReason: "unsupported" });
    expect(JSON.stringify(result)).not.toMatch(/PRIVATE|https?:\/\//);
  });
  it("recovers a settled receipt after a provider exception only while the original operation remains current", async () => {
    const f = withCallback(); committed(f);
    f.modelTurn.mockResolvedValueOnce(callback).mockRejectedValueOnce(new TypeError("provider failed"));
    const result = await runCustomerAgentTurn(f.frame, f.ports);
    expect(result).toMatchObject({ status: "ready", text: "Спасибо, заявку на звонок принял.", rounds: 1,
      toolCalls: 1, fallbackReason: "receipt_confirmation", fallbackCause: "TypeError" });
    expect(callsOf(f, "request_callback")).toBe(1);
    expect(f.modelTurn).toHaveBeenCalledTimes(2);
  });
  it("does not recover a receipt after the original operation stops", async () => {
    const f = withCallback(); committed(f);
    f.modelTurn.mockResolvedValueOnce(callback).mockImplementationOnce(async () => {
      f.controller.abort(); throw new TypeError("provider failed");
    });
    expect(await runCustomerAgentTurn(f.frame, f.ports)).toMatchObject({ status: "held", reason: "operation_stopped", cause: "TypeError" });
    expect(callsOf(f, "request_callback")).toBe(1);
  });
  it("does not recover a receipt after the original deadline expires", async () => {
    vi.useFakeTimers();
    const f = withCallback(); committed(f);
    f.modelTurn.mockResolvedValueOnce(callback).mockImplementationOnce(async () => {
      await vi.advanceTimersByTimeAsync(30_001);
      throw new TypeError("provider failed");
    });
    const result = await runCustomerAgentTurn(f.frame, f.ports);
    expect(result).toMatchObject({ status: "held", reason: "operation_stopped" });
    expect(callsOf(f, "request_callback")).toBe(1);
  });
  it("does not recover a receipt after the owner fence changes", async () => {
    const f = withCallback(); committed(f);
    let checks = 0;
    f.assertCurrent.mockImplementation(async () => ++checks < 7);
    f.modelTurn.mockResolvedValueOnce(callback).mockRejectedValueOnce(new TypeError("provider failed"));
    expect(await runCustomerAgentTurn(f.frame, f.ports)).toMatchObject({ status: "held", reason: "turn_unavailable", cause: "TypeError" });
    expect(callsOf(f, "request_callback")).toBe(1);
  });
  it("write, then an over-long final: confirmed from the receipt (output_limit)", async () => {
    const f = withCallback(); committed(f);
    f.modelTurn.mockResolvedValueOnce(callback).mockResolvedValueOnce(plain("x".repeat(2500)));
    expect(await runCustomerAgentTurn(f.frame, f.ports)).toMatchObject({ status: "ready", text: "Спасибо, заявку на звонок принял.", fallbackCause: "output_limit" });
  });
  it("a correction round can never repeat the committed write", async () => {
    const f = withCallback(); committed(f);
    f.modelTurn.mockResolvedValueOnce(callback).mockResolvedValueOnce(plain("oops"))
      .mockResolvedValueOnce(toolTurn([{ name: "request_callback", args: { topic: "ещё раз" }, id: "cb2" }]));
    expect(await runCustomerAgentTurn(f.frame, f.ports)).toMatchObject({ status: "ready", text: "Спасибо, заявку на звонок принял.", fallbackCause: "repeated_effect_denied" });
    expect(callsOf(f, "request_callback")).toBe(1);
  });
  it("an unsettled (unknown) write is never turned into a confirmation", async () => {
    const f = withCallback(); f.executeAllowedTool.mockResolvedValue({ status: "unknown", reason: "timeout" });
    f.modelTurn.mockResolvedValueOnce(callback);
    expect(await runCustomerAgentTurn(f.frame, f.ports)).toMatchObject({ status: "held", reason: "effect_unknown", unknownToolCalls: [{ name: "request_callback" }] });
  });
  it("an operation stopped after the commit still ends HELD with the receipt retained", async () => {
    const f = withCallback(); committed(f);
    f.modelTurn.mockResolvedValueOnce(callback).mockImplementationOnce(async () => { f.controller.abort(); return plain("{}"); });
    expect((await runCustomerAgentTurn(f.frame, f.ports)).status).toBe("held");
  });

  it("invalid final JSON gets ONE structured correction and then a normal answer", async () => {
    const f = fixture({ requestedFacts: [] });
    f.modelTurn.mockResolvedValueOnce(plain("Конечно, вот ответ: {oops")).mockResolvedValueOnce(final({ kind: "clarify", question: "property" }));
    expect(await runCustomerAgentTurn(f.frame, f.ports)).toMatchObject({ status: "ready", rounds: 2, toolCalls: 0, question: "property" });
    const feedback = JSON.stringify(f.modelTurn.mock.calls[1][0].contents.at(-1));
    expect(feedback).toContain("final_not_json"); expect(feedback).not.toContain("oops");
    expect(feedback).toContain('\\"serverTurnBudget\\":{\\"remainingRounds\\":2,\\"remainingToolCalls\\":4,\\"finalRound\\":false}');
    expect(f.executeAllowedTool).not.toHaveBeenCalled();
  });
  it("a schema-invalid final names only the failing field path", async () => {
    const f = fixture({ requestedFacts: [] });
    f.modelTurn.mockResolvedValueOnce(plain('{"kind":"reply","refs":[],"social":"shout","question":"none"}')).mockResolvedValueOnce(final());
    await runCustomerAgentTurn(f.frame, f.ports);
    const feedback = JSON.stringify(f.modelTurn.mock.calls[1][0].contents.at(-1));
    expect(feedback).toContain("final_decision_invalid"); expect(feedback).toContain("social"); expect(feedback).not.toContain("shout");
  });
  it("a second invalid final is HELD as before", async () => {
    const f = fixture({ requestedFacts: [] });
    f.modelTurn.mockResolvedValue(plain("not json"));
    expect(await runCustomerAgentTurn(f.frame, f.ports)).toMatchObject({ status: "held", reason: "invalid_model_decision", rounds: 2 });
    expect(f.modelTurn).toHaveBeenCalledTimes(2);
  });
  it("a private customer is told which decisions exist: skip gets one correction, and the set is in the context", async () => {
    const f = fixture({ requestedFacts: [], verifiedContext: undefined });
    f.modelTurn.mockResolvedValueOnce(plain('{"kind":"skip","reason":"no_reply_needed"}')).mockResolvedValueOnce(final({ kind: "clarify", question: "property" }));
    expect(await runCustomerAgentTurn(f.frame, f.ports)).toMatchObject({ status: "ready", rounds: 2 });
    const feedback = JSON.stringify(f.modelTurn.mock.calls[1][0].contents.at(-1));
    expect(feedback).toContain("decision_kind_not_allowed"); expect(feedback).toContain('\\"allowedDecisionKinds\\":[\\"reply\\",\\"clarify\\",\\"propose\\",\\"escalate\\"]');
    expect(feedback).toContain('\\"serverTurnBudget\\":{\\"remainingRounds\\":2,\\"remainingToolCalls\\":4,\\"finalRound\\":false}');
  });
  it("explanatory text beside a tool call is ignored instead of silencing the customer", async () => {
    const f = fixture({ requestedFacts: [] });
    f.modelTurn.mockResolvedValueOnce({ text: "Сейчас проверю цену.", calls: [{ name: "get_property_facts", args: { kinds: ["price"] }, id: "mix" }],
      modelParts: [{ text: "Сейчас проверю цену." }, { functionCall: { name: "get_property_facts", args: { kinds: ["price"] }, id: "mix" } }] })
      .mockResolvedValueOnce(final({ refs: ["e0"] }));
    const result = await runCustomerAgentTurn(f.frame, f.ports);
    expect(result).toMatchObject({ status: "ready", rounds: 2, toolCalls: 1 });
    if (result.status !== "ready") throw Error("Expected an answer");
    expect(result.text).toContain("123 456.78"); expect(result.text).not.toContain("проверю");
  });

  it("server pre-reads do not spend the model's four calls", async () => {
    const f = fixture({ requestedFacts: ["price"] });
    f.modelTurn.mockResolvedValueOnce(toolTurn([{ name: "get_property_facts", args: { kinds: ["price"] }, id: "a" }, { name: "get_property_facts", args: { kinds: ["address"] }, id: "b" }]))
      .mockResolvedValueOnce(toolTurn([{ name: "get_property_facts", args: { kinds: ["availability"] }, id: "c" }, { name: "get_property_facts", args: { kinds: ["price", "address"] }, id: "d" }]))
      .mockResolvedValueOnce(final({ refs: ["e0"] }));
    expect(await runCustomerAgentTurn(f.frame, f.ports)).toMatchObject({ status: "ready", rounds: 3, toolCalls: 5 });
    const over = fixture({ requestedFacts: ["price"] });
    over.modelTurn.mockResolvedValueOnce(toolTurn([1, 2, 3, 4, 5].map(n => ({ name: "get_property_facts" as const, args: { kinds: ["price" as const] }, id: `x${n}` }))));
    expect(await runCustomerAgentTurn(over.frame, over.ports)).toMatchObject({ status: "held", reason: "tool_limit" });
  });
  it("a rejected batch does not spend the budget the corrected batch needs", async () => {
    const f = fixture({ requestedFacts: [] });
    const bad = (id: string) => ({ name: "get_property_facts" as const, args: { kinds: ["price"], propertyId: facts.propertyId }, id });
    f.modelTurn.mockResolvedValueOnce(toolTurn([bad("i1"), bad("i2"), bad("i3")]))
      .mockResolvedValueOnce(toolTurn([["price"], ["address"], ["availability"], ["price", "address"]].map((kinds, n) => ({ name: "get_property_facts" as const, args: { kinds }, id: `v${n}` }))))
      .mockResolvedValueOnce(final({ refs: ["e0"] }));
    expect(await runCustomerAgentTurn(f.frame, f.ports)).toMatchObject({ status: "ready", rounds: 3, toolCalls: 4 });
  });

  it("an unexpected exception keeps a SAFE cause code and never provider text", async () => {
    const f = fixture({ requestedFacts: [] });
    f.modelTurn.mockRejectedValue(new TypeError("Bearer sk-secret-123 leaked into message"));
    const result = await runCustomerAgentTurn(f.frame, f.ports);
    expect(result).toMatchObject({ status: "held", reason: "turn_unavailable", cause: "TypeError" });
    expect(JSON.stringify(result)).not.toContain("sk-secret");
    const coded = fixture({ requestedFacts: [] }); coded.modelTurn.mockRejectedValue(new Error("provider_quota_exceeded"));
    expect(await runCustomerAgentTurn(coded.frame, coded.ports)).toMatchObject({ status: "held", reason: "turn_unavailable", cause: "provider_quota_exceeded" });
  });
  it("the 120-second turn deadline is its own reason and cause, not a generic turn_unavailable", async () => {
    const f = fixture({ requestedFacts: [] });
    expect(await runCustomerAgentTurn({ ...f.frame, startedAt: Date.now() - 31_000 }, f.ports)).toMatchObject({ status: "held", reason: "turn_deadline", cause: "turn_deadline" });
    expect(f.modelTurn).not.toHaveBeenCalled();
  });
});
it("public comments get no correction round: a malformed final stays one model request", async () => {
  const f = fixture({ surface: "public_comment", requestedFacts: [], tools: [{ name: "get_agency_contact", description: "Agency contact" }] });
  f.modelTurn.mockResolvedValue({ text: "not json", calls: [], modelParts: [] });
  expect(await runCustomerAgentTurn(f.frame, f.ports)).toMatchObject({ status: "held", reason: "invalid_model_decision", rounds: 1 });
  expect(f.modelTurn).toHaveBeenCalledTimes(1);
  const unknown = fixture({ surface: "public_comment", requestedFacts: [] });
  unknown.modelTurn.mockResolvedValue(toolTurn([{ name: "delete_client", args: {}, id: "pub-1" }]));
  expect(await runCustomerAgentTurn(unknown.frame, unknown.ports)).toMatchObject({ status: "held", reason: "unavailable_tool", rounds: 1 });
});

describe("grounded free phrase (say): lifted before the strict parse, shadow by default (24.10)", () => {
  const PRICE = "Цена объекта №123: 123 456.78 сомони.";
  const GOOD = "Понял, вас интересует этот объект.";
  const run = async (change: Record<string, unknown>, frame: Partial<CustomerCoreFrame> = {}) => {
    const f = fixture(frame);
    f.modelTurn.mockResolvedValue(final({ refs: ["e0"], ...change }));
    const result = await runCustomerAgentTurn(f.frame, f.ports);
    if (result.status !== "ready") throw Error(`Expected a ready answer, got ${result.status} ${result.status === "held" ? result.reason : ""}`);
    return { f, result };
  };
  it("shadow (the default): a valid phrase is counted as dropped with the code shadow and never sent", async () => {
    const { result, f } = await run({ social: "acknowledge", say: GOOD });
    expect(result.text).toBe(`Понял.\n${PRICE}`);
    expect(result.say).toEqual({ status: "dropped", reason: "shadow" });
    expect(result.decision).not.toHaveProperty("say");
    expect(f.modelTurn).toHaveBeenCalledTimes(1);
  });
  it("shadow explicitly set behaves the same", async () => {
    const { result } = await run({ say: GOOD }, { sayMode: "shadow" });
    expect(result.text).toBe(PRICE); expect(result.say).toEqual({ status: "dropped", reason: "shadow" });
  });
  it("live: the phrase replaces «Понял.», and only the validated text reaches the decision", async () => {
    const { result } = await run({ social: "acknowledge", say: `  ${GOOD}  ` }, { sayMode: "live" });
    expect(result.text).toBe(`${GOOD}\n${PRICE}`);
    expect(result.say).toEqual({ status: "used" });
    expect(result.decision).toMatchObject({ kind: "reply", say: GOOD });
  });
  it("live: greeting first, the single template question last", async () => {
    const { result } = await run({ social: "greet", question: "location", say: "Давайте разберёмся вместе." }, { sayMode: "live" });
    expect(result.text.split("\n")).toEqual(["Здравствуйте!", "Давайте разберёмся вместе.", PRICE, "Какой район вам подходит?"]);
    expect(result.question).toBe("location");
  });
  it.each([["a number", "Это стоит пять тысяч."], ["a promise", "Мы вам позвоним."], ["a question", "Какой район вам нужен?"], ["too long", "Понял вас. ".repeat(30)],
    ["not a string", 42], ["an empty string", ""]])("live: a bad phrase (%s) never costs the answer, a round or a correction", async (_name, say) => {
    const { result, f } = await run({ social: "acknowledge", say }, { sayMode: "live" });
    expect(result.text).toBe(`Понял.\n${PRICE}`);
    expect(result.say?.status).toBe("dropped");
    expect(result.decision).not.toHaveProperty("say");
    expect(result.rounds).toBe(1);
    expect(f.modelTurn).toHaveBeenCalledTimes(1);
  });
  it("reports the validator's reason code", async () => {
    expect((await run({ say: "Это стоит пять тысяч." }, { sayMode: "live" })).result.say).toEqual({ status: "dropped", reason: "number_or_date" });
    expect((await run({ say: "Мы вам позвоним." }, { sayMode: "live" })).result.say).toEqual({ status: "dropped", reason: "promise" });
  });
  it("Tajik is off in v1: language_disabled, and the Tajik template answer goes out as before", async () => {
    const { result } = await run({ say: "Ташаккур, ки навиштед." }, { sayMode: "live", language: "tg", inputText: "Нархи объекти 123 чанд?" });
    expect(result.say).toEqual({ status: "dropped", reason: "language_disabled" });
    expect(result.text).not.toContain("Ташаккур, ки навиштед");
  });
  it("public comments never carry a phrase", async () => {
    const { result } = await run({ say: GOOD }, { sayMode: "live", surface: "public_comment" });
    expect(result.say).toEqual({ status: "dropped", reason: "surface_disabled" });
    expect(result.text).not.toContain("Понял, вас");
  });
  it("a phrase beside skip or escalate is ignored without a protocol error", async () => {
    const f = fixture({ requestedFacts: [] });
    f.modelTurn.mockResolvedValue({ text: JSON.stringify({ kind: "escalate", reason: "needs_staff", say: GOOD }), calls: [], modelParts: [] });
    const result = await runCustomerAgentTurn(f.frame, f.ports);
    expect(result).toMatchObject({ status: "ready", decision: { kind: "escalate" }, rounds: 1 });
    if (result.status === "ready") expect(result.say ?? { status: "absent" }).toEqual({ status: "absent" });
  });
  it("no phrase means absent", async () => {
    const { result } = await run({ social: "acknowledge" }, { sayMode: "live" });
    expect(result.say ?? { status: "absent" }).toEqual({ status: "absent" });
    expect(result.text).toBe(`Понял.\n${PRICE}`);
  });
  it("an invalid decision with a phrase is still corrected as a decision problem, the phrase never rescues it", async () => {
    const f = fixture({ sayMode: "live" });
    f.modelTurn.mockResolvedValueOnce(final({ refs: ["e0"], kind: "nonsense", say: GOOD })).mockResolvedValueOnce(final({ refs: ["e0"], say: GOOD }));
    const result = await runCustomerAgentTurn(f.frame, f.ports);
    expect(result).toMatchObject({ status: "ready", rounds: 2, say: { status: "used" } });
  });
  const modelText = (f: ReturnType<typeof fixture>) => f.modelTurn.mock.calls[0][0].contents.flatMap(content => content.parts.map(part => (part as { text?: string }).text ?? "")).join("\n");
  it("tells the model the reply language: beside the surface with a context, as its own part without one", async () => {
    const withContext = fixture({ language: "tg", verifiedContext: { surface: "dm", revisionId: hash, turns: [], publicState: { topic: "unknown" } as never } });
    await runCustomerAgentTurn(withContext.frame, withContext.ports);
    expect(modelText(withContext)).toContain('"replyLanguage":"tg"');
    const without = fixture({ language: "ru" });
    await runCustomerAgentTurn(without.frame, without.ports);
    expect(modelText(without)).toContain('"replyLanguage":"ru"');
  });
  it("sends the model-text rules in the private-message context only (since 16.11 the whole-answer rules), never in the pinned system prompt", async () => {
    const dm = fixture({ verifiedContext: { surface: "dm", revisionId: hash, turns: [], publicState: { topic: "unknown" } as never } });
    await runCustomerAgentTurn(dm.frame, dm.ports);
    expect(modelText(dm)).toContain("answerGuidance");
    const noContext = fixture();
    await runCustomerAgentTurn(noContext.frame, noContext.ports);
    expect(modelText(noContext)).toContain("answerGuidance");
    const publicTurn = fixture({ surface: "public_comment", verifiedContext: { surface: "public_comment", revisionId: hash, turns: [], publicState: { topic: "unknown" } as never } });
    await runCustomerAgentTurn(publicTurn.frame, publicTurn.ports);
    expect(modelText(publicTurn)).not.toContain("answerGuidance");
    expect(modelText(publicTurn)).not.toContain("sayGuidance");
  });
  it("one-brain step 1: Russian and Tajik both get the whole-answer rules; the old say rules are no longer sent", async () => {
    const dmContext = { surface: "dm", revisionId: hash, turns: [], publicState: { topic: "unknown" } as never } as const;
    const tajik = fixture({ language: "tg", verifiedContext: dmContext });
    await runCustomerAgentTurn(tajik.frame, tajik.ports);
    expect(modelText(tajik)).toContain('"replyLanguage":"tg"');
    expect(modelText(tajik)).toContain("answerGuidance");
    expect(modelText(tajik)).not.toContain("sayGuidance");
    const russian = fixture({ language: "ru", verifiedContext: dmContext });
    await runCustomerAgentTurn(russian.frame, russian.ports);
    expect(modelText(russian)).toContain("answerGuidance");
    expect(modelText(russian)).not.toContain("sayGuidance");
  });
  it("delivery sealing re-renders the identical text from the stored decision (the print matches)", async () => {
    const { renderCustomerAgentDecision } = await import("../src/ai/customerAgentRenderer.js");
    const { result, f } = await run({ social: "greet", question: "location", say: GOOD }, { sayMode: "live" });
    const again = renderCustomerAgentDecision({ decision: result.decision, evidence: result.evidence, language: "ru", requestedFacts: f.frame.requestedFacts,
      knownPhoneSource: "none", maxOutputChars: 2000, surface: "dm", inputText: f.frame.inputText });
    expect(again).toBe(result.text);
    expect(customerAgentDecisionSchema.parse(result.decision)).toMatchObject({ say: GOOD });
  });
});

// Review #206 В4 (16.11.2026): the core and the delivery seal render with the same inputs. An ad-button text together with a
// forwarded post used to give «what are you interested in» in the core and «which object» at the seal → render_changed → silence.
describe("core text equals the sealed re-render when an attachment comes with the ad button", () => {
  it.each([[{ kinds: ["share"] }], [undefined]] as const)("attachment %j", async attachmentInput => {
    const { customerAgentVerifiedContextSchema: schema } = await import("@royal-home/shared");
    const { renderCustomerAgentDecision } = await import("../src/ai/customerAgentRenderer.js");
    const verifiedContext = schema.parse({ surface: "dm", revisionId: hash, turns: [], publicState: { language: "unknown", topic: "unknown", openQuestion: "none" } });
    const f = fixture({ inputText: "Привет! Можно узнать об этом подробнее?", requestedFacts: [], verifiedContext,
      ...(attachmentInput ? { attachmentInput: attachmentInput as never } : {}) });
    f.modelTurn.mockResolvedValue(final({ kind: "clarify", question: "property" }));
    const result = await runCustomerAgentTurn(f.frame, f.ports);
    if (result.status !== "ready") return; // an attachment-only branch may hold; the point is no divergence when it answers
    const sealed = renderCustomerAgentDecision({ decision: result.decision, evidence: result.evidence, inputText: f.frame.inputText,
      language: "ru", requestedFacts: [], knownPhoneSource: "none", maxOutputChars: 2000, surface: "dm", knowledgeSourceHash: hash,
      verifiedContext, ...(attachmentInput ? { attachmentInput: attachmentInput as never } : {}) });
    expect(sealed).toBe(result.text);
    if (!attachmentInput) expect(result.text).toContain("купить, продать недвижимость или работа у нас");
  });
});
