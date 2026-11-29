import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

// РАЗБОР 70 ПЕРЕПИСОК БЕЗ ОТВЕТА (28.11.2026, docs/journal/2026-11-28-unanswered-59-review.md) — корпус живых сценариев.
// Б1: клиент ждёт дольше суток / пишет снова через двое суток — сторож «клиент ждёт» молчал (4d0fb76f: 24.11, 26.11, 28.11,
//     сигнал один — 24.11; окно сторожа было сутки).
// Б2: после заявки клиент написал по делу («???», «пришлите адрес», вопрос о вакансии), бот промолчал кодом «намеренной
//     тишины», пометка агенту уходила не всегда (из 11 таких ходов — у четырёх).
// Номеров и имён клиентов нет: тексты — короткие пересказы, переписки — первые 8 знаков id в комментариях.

const sendPushToAgent = vi.fn(async () => 1);
vi.mock("../src/push.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../src/push.js")>()),
  sendPushToAgent,
}));
const switchesOff = vi.hoisted(() => new Set<string>());
vi.mock("../src/lib/automationSwitches.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../src/lib/automationSwitches.js")>();
  return { ...actual, automationSwitchOn: async (...a: Parameters<typeof actual.automationSwitchOn>) => (switchesOff.has(a[0]) ? false : actual.automationSwitchOn(...a)) };
});

const { prisma } = await import("../src/db.js");
const { runClientSilenceSweep, rearmedEpisodeOf, waitedText, INTENTIONAL_SILENCE_REASONS } = await import("../src/lib/clientWaitingAlert.js");
const { CLIENT_WAITING_REARM_MS } = await import("../src/lib/clientWaitingPolicy.js");
const { CUSTOMER_TURN_SWEEP_ONLY, LEAD_ONLY_OPERATOR_SILENT_CONTENT, customerTurnSilenceIsIntended } = await import("../src/lib/customerIntendedSilence.js");
const { decide, initialOperatorState, markOperatorContentSilence, operatorContentMessage } = await import("../src/ai/operator/decide.js");
const { runOperatorTurn, serializeOperatorState } = await import("../src/ai/operator/index.js");
import type { OperatorContext, OperatorState, Understanding } from "../src/ai/operator/types.js";

const runId = Date.now().toString(36);
const hoursAgo = (n: number) => new Date(Date.now() - n * 3_600_000);
let agentId = "";
const clientIds: string[] = [];
const convIds: string[] = [];
let savedHours: { workHoursStart: string | null; workHoursEnd: string | null } | null = null;

async function conversation(messages: Array<Record<string, unknown>>, silenceAlertFor: Date | null = null) {
  const client = await prisma.client.create({ data: { fullName: `Ждёт трое суток ${runId}-${convIds.length}`,
    phone: `+99291${String(Date.now() + convIds.length).slice(-7)}`, source: "WHATSAPP", assignedAgentId: agentId } });
  clientIds.push(client.id);
  const last = [...messages].reverse().find((m) => typeof m.at === "string")?.at as string;
  const conv = await prisma.botConversation.create({ data: { channel: "INSTAGRAM", subscriberId: `silence-2811-${runId}-${convIds.length}`,
    messages: messages as never, lastMessageAt: new Date(last), clientId: client.id, silenceAlertFor } });
  convIds.push(conv.id);
  return conv.id;
}
const ownPush = (convId: string) => sendPushToAgent.mock.calls.filter(([, p]) => (p as { tag?: string }).tag === `client-waiting-${convId}`);
const bodyOf = (call: unknown[]) => (call[1] as { body: string }).body;

beforeAll(async () => {
  savedHours = await prisma.settings.findUnique({ where: { id: "singleton" }, select: { workHoursStart: true, workHoursEnd: true } });
  await prisma.settings.update({ where: { id: "singleton" }, data: { workHoursStart: "00:00", workHoursEnd: "24:00" } });
  agentId = (await prisma.agent.create({ data: { fullName: `Агент трое суток ${runId}`, phone: `+99292${String(Date.now()).slice(-7)}`,
    role: "AGENT", passwordHash: "x" } })).id;
});
beforeEach(() => { sendPushToAgent.mockClear(); switchesOff.clear(); });
afterAll(async () => {
  if (savedHours) await prisma.settings.update({ where: { id: "singleton" }, data: savedHours });
  await prisma.pendingDirectorAlert.deleteMany({ where: { tag: { in: convIds.map((id) => `client-waiting-${id}`) } } });
  await prisma.botConversation.deleteMany({ where: { id: { in: convIds } } });
  await prisma.client.deleteMany({ where: { id: { in: clientIds } } });
  await prisma.agent.deleteMany({ where: { id: agentId } });
});

