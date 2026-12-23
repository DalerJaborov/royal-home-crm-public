import fs from "node:fs";
import path from "node:path";
import ts from "typescript";
import { describe, expect, it } from "vitest";
import { ackReactionTurn } from "../src/ai/ackTurnDoor.js";
import { botAwaitsAnswer } from "../src/ai/ackOnly.js";
import { findBannedWords, stripBannedWords } from "../src/ai/bannedWordsGuard.js";
import { promisesAgentContact } from "../src/ai/callbackPromiseGuard.js";
import { customerRequestedAgencyContact } from "../src/ai/customerAgentConversationPolicy.js";
import { customerReplyCallsStaff, customerStaffFollowUpFixedLines } from "../src/ai/customerAgentStaffFollowUp.js";
import { decide, initialOperatorState } from "../src/ai/operator/decide.js";
import { OPERATOR_PHRASES, renderOperatorReply } from "../src/ai/operator/phrases.js";
import type { OperatorContext, Understanding } from "../src/ai/operator/types.js";
import { hasAgentWord, replaceAgentWord } from "../src/ai/specialistWord.js";
import { customerAgentVerifiedContextSchema, RECRUITMENT_CONTACT, RETIRED_RECRUITMENT_PHONES, type CustomerAgentCompanyKnowledge } from "@royal-home/shared";
import { renderCustomerAgentDecision, type CustomerAgentEvidence } from "../src/ai/customerAgentRenderer.js";
import { customerAgentCompanyInformationHash, customerAgentCompanyKnowledgeHash } from "../src/ai/customerAgentPublicProtocol.js";
import { recruitmentCatalogHash } from "../src/ai/customerAgentRecruitmentProtocol.js";
import { LEAD_ONLY_MODE_RULE_WHATSAPP } from "../src/messengers/botCapabilities.js";

/**
 * РЕШЕНИЕ ВЛАДЕЛЬЦА 10.12.2026 (бот Royal Home, клиентам):
 *  1. сотрудник — «специалист» / «мутахассис», не «агент» (все формы, оба языка, все каналы);
 *  2. номер клиента спрашиваем всегда, и в WhatsApp тоже;
 *  3. «дайте номер», «номерои увора бген», «номер скрыт» — номер компании и просьба номера клиента, а не «Ба агент расондам».
 */

const SRC = path.resolve(__dirname, "../src");
/**
 * Файлы, в которых ВСЕ строки — текст клиенту (или промт, по которому модель пишет клиенту). Служебных строк (журнал, пуши
 * сотрудникам) в них нет, поэтому слово «агент» в любой строке здесь — ошибка класса. Новый файл с текстом клиенту — сюда.
 */
const CLIENT_TEXT_FILES = [
  "ai/operator/phrases.ts",
  "ai/customerAgentRenderer.ts",
  "ai/customerAgentStaffFollowUp.ts",
  "ai/customerAgentLiveWording.ts",
  "ai/customerAgentAttachmentInput.ts",
  "ai/botSelfAnswerText.ts",
  "ai/availabilityGuard.ts",
  "ai/objectFactsGuard.ts",
  "ai/publicBargainGuard.ts",
  "ai/shortAgentReply.ts",
  "ai/intentDirectionGuard.ts",
  "ai/leadOnlyMode.ts",
  "ai/photoOffer.ts",
  "ai/timePromiseGuard.ts",
  "lib/customerPropertyVideoAnswer.ts",
  "lib/customerPropertyFacts.ts",
  "messengers/leadAcceptedReply.ts",
  "messengers/replyChain.ts",
  "messengers/botCapabilities.ts",
];

