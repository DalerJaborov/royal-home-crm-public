import { describe, expect, it } from "vitest";
import type { CustomerPropertyEvidence } from "@royal-home/shared";
import { decide, initialOperatorState } from "../src/ai/operator/decide.js";
import { renderOperatorReply } from "../src/ai/operator/phrases.js";
import type { OperatorContext, OperatorState, Understanding } from "../src/ai/operator/types.js";
import { resolveCustomerPropertyEvidence, type CustomerPropertyRegistry } from "../src/lib/customerPropertyResolver.js";
import { adPropertyForLead, adStillNamesProperty, focusExplicitSignUnresolved } from "../src/lib/conversationProperty.js";

/**
 * ОБЪЕКТ РАЗГОВОРА (05.12.2026, разбор заявки, отданной не тому агенту): клиент прислал ссылку на ролик объекта Б,
 * ссылка не узналась, бот назвал объект А старой рекламы и отдал заявку хозяину А; ответ клиента «#377» цитатой на
 * сообщение бота дал «объект не найден», и бот промолчал. Здесь — чистая часть: решение оператора, узнавание признаков,
 * правила двери. Данные базы, срок рекламы и поправка заявки — tests/conversation-property-door-postgres.test.ts.
 */
const A = "6f1c2d3e-0000-4000-8000-000000000519";
const B = "6f1c2d3e-0000-4000-8000-000000000377";

const u = (over: Partial<Understanding> = {}): Understanding => ({
  source: "model", role: null, question: "none", aboutThisProperty: false, details: {}, hasDetails: false, phone: null,
  callback: { when: null, textOnly: false, noCall: false }, language: "ru", languageHint: null, greeting: null, greetingOnly: false,
  ackOnly: false, thanksOnly: false, adOpener: false, bargain: false, rude: false, botQuestion: false, offTopic: false, complaint: false,
  job: { asked: null, openKey: null }, attachments: { voice: "none", ownPost: false, foreignPost: false, media: false }, hasText: true,
  outsidePlace: null, quote: "", ...over,
});
const focusA = { propertyId: A, shortId: 519, priceText: { ru: "900 000 сомони", tg: "900 000 сомонӣ" }, sold: false };
const focusB = { propertyId: B, shortId: 377, priceText: { ru: "700 000 сомони", tg: "700 000 сомонӣ" }, sold: false };
const ctx = (over: Partial<OperatorContext> = {}): OperatorContext => ({
  channel: "WHATSAPP", phoneKnown: true, leadExists: false, leadPending: false, cardAgentActive: true,
  noAgentWhen: { ru: "завтра с 09:30", tg: "пагоҳ аз соати 09:30" }, recruiterPath: false, ad: { topic: "property", propertyId: null }, focus: null,
  callbackWhen: { ru: "в ближайшее время", tg: "ба зудӣ" }, maxPhoneAsks: 2, vacancies: { open: [], contactPhone: null },
  brandName: "Royal Home", officePhone: "+992 00 000 00 02", sellerCommissionPercent: 2, outOfArea: false, ...over,
});
const turn = (c: OperatorContext, said: Understanding, start: OperatorState = initialOperatorState()) => {
  const d = decide(start, said, c);
  return { ...d, keys: d.steps.map(step => step.key), text: renderOperatorReply(d.steps, d.language),
    leads: d.actions.filter(action => action.type === "accept_lead") };
};
const LINK = "https://www.instagram.com/reel/UNKNOWN1234/";