describe("Б1: сторож «клиент ждёт» — трое суток и повторный сигнал, когда клиент пишет снова", () => {
  it("4d0fb76f: сигнал был по первому сообщению, клиент пишет через сутки и через двое — ещё ОДИН сигнал, со словами «написал снова»", async () => {
    const first = hoursAgo(54), second = hoursAgo(30), third = hoursAgo(1);
    const id = await conversation([
      { role: "assistant", content: "Бот ответил раньше", at: hoursAgo(60).toISOString() },
      { role: "user", content: "Какие услуги вы предлагаете?", at: first.toISOString() },
      { role: "user", content: "Какие услуги вы предлагаете?", at: second.toISOString() },
      { role: "user", content: "При продаже квартиры сколько процентов?", at: third.toISOString() },
    ], first);
    await runClientSilenceSweep();
    const pushes = ownPush(id);
    expect(pushes).toHaveLength(1);
    expect(pushes[0]![0]).toBe(agentId);
    expect(bodyOf(pushes[0]!)).toMatch(/ждёт ответа в переписке 54 ч\. Клиент написал снова/u);
    // Ключ отметки — последняя реплика клиента на момент сигнала: второй тик ничего не шлёт, следующий повтор — только на
    // реплику ещё через 6 часов после неё.
    expect((await prisma.botConversation.findUniqueOrThrow({ where: { id }, select: { silenceAlertFor: true } })).silenceAlertFor?.toISOString())
      .toBe(third.toISOString());
    await runClientSilenceSweep();
    expect(ownPush(id)).toHaveLength(1);
  });

  it("клиент дописал раньше 6 часов после сигнала — тот же эпизод, второго сигнала нет", async () => {
    const first = hoursAgo(10);
    const id = await conversation([
      { role: "user", content: "Хона дар Сино ҳаст?", at: first.toISOString() },
      { role: "user", content: "???", at: hoursAgo(5).toISOString() },
    ], first);
    await runClientSilenceSweep();
    expect(ownPush(id)).toHaveLength(0);
  });

  it("выходные: последнее слово клиента 40 часов назад, сигнала ещё не было — сигнал (раньше окно сторожа было сутки)", async () => {
    const id = await conversation([{ role: "user", content: "Бале лозим ду хонагӣ", at: hoursAgo(40).toISOString() }]);
    await runClientSilenceSweep();
    expect(ownPush(id)).toHaveLength(1);
    expect(bodyOf(ownPush(id)[0]!)).toMatch(/ждёт ответа в переписке 40 ч\. Ни бот, ни сотрудник не ответили/u);
  });

  it("старше трёх суток — не трогаем (дело утренних чисел, а не пуша)", async () => {
    const id = await conversation([{ role: "user", content: "Салом", at: hoursAgo(80).toISOString() }]);
    await runClientSilenceSweep();
    expect(ownPush(id)).toHaveLength(0);
  });

  it("рубильник «Клиент без ответа: следить трое суток» выключен — как раньше: сутки и один сигнал на ожидание", async () => {
    switchesOff.add("clientWaitingLongWatchEnabled");
    const first = hoursAgo(54);
    const rearm = await conversation([
      { role: "user", content: "Какие услуги?", at: first.toISOString() },
      { role: "user", content: "Ало", at: hoursAgo(2).toISOString() },
    ], first);
    const weekend = await conversation([{ role: "user", content: "Ду хонагӣ лозим", at: hoursAgo(40).toISOString() }]);
    await runClientSilenceSweep();
    expect(ownPush(rearm)).toHaveLength(0);
    expect(ownPush(weekend)).toHaveLength(0);
  });

  it("rearmedEpisodeOf и waitedText — чистые правила", () => {
    const signalled = new Date("2026-11-24T12:53:52.795Z");
    const messages = [
      { role: "user", content: "a", at: "2026-11-24T12:53:52.795Z" },
      { role: "user", content: "b", at: "2026-11-24T15:00:00.000Z", customerPropertyAdmission: { eventKey: "k-early" } },
      { role: "user", content: "c", at: "2026-11-26T08:09:03.606Z", customerPropertyAdmission: { eventKey: "k-26" } },
      { role: "user", content: "d", at: "2026-11-28T06:36:34.940Z", customerPropertyAdmission: { eventKey: "k-28" } },
    ];
    const again = rearmedEpisodeOf(messages, signalled, CLIENT_WAITING_REARM_MS);
    expect(again?.since.toISOString()).toBe("2026-11-26T08:09:03.606Z");
    expect(again?.eventKeys.sort()).toEqual(["k-26", "k-28"]);
    expect(rearmedEpisodeOf([...messages, { role: "assistant", content: "ответ" }], signalled, CLIENT_WAITING_REARM_MS)).toBeNull();
    expect(rearmedEpisodeOf(messages.slice(0, 2), signalled, CLIENT_WAITING_REARM_MS)).toBeNull();
    expect(waitedText(45)).toBe("45 мин");
    expect(waitedText(54 * 60)).toBe("54 ч");
  });
});