/** Все строковые литералы файла (кроме комментариев) с номером строки. */
function stringLiterals(file: string): { line: number; text: string }[] {
  const source = fs.readFileSync(path.join(SRC, file), "utf8");
  const sf = ts.createSourceFile(file, source, ts.ScriptTarget.Latest, true);
  const out: { line: number; text: string }[] = [];
  const visit = (node: ts.Node) => {
    if (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node) || ts.isTemplateHead(node) ||
        ts.isTemplateMiddle(node) || ts.isTemplateTail(node)) {
      out.push({ line: sf.getLineAndCharacterOfPosition(node.getStart(sf)).line + 1, text: node.text });
    }
    ts.forEachChild(node, visit);
  };
  visit(sf);
  return out;
}

describe("сторож: в тексте клиенту нет слова «агент» (владелец 10.12.2026)", () => {
  it.each(CLIENT_TEXT_FILES)("%s", (file) => {
    const found = stringLiterals(file).filter(lit => hasAgentWord(lit.text)).map(lit => `${file}:${lit.line}: ${lit.text.slice(0, 120)}`);
    expect(found).toEqual([]);
  });

  it("все готовые фразы оператора — без «агент», с «специалист» / «мутахассис»", () => {
    const all = Object.values(OPERATOR_PHRASES).flatMap(byLang => [...byLang.ru, ...byLang.tg]);
    expect(all.filter(hasAgentWord)).toEqual([]);
    expect(all.some(line => /специалист/u.test(line))).toBe(true);
    expect(all.some(line => /мутахассис/u.test(line))).toBe(true);
  });

  it("фразы передачи человеку в ядре — без «агент», и сторож сигнала их узнаёт", () => {
    const lines = customerStaffFollowUpFixedLines();
    expect(lines.filter(hasAgentWord)).toEqual([]);
    expect(customerReplyCallsStaff("Инро аниқ мутахассиси мо мегӯяд.")).toBe(true);
    expect(customerReplyCallsStaff("Это точно подскажет наш специалист.")).toBe(true);
  });

  it("сторож различает «агент» и «агентство / агентӣ / агенти фурӯш»", () => {
    expect(hasAgentWord("Ин агентии Royal Home.")).toBe(false);
    expect(hasAgentWord("Комиссияи агентӣ 2%.")).toBe(false);
    expect(hasAgentWord("Это агентство недвижимости.")).toBe(false);
    expect(hasAgentWord("Мы набираем агентов по продажам.")).toBe(false);
    expect(hasAgentWord("Ба агент расондам.")).toBe(true);
    expect(hasAgentWord("Агенти мо занг мезанад.")).toBe(true);
    expect(hasAgentWord("Передал агенту.")).toBe(true);
  });
});

describe("замена слова в ответе модели — одна дверь (ai/specialistWord.ts)", () => {
  it.each([
    ["Ба агент расондам.", "Ба мутахассис расондам."],
    ["Агенти мо ба шумо занг мезанад.", "Мутахассиси мо ба шумо занг мезанад."],
    ["Дархостатон назди агент аст.", "Дархостатон назди мутахассис аст."],
    ["Агент свяжется с вами.", "Специалист свяжется с вами."],
    ["Передал ваш вопрос агенту.", "Передал ваш вопрос специалисту."],
    ["Заявка у агента.", "Заявка у специалиста."],
    ["Встречу с агентом назначим по телефону.", "Встречу со специалистом назначим по телефону."],
    ["Рассрочка бывает не на все объекты, условия уточнит агент.", "Рассрочка бывает не на все объекты, условия уточнит специалист."],
    ["Это агентство Royal Home.", "Это агентство Royal Home."],
  ])("%s → %s", (input, expected) => {
    expect(replaceAgentWord(input)).toBe(expected);
  });

  it("старый запрет перевёрнут: «мутахассис» остаётся, «агент» заменяется", () => {
    expect(stripBannedWords("Мутахассиси мо занг мезанад.")).toBe("Мутахассиси мо занг мезанад.");
    expect(stripBannedWords("Агенти мо занг мезанад.")).toBe("Мутахассиси мо занг мезанад.");
    expect(stripBannedWords("Наш агент позвонит вам.")).toBe("Наш специалист позвонит вам.");
    expect(findBannedWords("Агенти мо занг мезанад, лутфан.")).toEqual(["агенти", "лутфан"]);
    expect(findBannedWords("Мутахассиси мо занг мезанад.")).toEqual([]);
  });

  it("сторож обещаний узнаёт новые слова («ба мутахассис мерасонам», «чтобы специалист позвонил»)", () => {
    expect(promisesAgentContact("Ташаккур, ба мутахассис мерасонам.")).toBe(true);
    expect(promisesAgentContact("Передаю ваш вопрос специалисту.")).toBe(true);
  });
});