describe("(а) реклама А и ссылка на неизвестный ролик — объект А не назван, задан вопрос", () => {
  it("WhatsApp, номер известен: просьба номера объекта или скриншота, без заявки и без «№519»", () => {
    const t = turn(ctx({ propertyRefUnknown: true }), u({ quote: LINK }));
    expect(t.keys).toEqual(["ask_property_ref"]);
    expect(t.leads).toEqual([]);
    expect(t.text).not.toMatch(/№\s*519|900 000/u);
    // Ссылку клиент уже прислал: просим номер или скриншот, а не ссылку ещё раз (охота 22.12.2026).
    expect(t.text).toMatch(/номер объекта или скриншот объявления/u);
    expect(t.text).not.toMatch(/ссылк/u);
    expect(t.text).not.toMatch(/—/u);
    expect(t.state.propertyId).toBeNull();
  });

  it("по-таджикски — на «шумо»-форме, тем же шагом", () => {
    const t = turn(ctx({ propertyRefUnknown: true }), u({ quote: LINK, language: "tg" }));
    expect(t.keys).toEqual(["ask_property_ref"]);
    expect(t.text).toMatch(/фиристед/u);
  });

  it("не больше двух раз: третий раз — обычный ход, объект не выдуман", () => {
    const c = ctx({ propertyRefUnknown: true });
    const first = turn(c, u({ quote: LINK }));
    const second = turn(c, u({ quote: LINK }), first.state);
    const third = turn(c, u({ quote: LINK }), second.state);
    expect(second.keys).toEqual(["ask_property_ref"]);
    expect(third.keys).not.toContain("ask_property_ref");
    expect(third.leads.every(lead => lead.type === "accept_lead" && lead.propertyId === null)).toBe(true);
  });

  it("номер в словах — заявка всё равно, но без объекта рекламы", () => {
    const t = turn(ctx({ propertyRefUnknown: true }), u({ quote: LINK, phone: "+992900000001", role: "buyer" }));
    expect(t.leads).toHaveLength(1);
    expect(t.leads[0]).toMatchObject({ propertyId: null });
  });

  it("после заявки: агенту пометка «объект не узнан» и вопрос клиенту, а не тишина", () => {
    const start = { ...initialOperatorState(), role: "buyer_property" as const, step: "done" as const, leadAccepted: true, propertyId: A,
      flags: { ...initialOperatorState().flags, leadHere: true } };
    const t = turn(ctx({ propertyRefUnknown: true, leadExists: true }), u({ quote: LINK }), start);
    expect(t.keys).toEqual(["ask_property_ref"]);
    expect(t.actions.some(action => action.type === "append_note" && /не узнал/u.test(action.note))).toBe(true);
  });

  it("4: роль не меняется вопросом; на рекламе для собственников и вакансии не спрашиваем", () => {
    expect(turn(ctx({ propertyRefUnknown: true }), u({ quote: LINK })).state.role).toBe("unknown");
    expect(turn(ctx({ propertyRefUnknown: true, ad: { topic: "seller", propertyId: null } }), u({ quote: LINK })).keys).not.toContain("ask_property_ref");
    expect(turn(ctx({ propertyRefUnknown: true, ad: { topic: "job", propertyId: null } }), u({ quote: LINK })).keys).not.toContain("ask_property_ref");
  });

  it("3: после неузнанной ссылки объект рекламы в памяти до заявки забыт — номер клиента не уводит заявку его хозяину", () => {
    const start = { ...initialOperatorState(), role: "buyer_property" as const, propertyId: A, flags: { ...initialOperatorState().flags, propertyLineFor: A } };
    const t = turn(ctx({ propertyMemoryVoid: true }), u({ quote: "+992900000001", phone: "+992900000001", role: "buyer" }), start);
    expect(t.leads).toHaveLength(1);
    expect(t.leads[0]).toMatchObject({ propertyId: null });
    expect(t.state.flags.propertyLineFor).toBeNull();
  });

  it("9: после заявки вопрос уже звучал дважды — не тишина, а обычное «передал агенту» и пометка", () => {
    const start = { ...initialOperatorState(), role: "buyer_property" as const, step: "done" as const, leadAccepted: true, propertyId: A,
      spoken: { ask_property_ref: 2 }, flags: { ...initialOperatorState().flags, leadHere: true } };
    const t = turn(ctx({ propertyRefUnknown: true, leadExists: true }), u({ quote: LINK }), start);
    expect(t.silent).toBe(false);
    expect(t.keys).toEqual(["note_added"]);
    expect(t.actions.some(action => action.type === "append_note" && /не узнал/u.test(action.note))).toBe(true);
  });

  it("после заявки ссылка и номер одним сообщением: агенту и номер, и «объект не узнан»", () => {
    const start = { ...initialOperatorState(), role: "buyer_property" as const, step: "done" as const, leadAccepted: true, propertyId: A,
      flags: { ...initialOperatorState().flags, leadHere: true } };
    const t = turn(ctx({ propertyRefUnknown: true, leadExists: true }), u({ quote: `${LINK} +992900000001`, phone: "+992900000001" }), start);
    const notes = t.actions.filter(action => action.type === "append_note").map(action => action.type === "append_note" ? action.note : "");
    expect(notes.some(text => /номер для звонка/u.test(text))).toBe(true);
    expect(notes.some(text => /не узнал/u.test(text))).toBe(true);
  });

  it("чужой пост и продавец идут своим путём", () => {
    expect(turn(ctx({ propertyRefUnknown: true }), u({ attachments: { voice: "none", ownPost: false, foreignPost: true, media: false }, hasText: false }))
      .keys).not.toContain("ask_property_ref");
    expect(turn(ctx({ propertyRefUnknown: true }), u({ quote: LINK, role: "seller" })).keys).not.toContain("ask_property_ref");
  });
});