// ── Б2: тишина после заявки по содержанию ───────────────────────────────────────────────────────────────────────
const u = (over: Partial<Understanding> = {}): Understanding => ({
  source: "model", role: null, question: "none", aboutThisProperty: false, details: {}, hasDetails: false, phone: null,
  callback: { when: null, textOnly: false, noCall: false }, language: "tg", languageHint: null, greeting: null, greetingOnly: false,
  ackOnly: false, thanksOnly: false, adOpener: false, bargain: false, rude: false, botQuestion: false, offTopic: false, complaint: false,
  job: { asked: null, openKey: null }, attachments: { voice: "none", ownPost: false, foreignPost: false, media: false }, hasText: true,
  outsidePlace: null, quote: "", ...over,
});
const ctx = (over: Partial<OperatorContext> = {}): OperatorContext => ({
  channel: "WHATSAPP", phoneKnown: true, leadExists: true, leadPending: false, cardAgentActive: true,
  noAgentWhen: { ru: "завтра с 09:30", tg: "пагоҳ аз соати 09:30" }, recruiterPath: false, ad: { topic: null, propertyId: null }, focus: null,
  callbackWhen: { ru: "в ближайшее время", tg: "ба зудӣ" }, maxPhoneAsks: 2, vacancies: { open: [], contactPhone: "+992 00 000 00 01" },
  brandName: "Royal Home", officePhone: "+992 00 000 00 02", sellerCommissionPercent: 2, outOfArea: false, ...over,
});
/** Заявка принята, бот уже сказал «заявка у агента» и только что отметил «передал агенту» (серия). */
function afterLead(over: Partial<OperatorState["flags"]> = {}): OperatorState {
  const s = initialOperatorState();
  s.role = "seller"; s.step = "done"; s.leadAccepted = true; s.language = "tg";
  s.spoken = { lead_reminder: 1, note_added: 1, question_noted: 1 };
  s.flags = { ...s.flags, lastAck: true, leadHere: true, ...over };
  return s;
}
function settle(state: OperatorState, turn: Understanding, c: OperatorContext) {
  const d = decide(structuredClone(state), turn, c);
  markOperatorContentSilence(d, turn, c);
  return d;
}