describe("номер в WhatsApp спрашиваем всегда (владелец 10.12.2026)", () => {
  it("промт режима «только заявки» в WhatsApp больше не запрещает спросить номер", () => {
    expect(LEAD_ONLY_MODE_RULE_WHATSAPP).not.toMatch(/НЕ СПРАШИВАЙ/u);
    expect(LEAD_ONLY_MODE_RULE_WHATSAPP).toMatch(/спроси номер/u);
  });

  it("заявка на номер WhatsApp — и предложение прислать другой номер (оба языка), фраза остаётся обещанием", () => {
    for (const line of [...OPERATOR_PHRASES.lead_known_phone.ru, ...OPERATOR_PHRASES.lead_known_phone.tg]) {
      // Обещание звонка (сторож лидов #301 его видит) и в той же фразе — другой номер для звонка.
      expect(promisesAgentContact(line)).toBe(true);
      expect(line).toMatch(/другой номер|рақами дигар/u);
    }
  });
  it("«ок» после этой фразы — обычное «ок» (реакция), а не ответ на просьбу: другой номер — по желанию", () => {
    for (const line of [...OPERATOR_PHRASES.lead_known_phone.ru, ...OPERATOR_PHRASES.lead_known_phone.tg]) {
      expect(botAwaitsAnswer(line)).toBe(false);
      expect(ackReactionTurn({ text: "Ок", lastBotText: line })).toBe(true);
    }
    // Настоящая просьба номера по-прежнему ждёт ответа.
    expect(botAwaitsAnswer("Напишите, пожалуйста, ваш номер телефона.")).toBe(true);
    expect(botAwaitsAnswer("Рақами телефонатонро нависед.")).toBe(true);
  });
});

describe("клиент просит НАШ номер — номер компании, а не «Ба агент расондам» (WhatsApp, реклама «Сино»)", () => {
  it.each(["Номерои увора бген", "номер скрыт", "Дайте номер", "номер диҳед", "Как позвонить?", "Номер телефон", "рақаматонро нависед"])(
    "«%s» — просьба номера компании", (text) => {
      expect(customerRequestedAgencyContact(text)).toBe(true);
    });
  it.each(["мой номер скрыт", "Номер квартиры какой?", "номер не нужен"])("«%s» — не просьба нашего номера", (text) => {
    expect(customerRequestedAgencyContact(text)).toBe(false);
  });

  const OFFICE = "+992 00 000 00 02";
  const understanding = (over: Partial<Understanding>): Understanding => ({
    source: "model", role: null, question: "none", aboutThisProperty: false, details: {}, hasDetails: false, phone: null,
    callback: { when: null, textOnly: false, noCall: false }, language: "tg", languageHint: null, greeting: null, greetingOnly: false,
    ackOnly: false, thanksOnly: false, adOpener: false, bargain: false, rude: false, botQuestion: false, offTopic: false, complaint: false,
    job: { asked: null, openKey: null }, attachments: { voice: "none", ownPost: false, foreignPost: false, media: false }, hasText: true,
    outsidePlace: null, quote: "Номерои увора бген", ...over,
  });
  const context = (over: Partial<OperatorContext> = {}): OperatorContext => ({
    channel: "WHATSAPP", phoneKnown: true, leadExists: false, leadPending: false, cardAgentActive: true,
    noAgentWhen: { ru: "завтра с 09:30", tg: "пагоҳ аз соати 09:30" }, recruiterPath: false, ad: { topic: "property", propertyId: null },
    focus: null, callbackWhen: { ru: "в ближайшее время", tg: "ба зудӣ" }, maxPhoneAsks: 2,
    vacancies: { open: [], contactPhone: "+992 00 000 00 01" }, brandName: "Royal Home", officePhone: OFFICE,
    sellerCommissionPercent: 2, outOfArea: false, ...over,
  });

  it("WhatsApp, номер канала известен: номер компании и просьба номера клиента, без «расондам»", () => {
    const d = decide(initialOperatorState(), understanding({ agencyPhoneQuestion: true }), context());
    const text = renderOperatorReply(d.steps, d.language);
    expect(d.steps.map(step => step.key)).toContain("our_phone_ask");
    expect(text).toContain(OFFICE);
    expect(text).toMatch(/рақами худатонро|рақаматонро/iu);
    expect(text).not.toMatch(/расондам|агент(?![ӣи])/u);
  });

  it("«номер скрыт» по-русски в Instagram: номер компании и просьба номера", () => {
    const d = decide(initialOperatorState(), understanding({ agencyPhoneQuestion: true, language: "ru", quote: "номер скрыт" }),
      context({ channel: "INSTAGRAM", phoneKnown: false }));
    const text = renderOperatorReply(d.steps, d.language);
    expect(text).toContain(OFFICE);
    expect(text).toMatch(/ваш номер/u);
  });

  it("номер уже в словах клиента — только наш номер, без второй просьбы", () => {
    const d = decide(initialOperatorState(), understanding({ agencyPhoneQuestion: true, phone: "+992900000001", language: "ru" }), context());
    expect(d.steps.map(step => step.key)).toContain("our_phone");
    expect(d.steps.map(step => step.key)).not.toContain("our_phone_ask");
  });
});

