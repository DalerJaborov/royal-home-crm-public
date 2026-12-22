import { describe, expect, it } from "vitest";
import {
  chooseRedialOrder,
  clientFirstSkipLogLine,
  clientFirstSkipReason,
  normalizeRedialReason,
  nextMorning,
  OUTBOUND_REDIAL_MAX_CALLS,
  planRedialStep,
  redialDailyLimitReached,
  redialTaskText,
  redialWhenText,
} from "../src/lib/telephony/outboundRedialPlan.js";
import { outcomeFromRobotResult, buildClientFirstPrompt, CLIENT_FIRST_GREETING_RU } from "../src/lib/telephony/outboundRedialClientFirst.js";
import { outcomeFromCallAttempt } from "../src/lib/telephony/outboundRedialResult.js";
import { alignToRedialWindow, isRedialWorkingTime } from "../src/lib/telephony/redialSchedule.js";

/**
 * Автодозвон агента (17.12.2026): чистое расписание пауз по причине недозвона и выбор порядка звонка. Без базы.
 * Душанбе = UTC+5: 06:00Z это 11:00 (окно 09:30-18:00).
 */
const START = "09:30";
const END = "18:00";
const at = (iso: string) => new Date(iso);
const PHONE = "+992900123456";
const plan = (reason: Parameters<typeof planRedialStep>[0]["reason"], callsDone: number, from: Date, phone = PHONE) =>
  planRedialStep({ reason, phone, callsDone, from, workStart: START, workEnd: END });

describe("паузы по причине недозвона", () => {
  const NOON = at("2026-12-18T06:00:00Z");
  it("занято: через 5 минут", () => {
    expect(plan("BUSY", 0, NOON)).toEqual({ kind: "call", at: at("2026-12-18T06:05:00Z") });
  });
  it("не ответил: через 30 минут, потом через 2 часа", () => {
    expect(plan("NOANSWER", 0, NOON)).toEqual({ kind: "call", at: at("2026-12-18T06:30:00Z") });
    expect(plan("NOANSWER", 1, NOON)).toEqual({ kind: "call", at: at("2026-12-18T08:00:00Z") });
  });
  it("не ответил: после двух звонков больше не звоним, подсказка про WhatsApp", () => {
    expect(plan("NOANSWER", 2, NOON)).toEqual({ kind: "whatsapp", why: "exhausted" });
  });
  it("выключен: через 2 часа, потом следующим утром", () => {
    expect(plan("CHANUNAVAIL", 0, NOON)).toEqual({ kind: "call", at: at("2026-12-18T08:00:00Z") });
    // 14:00 по Душанбе: следующее утро 09:30 = 04:30Z следующего дня
    expect(plan("CHANUNAVAIL", 1, at("2026-12-18T09:00:00Z"))).toEqual({ kind: "call", at: at("2026-12-19T04:30:00Z") });
  });
  it("сеть не пропускает: не звоним, подсказка про WhatsApp", () => {
    expect(plan("CONGESTION", 0, NOON)).toEqual({ kind: "whatsapp", why: "network" });
  });
  it("иностранный номер и пустой номер: не звоним", () => {
    expect(plan("NOANSWER", 0, NOON, "+79161234567")).toEqual({ kind: "whatsapp", why: "foreign" });
    expect(plan("BUSY", 0, NOON, "")).toEqual({ kind: "whatsapp", why: "foreign" });
  });
  it("не больше трёх звонков в серии, даже у занято", () => {
    expect(plan("BUSY", OUTBOUND_REDIAL_MAX_CALLS - 1, NOON).kind).toBe("call");
    expect(plan("BUSY", OUTBOUND_REDIAL_MAX_CALLS, NOON)).toEqual({ kind: "whatsapp", why: "exhausted" });
    // Набор, где агент не снял трубку, тоже в общем пределе «2 раза и всё».
    expect(
      planRedialStep({ reason: "NOANSWER", phone: "+992900000001", callsDone: 1, agentMisses: 1, from: NOON, workStart: "09:30", workEnd: "18:00" })
    ).toEqual({ kind: "whatsapp", why: "exhausted" });
    expect(OUTBOUND_REDIAL_MAX_CALLS).toBe(2);
  });
});