describe("Б2: после заявки клиент пишет по делу, бот молчит — свой код и пометка агенту", () => {
  it("39032492: «???» после заявки, напоминание уже звучало — тишина «по содержанию» и пометка агенту", () => {
    const turn = u({ hasText: false, quote: "???" });
    const d = settle(afterLead(), turn, ctx());
    expect(d.steps).toEqual([]);
    expect(d.contentSilence).toBe(true);
    expect(d.actions).toContainEqual(expect.objectContaining({ type: "append_note", note: expect.stringContaining("???") }));
  });

  it("910f2298 / ab9ac246: требования к дому и «пришлите адрес» подряд после «передал агенту» — пометка есть, код «по содержанию»", () => {
    for (const quote of ["3 хонага об свет аз шаҳр берун не", "Адрестон партоен"]) {
      const turn = u({ quote, question: quote.startsWith("Адрес") ? "other" : "none", hasDetails: quote.startsWith("3") });
      const d = settle(afterLead(), turn, ctx({ recentTurn: true }));
      expect(d.steps, quote).toEqual([]);
      expect(d.contentSilence, quote).toBe(true);
      expect(d.actions.filter((a) => a.type === "append_note"), quote).toHaveLength(1);
    }
  });

  it("вложение без слов после заявки: пометка один раз на серию, код «по содержанию» у каждого", () => {
    const turn = u({ hasText: false, quote: "", attachments: { voice: "none", ownPost: false, foreignPost: false, media: true } });
    // Продавцу на первое фото бот уже ответил «получил» (photo_ack) — дальше вложения идут молча.
    const state = afterLead(); state.spoken.photo_ack = 1;
    const first = settle(state, turn, ctx({ recentTurn: false }));
    expect(first.contentSilence).toBe(true);
    expect(first.actions.filter((a) => a.type === "append_note")).toHaveLength(1);
    const next = settle(state, turn, ctx({ recentTurn: true }));
    expect(next.contentSilence).toBe(true);
    expect(next.actions.filter((a) => a.type === "append_note")).toHaveLength(0);
  });

  it("«ок», «спасибо», смайлик, приветствие, чужой пост, не по теме — намеренная тишина, как раньше", () => {
    for (const turn of [u({ ackOnly: true, quote: "Ок" }), u({ thanksOnly: true, quote: "Рахмат" }), u({ reaction: true, hasText: false, quote: "👍" }),
      u({ greetingOnly: true, quote: "Салом" }), u({ offTopic: true, quote: "Можем сделать индивидуальную платформу" }),
      u({ hasText: false, quote: "", attachments: { voice: "none", ownPost: false, foreignPost: true, media: false } })]) {
      expect(operatorContentMessage(turn), turn.quote).toBe(false);
      const d = settle(afterLead({ lastAck: false }), turn, ctx());
      expect(d.contentSilence, turn.quote).toBeUndefined();
    }
  });

  it("сотрудник сам ведёт переписку — это «уступил», а не тишина по содержанию; бот ответил — тоже нет", () => {
    const yielded = settle(afterLead(), u({ quote: "Адрестон партоен", question: "other" }), ctx({ staffActive: true }));
    expect(yielded.yielded).toBe(true);
    expect(yielded.contentSilence).toBeUndefined();
    const answered = settle(afterLead({ lastAck: false }), u({ quote: "Когда позвонят?", question: "status" }), ctx({ recentTurn: false }));
    expect(answered.steps.length).toBeGreaterThan(0);
    expect(answered.contentSilence).toBeUndefined();
  });

  it("весь ход оператора (без модели): «???» после заявки — тишина, contentSilence и пометка доходят до результата", async () => {
    const now = new Date();
    const result = await runOperatorTurn({ storedState: serializeOperatorState(afterLead(), now), now, ctx: ctx(),
      input: { current: "???", recent: [{ role: "assistant", text: "Дархостатон назди агент аст." }, { role: "user", text: "???" }] } });
    expect(result.text).toBeNull();
    expect(result.contentSilence).toBe(true);
    expect(result.actions).toContainEqual(expect.objectContaining({ type: "append_note" }));
  });

  it("код тишины «по содержанию» — НЕ намеренная тишина: сторож «клиент ждёт» её видит, мгновенная дверь оставляет сторожу", () => {
    expect(LEAD_ONLY_OPERATOR_SILENT_CONTENT).toBe("lead_only_operator_silent_content");
    expect(customerTurnSilenceIsIntended(LEAD_ONLY_OPERATOR_SILENT_CONTENT)).toBe(false);
    expect(INTENTIONAL_SILENCE_REASONS.has(LEAD_ONLY_OPERATOR_SILENT_CONTENT)).toBe(false);
    expect(CUSTOMER_TURN_SWEEP_ONLY).toContain(LEAD_ONLY_OPERATOR_SILENT_CONTENT);
    expect(customerTurnSilenceIsIntended("lead_only_operator_silent")).toBe(true);
  });

  it("объяснение директору (почему бот молчал): код «по содержанию» — словами и не «сбой», без служебного кода", async () => {
    const { silenceReasonWords } = await import("../src/lib/botConversationExplain.js");
    const reason = silenceReasonWords(LEAD_ONLY_OPERATOR_SILENT_CONTENT);
    expect(reason.kind).not.toBe("bug");
    expect(reason.words).not.toContain(LEAD_ONLY_OPERATOR_SILENT_CONTENT);
    expect(reason.words).toContain("пометка");
  });
});