describe("(в) «#377» цитатой на сообщение бота — объект №377", () => {
  const scope = { conversationId: "6f1c2d3e-0000-4000-8000-0000000000c1", scopeKey: "a".repeat(64), accountId: null,
    channel: "WHATSAPP" as const, endpointScopeId: "6f1c2d3e-0000-4000-8000-0000000000e1" };
  const registry: CustomerPropertyRegistry = {
    ad: async (id) => id === "ad-live" ? { ids: [A] } : id === "ad-stale" ? { ids: [] } : null,
    media: async () => [],
    url: async (url) => "shortcode" in url && url.shortcode === "KNOWN377" ? [B] : [],
    reply: async () => [],
    selector: async (reference) => reference === "short:377" ? [B] : [],
  };
  const ev = (kind: CustomerPropertyEvidence["kind"], reference: string): CustomerPropertyEvidence =>
    ({ kind, origin: kind === "reply" ? "reply_to" : kind === "ad" ? "referral" : "message", reference });

  it("2: цитата узнана (ответ бота «Это объект A» с отметкой), а клиент набрал «#B» — набранный номер сильнее цитаты", async () => {
    const marked: CustomerPropertyRegistry = { ...registry, reply: async () => [A] };
    expect(await resolveCustomerPropertyEvidence([ev("reply", "wamid.BOT1"), ev("public_selector", "short:377")], scope, marked))
      .toMatchObject({ status: "resolved", propertyId: B });
    // Одна цитата без набранного — объект цитаты, как прежде.
    expect(await resolveCustomerPropertyEvidence([ev("reply", "wamid.BOT1")], scope, marked)).toMatchObject({ status: "resolved", propertyId: A });
  });

  it("неопознанная цитата нейтральна и не перечёркивает узнанный номер", async () => {
    const r = await resolveCustomerPropertyEvidence([ev("reply", "wamid.BOT1"), ev("public_selector", "short:377")], scope, registry);
    expect(r).toMatchObject({ status: "resolved", propertyId: B });
  });

  it("одна неопознанная цитата — «не найден», а не объект", async () => {
    expect(await resolveCustomerPropertyEvidence([ev("reply", "wamid.BOT1")], scope, registry)).toMatchObject({ status: "missing", reason: "untrusted_reply" });
  });

  it("(б) просроченная реклама нейтральна: номер клиента решает", async () => {
    expect(await resolveCustomerPropertyEvidence([ev("ad", "ad-stale"), ev("public_selector", "short:377")], scope, registry))
      .toMatchObject({ status: "resolved", propertyId: B });
    expect(await resolveCustomerPropertyEvidence([ev("ad", "ad-stale")], scope, registry)).toMatchObject({ status: "missing" });
  });

  it("(а) явная ссылка, которой нет у нас, по-прежнему «не найден»: живая реклама её не заменяет", async () => {
    expect(await resolveCustomerPropertyEvidence([ev("ad", "ad-live"), ev("url", LINK)], scope, registry)).toMatchObject({ status: "missing", reason: "not_found" });
    // Живая реклама А и узнанная ссылка на Б — противоречие, а не тихий выбор.
    expect(await resolveCustomerPropertyEvidence([ev("ad", "ad-live"), ev("url", "https://www.instagram.com/reel/KNOWN377/")], scope, registry))
      .toMatchObject({ status: "ambiguous" });
  });

  it("после заявки по А клиент назвал №377 этим сообщением: бот называет №377 и пишет агенту, а не молчит", () => {
    const start = { ...initialOperatorState(), role: "buyer_property" as const, step: "done" as const, leadAccepted: true, propertyId: A,
      flags: { ...initialOperatorState().flags, leadHere: true, propertyLineFor: A } };
    const t = turn(ctx({ leadExists: true, focus: focusB, focusFresh: true }), u({ quote: "#377" }), start);
    expect(t.silent).toBe(false);
    expect(t.text).toContain("№377");
    expect(t.state.propertyId).toBe(B);
    expect(t.actions.some(action => action.type === "append_note" && action.note.includes("№377"))).toBe(true);
  });

  it("до заявки: объект, названный этим сообщением, сменяет объект рекламы в памяти и идёт в заявку", () => {
    const start = { ...initialOperatorState(), role: "buyer_property" as const, propertyId: A, flags: { ...initialOperatorState().flags, propertyLineFor: A } };
    const t = turn(ctx({ focus: focusB, focusFresh: true }), u({ quote: "#377, хочу посмотреть", role: "buyer", showing: true }), start);
    expect(t.state.propertyId).toBe(B);
    expect(t.leads[0]).toMatchObject({ propertyId: B });
  });

  it("объект прошлых ходов без нового признака — прежнее поведение (ничего не меняется)", () => {
    const start = { ...initialOperatorState(), role: "buyer_property" as const, step: "done" as const, leadAccepted: true, propertyId: A,
      flags: { ...initialOperatorState().flags, leadHere: true, propertyLineFor: A } };
    const t = turn(ctx({ leadExists: true, focus: focusA }), u({ quote: "ок", ackOnly: true }), start);
    expect(t.keys).toEqual([]);
    expect(t.state.propertyId).toBe(A);
  });
});