describe("только рабочие часы по Душанбе", () => {
  it("пауза выпала на вечер: переносится на утро 09:30", () => {
    // 17:40 в Душанбе (12:40Z) + 30 минут = 18:10, окно закрыто
    expect(plan("NOANSWER", 0, at("2026-12-18T12:40:00Z"))).toEqual({ kind: "call", at: at("2026-12-19T04:30:00Z") });
  });
  it("недозвон ночью: ближайшее начало окна", () => {
    // 23:00 в Душанбе (18:00Z) + 5 минут: ночь
    expect(plan("BUSY", 0, at("2026-12-18T18:00:00Z"))).toEqual({ kind: "call", at: at("2026-12-19T04:30:00Z") });
  });
  it("nextMorning: следующий день, даже если сейчас раннее утро", () => {
    expect(nextMorning(at("2026-12-18T01:00:00Z"), START)).toEqual(at("2026-12-19T04:30:00Z"));
  });
});

describe("выходные и праздники (второе ревью 17.12, п.1)", () => {
  // 18.12.2026 пятница (5), 19.12 суббота (6), 20.12 воскресенье (0), 21.12 понедельник.
  const withCal = (from: Date, calendar: Parameters<typeof planRedialStep>[0]["calendar"], reason: "NOANSWER" | "CHANUNAVAIL" = "NOANSWER", callsDone = 0) =>
    planRedialStep({ reason, phone: PHONE, callsDone, from, workStart: START, workEnd: END, calendar });
  it("вечер пятницы, у агента выходной суббота: звонок в воскресенье утром", () => {
    expect(withCal(at("2026-12-18T12:40:00Z"), { agentDaysOff: [6] })).toEqual({ kind: "call", at: at("2026-12-20T04:30:00Z") });
  });
  it("общие выходные суббота и воскресенье: звонок в понедельник утром", () => {
    expect(withCal(at("2026-12-18T12:40:00Z"), { companyDaysOff: [6, 0] })).toEqual({ kind: "call", at: at("2026-12-21T04:30:00Z") });
  });
  it("«следующим утром» выпало на праздник компании: следующий рабочий день", () => {
    expect(withCal(at("2026-12-18T09:00:00Z"), { companyHolidays: ["2026-12-19"] }, "CHANUNAVAIL", 1)).toEqual({ kind: "call", at: at("2026-12-20T04:30:00Z") });
  });
  it("пауза внутри рабочего дня не сдвигается; пустой календарь — как раньше", () => {
    expect(withCal(at("2026-12-18T06:00:00Z"), { agentDaysOff: [6] })).toEqual({ kind: "call", at: at("2026-12-18T06:30:00Z") });
    expect(withCal(at("2026-12-18T12:40:00Z"), {})).toEqual(plan("NOANSWER", 0, at("2026-12-18T12:40:00Z")));
  });
  it("сегодня выходной агента, звонок днём: на начало его следующего рабочего дня", () => {
    expect(alignToRedialWindow(at("2026-12-19T06:00:00Z"), START, END, { agentDaysOff: [6] })).toEqual(at("2026-12-20T04:30:00Z"));
    expect(isRedialWorkingTime(at("2026-12-19T06:00:00Z"), START, END, { agentDaysOff: [6] })).toBe(false);
    expect(isRedialWorkingTime(at("2026-12-19T06:00:00Z"), START, END, {})).toBe(true);
  });
  it("семь выходных на двоих: не зависает", () => {
    const res = alignToRedialWindow(at("2026-12-18T06:00:00Z"), START, END, { companyDaysOff: [0, 1, 2, 3], agentDaysOff: [4, 5, 6] });
    expect(res.getTime()).toBeGreaterThan(at("2027-06-01T00:00:00Z").getTime());
  });
});

describe("normalizeRedialReason", () => {
  it("известные причины остаются, всё остальное это «не ответил»", () => {
    expect(normalizeRedialReason("BUSY")).toBe("BUSY");
    expect(normalizeRedialReason("CHANUNAVAIL")).toBe("CHANUNAVAIL");
    expect(normalizeRedialReason("CONGESTION")).toBe("CONGESTION");
    expect(normalizeRedialReason("CANCEL")).toBe("NOANSWER");
    expect(normalizeRedialReason(undefined)).toBe("NOANSWER");
  });
});