describe("кандидату на вакансию номер НЕ просим никогда — ему контакт для кандидатов (владелец 10.12.2026, с 16.12 Баходур)", () => {
  const knowledge: CustomerAgentCompanyKnowledge = { version: 1, source: "AGENCY_FACTS", city: "Душанбе", otherCities: false,
    commission: { sellerPercent: 2, buyerPercent: 0 }, rent: false, installments: false, mortgage: false, botNamesDiscount: false, guarantees: false };
  const position = { key: "real-estate-agent", revision: 1, titleRu: "Менеджер по продажам недвижимости", titleTg: "Менеҷери фурӯш",
    detailsRu: "", detailsTg: "", isOpen: true, keywords: [], postCodes: [] };
  const data = { collecting: true, positions: [position] };
  const catalog: CustomerAgentEvidence = { ref: "e0", value: { kind: "open_vacancies", ...data, sourceHash: recruitmentCatalogHash(data) } as never };
  const render = (inputText: string, opts: { question?: string; language?: "ru" | "tg"; evidence?: CustomerAgentEvidence[]; refs?: string[] } = {}) =>
    renderCustomerAgentDecision({ decision: { kind: "reply", refs: opts.refs ?? [], social: "none", question: opts.question ?? "none" } as never,
      evidence: opts.evidence ?? [], language: opts.language ?? "ru", requestedFacts: [], knownPhoneSource: "none", maxOutputChars: 4000,
      surface: "dm", knowledgeSourceHash: customerAgentCompanyKnowledgeHash(knowledge), inputText,
      verifiedContext: customerAgentVerifiedContextSchema.parse({ surface: "dm", revisionId: "a".repeat(64), turns: [],
        publicState: { language: "unknown", topic: "job", openQuestion: "none" } }) }) ?? "";
  const PHONE_ASK = /номер телефона|ваш номер|рақами телефонатонро|рақаматонро/iu;

  it("модель выбрала вопрос «номер» в разговоре о работе (WhatsApp, номер больше не «известен») — вопроса нет", () => {
    expect(render("Я по поводу работы", { question: "phone" })).not.toMatch(PHONE_ASK);
    expect(render("Дар бораи кор", { question: "phone", language: "tg" })).not.toMatch(PHONE_ASK);
  });
  it("«дайте номер» от кандидата — не номер компании и не просьба его номера", () => {
    const agency: CustomerAgentEvidence = { ref: "c0", value: { kind: "agency_contact", contact: { phone: "+992 00 000 00 02", digits: "992000000002", channel: "telephone" } } as never };
    const text = render("Дайте номер", { evidence: [agency, catalog] });
    expect(text).not.toContain("+992 00 000 00 02");
    expect(text).not.toMatch(PHONE_ASK);
  });
  it("«какой график?» без графика в фактах — «Всё про график расскажет» + актуальный контакт, номер Нозы нигде, без вопросов", () => {
    const info = { name: "Royal Home", city: "Душанбе", office: "ул. Тестовая, 1", services: "Продажа и помощь в покупке",
      hours: { start: "09:30", end: "18:00", daysOff: [0] } };
    const company: CustomerAgentEvidence = { ref: "i0", value: { kind: "company_information", information: info, sourceHash: customerAgentCompanyInformationHash(info) } as never };
    const text = render("какой график?", { evidence: [company], refs: ["i0"] });
    expect(text).toContain(`Всё про график расскажет ${RECRUITMENT_CONTACT.name}: ${RECRUITMENT_CONTACT.phone}.`);
    for (const retired of RETIRED_RECRUITMENT_PHONES) expect(text).not.toContain(retired);
    expect(text).not.toContain("Ноза");
    expect(text).not.toMatch(PHONE_ASK);
  });

  const OFFICE = "+992 00 000 00 02";
  const job = (over: Partial<Understanding> = {}): Understanding => ({
    source: "model", role: "job", question: "none", aboutThisProperty: false, details: {}, hasDetails: false, phone: null,
    callback: { when: null, textOnly: false, noCall: false }, language: "ru", languageHint: null, greeting: null, greetingOnly: false,
    ackOnly: false, thanksOnly: false, adOpener: false, bargain: false, rude: false, botQuestion: false, offTopic: false, complaint: false,
    job: { asked: null, openKey: "sales-manager" }, attachments: { voice: "none", ownPost: false, foreignPost: false, media: false }, hasText: true,
    outsidePlace: null, quote: "Дайте номер, по вакансии", agencyPhoneQuestion: true, ...over,
  });
  it.each(["WHATSAPP", "INSTAGRAM"] as const)("оператор, %s: вакансия + «дайте номер» — актуальный контакт для кандидатов, номер кандидата не просим", (channel) => {
    const manager = { key: "sales-manager", revision: 1, titleRu: "менеджер по продажам", titleTg: "менеҷери фурӯш", detailsRu: "", detailsTg: "",
      isOpen: true, keywords: [], postCodes: [] };
    const d = decide(initialOperatorState(), job(), {
      channel, phoneKnown: channel === "WHATSAPP", leadExists: false, leadPending: false, cardAgentActive: true,
      noAgentWhen: { ru: "завтра с 09:30", tg: "пагоҳ аз соати 09:30" }, recruiterPath: false, ad: { topic: "job", propertyId: null }, focus: null,
      callbackWhen: { ru: "в ближайшее время", tg: "ба зудӣ" }, maxPhoneAsks: 2, vacancies: { open: [manager], contactPhone: RECRUITMENT_CONTACT.phone },
      brandName: "Royal Home", officePhone: OFFICE, sellerCommissionPercent: 2, outOfArea: false,
    });
    const keys = d.steps.map(step => step.key);
    expect(keys).not.toContain("our_phone_ask");
    expect(keys).not.toContain("ask_phone");
    expect(d.actions.some(a => a.type === "accept_lead")).toBe(false);
    const text = renderOperatorReply(d.steps, d.language);
    expect(text).toContain(RECRUITMENT_CONTACT.phone);
    for (const retired of RETIRED_RECRUITMENT_PHONES) expect(text).not.toContain(retired);
    expect(text).not.toMatch(PHONE_ASK);
  });
});