describe("правила двери (чистые)", () => {
  const now = new Date("2026-12-05T10:00:00Z");
  const daysAgo = (n: number) => new Date(now.getTime() - n * 24 * 60 * 60 * 1000);
  it("(б) срок годности рекламы: снятая или остановленная больше N дней назад — объект не называет", () => {
    expect(adStillNamesProperty({ status: "ARCHIVED", stopTime: null }, 7, now)).toBe(false);
    expect(adStillNamesProperty({ status: "DELETED", stopTime: null }, 7, now)).toBe(false);
    expect(adStillNamesProperty({ status: "PAUSED", stopTime: daysAgo(30) }, 7, now)).toBe(false);
    expect(adStillNamesProperty({ status: "ACTIVE", stopTime: daysAgo(3) }, 7, now)).toBe(true);
    expect(adStillNamesProperty({ status: "ACTIVE", stopTime: null }, 7, now)).toBe(true);
    // 0 — по дате не судим; снятое всё равно снятое.
    expect(adStillNamesProperty({ status: "PAUSED", stopTime: daysAgo(300) }, 0, now)).toBe(true);
    expect(adStillNamesProperty({ status: "archived", stopTime: null }, 0, now)).toBe(false);
    expect(adStillNamesProperty(null, 7, now)).toBe(true);
  });

  it("(б) прошлый момент (звонок по старой переписке): снятое ПОСЛЕ сообщения объявление тогда ещё называло объект", () => {
    const messageAt = daysAgo(10);
    const realNow = now;
    const old = (stopTime: Date | null) => adStillNamesProperty({ status: "ARCHIVED", stopTime }, 7, messageAt, { historical: true, realNow });
    // Сняли через 2 дня после сообщения — на момент сообщения реклама работала.
    expect(old(daysAgo(8))).toBe(true);
    // Сняли за 30 дней до сообщения — уже тогда была старой.
    expect(old(daysAgo(40))).toBe(false);
    // Когда сняли, неизвестно — объект не берём.
    expect(old(null)).toBe(false);
    // Дата остановки в будущем у снятого объявления — несогласованные данные, объект не берём.
    expect(old(new Date(now.getTime() + 24 * 60 * 60 * 1000))).toBe(false);
    // Текущий ход (не прошлый момент) — снятое остаётся снятым, как раньше.
    expect(adStillNamesProperty({ status: "ARCHIVED", stopTime: daysAgo(1) }, 7, now)).toBe(false);
  });

  it("явный признак не узнан — только ссылка, номер, пост; цитата и реклама — нет", () => {
    const focus = (status: "missing" | "resolved" | "pending" | "ambiguous", kinds: CustomerPropertyEvidence["kind"][]) =>
      ({ status, evidence: kinds.map(kind => ({ kind, origin: "message" as const, reference: "x" })) });
    expect(focusExplicitSignUnresolved(focus("missing", ["ad", "url"]))).toBe(true);
    expect(focusExplicitSignUnresolved(focus("ambiguous", ["ad", "public_selector"]))).toBe(true);
    expect(focusExplicitSignUnresolved(focus("missing", ["reply"]))).toBe(false);
    expect(focusExplicitSignUnresolved(focus("missing", ["ad"]))).toBe(false);
    expect(focusExplicitSignUnresolved(focus("resolved", ["url"]))).toBe(false);
    expect(focusExplicitSignUnresolved(focus("pending", ["url"]))).toBe(false);
    expect(focusExplicitSignUnresolved(null)).toBe(false);
    // 4: ролик рекламы, ответ на историю и ссылка на чужой сайт — не указание клиента на объект.
    expect(focusExplicitSignUnresolved({ status: "missing", evidence: [{ kind: "media", origin: "story", reference: "x" }] })).toBe(false);
    expect(focusExplicitSignUnresolved({ status: "missing", evidence: [{ kind: "media", origin: "referral", reference: "x" }] })).toBe(false);
    // Ссылку на TikTok/YouTube клиент набрал сам — неузнанный явный признак: объект рекламы её не подменяет.
    expect(focusExplicitSignUnresolved({ status: "denied", evidence: [{ kind: "untrusted_reference", origin: "message", reference: "x" }] })).toBe(true);
    expect(focusExplicitSignUnresolved({ status: "denied", evidence: [{ kind: "untrusted_reference", origin: "story", reference: "x" }] })).toBe(false);
    expect(focusExplicitSignUnresolved({ status: "missing", evidence: [{ kind: "media", origin: "shared_media", reference: "x" }] })).toBe(true);
  });

  it("объект рекламы — только покупателю и только с рекламы объекта", () => {
    expect(adPropertyForLead({ kind: "BUYER", adPropertyId: A, adTopic: "property" })).toBe(A);
    expect(adPropertyForLead({ kind: "BUYER", adPropertyId: A, adTopic: null })).toBe(A);
    expect(adPropertyForLead({ kind: "SELLER", adPropertyId: A, adTopic: "property" })).toBeNull();
    expect(adPropertyForLead({ kind: "BUYER", adPropertyId: A, adTopic: "job" })).toBeNull();
  });
});