describe("порядок звонка: сначала клиент или сначала агент", () => {
  const base = { clientFirstEnabled: true, agentBusy: false, agentReachable: true, connectRoute: "present" as const, promptsReady: true, robotReady: true };
  it("всё готово: сначала клиент", () => {
    expect(chooseRedialOrder(base)).toBe("client_first");
    expect(clientFirstSkipReason(base)).toBeNull();
  });
  it("рубильник выключен: сначала агент", () => {
    expect(chooseRedialOrder({ ...base, clientFirstEnabled: false })).toBe("agent_first");
  });
  it("агенту некуда звонить: сначала агент", () => {
    expect(chooseRedialOrder({ ...base, agentReachable: false })).toBe("agent_first");
    expect(clientFirstSkipReason({ ...base, agentReachable: false })).toBe("agent_unreachable");
  });
  it("на станции нет пути royalhome-redial-connect: сначала агент, как до 19.12 (предохранитель)", () => {
    expect(chooseRedialOrder({ ...base, connectRoute: "missing" })).toBe("agent_first");
    expect(clientFirstSkipReason({ ...base, connectRoute: "missing" })).toBe("route_missing");
  });
  it("станция не ответила про путь: не «да», сначала агент", () => {
    expect(chooseRedialOrder({ ...base, connectRoute: "unknown" })).toBe("agent_first");
    expect(clientFirstSkipReason({ ...base, connectRoute: "unknown" })).toBe("route_unknown");
  });
  it("путь есть, но станция ещё не скачала фразы: сначала агент (агент не услышит английский, клиент — тишину)", () => {
    expect(chooseRedialOrder({ ...base, promptsReady: false })).toBe("agent_first");
    expect(clientFirstSkipReason({ ...base, promptsReady: false })).toBe("prompts_missing");
  });
  it("робот не готов: сначала агент", () => {
    expect(chooseRedialOrder({ ...base, robotReady: false })).toBe("agent_first");
    expect(clientFirstSkipReason({ ...base, robotReady: false })).toBe("robot_not_ready");
  });
  it("агент в разговоре: ждать, звонить не надо ни так ни так", () => {
    expect(chooseRedialOrder({ ...base, agentBusy: true })).toBe("wait");
    expect(chooseRedialOrder({ ...base, clientFirstEnabled: false, agentBusy: true })).toBe("wait");
  });
  it("строка журнала: причина словами и номер карточки, без телефона", () => {
    const line = clientFirstSkipLogLine("route_missing", 463);
    expect(line).toContain("463");
    expect(line).toContain("royalhome-redial-connect");
    expect(line).not.toMatch(/\d{9}/);
  });
});

describe("суточный предел звонков клиенту", () => {
  it("достигнут на предельном числе", () => {
    expect(redialDailyLimitReached(2, 3)).toBe(false);
    expect(redialDailyLimitReached(3, 3)).toBe(true);
    expect(redialDailyLimitReached(0, 0)).toBe(false);
  });
});

describe("текст задачи агенту", () => {
  const NOW = at("2026-12-18T06:00:00Z");
  it("«CRM перезвонит сама в 14:30», без «попытка N из 3»", () => {
    const text = redialTaskText({ kind: "call", at: at("2026-12-18T09:30:00Z") }, NOW);
    expect(text).toBe("CRM перезвонит сама в 14:30");
    expect(text).not.toMatch(/попытка/);
  });
  it("завтра и дальше", () => {
    expect(redialWhenText(at("2026-12-19T04:30:00Z"), NOW)).toBe("завтра в 09:30");
    expect(redialWhenText(at("2026-12-21T04:30:00Z"), NOW)).toBe("21.12 в 09:30");
  });
  it("WhatsApp-подсказки по причинам", () => {
    expect(redialTaskText({ kind: "whatsapp", why: "foreign" }, NOW)).toContain("WhatsApp");
    expect(redialTaskText({ kind: "whatsapp", why: "network" }, NOW)).toContain("WhatsApp");
    expect(redialTaskText({ kind: "whatsapp", why: "exhausted" }, NOW)).toContain("WhatsApp");
  });
});

describe("итоги звонков автодозвона", () => {
  it("исход звонка станции в исход очереди", () => {
    expect(outcomeFromCallAttempt("TALKED")).toBe("answered");
    expect(outcomeFromCallAttempt("NO_ANSWER")).toBe("no_answer");
    expect(outcomeFromCallAttempt("AGENT_NO_PICKUP")).toBe("agent_no_pickup");
    expect(outcomeFromCallAttempt("CANCELLED")).toBe("agent_no_pickup");
  });
  it("робот: достучались только при переводе; ответил без перевода, значит ждёт звонка агента (находка 2, 17.12)", () => {
    expect(outcomeFromRobotResult({ clientSpoke: true, transferred: false })).toBe("client_waiting");
    expect(outcomeFromRobotResult({ clientSpoke: false, transferred: true })).toBe("transferred");
    expect(outcomeFromRobotResult({ clientSpoke: false })).toBe("no_answer");
  });
  it("фраза робота: на «вы», без «ты», без длинного тире", () => {
    expect(CLIENT_FIRST_GREETING_RU).not.toMatch(/—/);
    expect(buildClientFirstPrompt({ clientName: "Фарход" })).toContain("на «вы»");
    expect(buildClientFirstPrompt({ clientName: "Фарход" })).toContain("connect_specialist");
  });
});
