import { describe, expect, it, vi } from "vitest";
import {
  INVALID_PHONE_CALL_ERROR,
  clientCreateSchema,
  isDialableTajikNumber,
  isPlausibleClientPhone,
  isPlausibleOwnerContact,
  normalizePhoneDigits,
  notDialableReasonShort,
  phoneDigitProblem,
  phoneDigitProblemText,
  stationDialRefusal,
  tajikPhoneOrNull,
  toLocalDialDigits,
} from "@royal-home/shared";
import {
  extractAllPhones,
  extractPhoneOccurrences,
  extractTypedPhone,
  extractVolunteeredPhone,
  looksDialable,
  unparsedPhoneAttempt,
  unreadablePhoneAttempt,
} from "../src/lib/shared/phoneText.js";
import { normalizeCandidatePhone } from "../src/lib/candidatePhone.js";
import { normalizeDialNumber } from "../src/lib/telephony/ariClient.js";
import { notDialableWhy, redialTaskText } from "../src/lib/telephony/outboundRedialPlan.js";
import { dropUnchangedPhoneFields } from "../src/lib/unchangedPhoneFields.js";
import { normalizeTjPhone } from "../src/lib/market/parseListingText.js";
import { planMustReachMiss } from "../src/lib/mustReach.js";

// Живых вызовов модели нет: понимание оператора — запасные правила кода (model → null).
const { callAiText } = vi.hoisted(() => ({ callAiText: vi.fn(async (): Promise<unknown> => { throw new Error("нет ключа на стенде"); }) }));
vi.mock("../src/ai/client.js", async (importOriginal) => ({ ...(await importOriginal<typeof import("../src/ai/client.js")>()), callAiText }));
const { runOperatorTurn } = await import("../src/ai/operator/index.js");
const { operatorPhoneProblem } = await import("../src/ai/operator/understand.js");
type Ctx = import("../src/ai/operator/types.js").OperatorContext;

/**
 * «+992» И ВОСЕМЬ ЦИФР (24.12.2026, класс «номер с неверным числом цифр»).
 *
 * Живой случай (Instagram): клиент написал «+992» и восемь цифр вместо девяти. Разбор принял это за «любой
 * международный номер с плюсом», бот ответил «номер получил, агент позвонит», карточка завелась, агенты
 * пять раз за 11 дней звонили в никуда, а заметки называли номер «не таджикским». Номера здесь вымышленные
 * (код «00», которого нет ни у одного оператора).
 *
 * Правило одно и только по длине (владелец 24.12.2026: «вдруг какие-то новые операторы выйдут»): у
 * таджикского номера ровно девять цифр после 992, у иностранного 10–15 вместе с кодом. Списка кодов
 * операторов нет — номер с незнакомым кодом обязан проходить.
 */
const SHORT_TJ = "+992 00 000 101"; // 8 цифр после 992 — форма живого случая
const LONG_TJ = "+992 20 000 10 012"; // 10 цифр после 992
const UNKNOWN_PREFIX = ["+992 20 000 10 07", "+992 01 000 10 07", "200001007", "0200001007", "992 0 20 000 10 07"];
const FOREIGN = ["+7 900 000 00 01", "+1 202 000 0001", "+44 20 0000 0001", "89000000001"];

describe("общее правило длины (packages/shared/tajikPhone.ts)", () => {
  it("таджикский: ровно девять цифр после 992 — и любой код оператора", () => {
    for (const phone of UNKNOWN_PREFIX) {
      expect(isPlausibleClientPhone(phone), phone).toBe(true);
      expect(phoneDigitProblem(phone), phone).toBeNull();
      expect(isDialableTajikNumber(normalizePhoneDigits(phone.replace(/\D/g, ""))), phone).toBe(true);
      expect(stationDialRefusal(normalizePhoneDigits(phone.replace(/\D/g, ""))), phone).toBeNull();
    }
  });

  it("иностранный номер правильной длины проходит", () => {
    for (const phone of FOREIGN) expect(isPlausibleClientPhone(phone), phone).toBe(true);
  });

  it("«+992» и восемь цифр — не номер; сказано, чего не хватает", () => {
    expect(isPlausibleClientPhone(SHORT_TJ)).toBe(false);
    expect(phoneDigitProblem(SHORT_TJ)).toEqual({ kind: "short", tajik: true, digits: 8, off: 1 });
    expect(phoneDigitProblemText(SHORT_TJ)).toBe("В номере не хватает одной цифры, уточните у клиента");
    expect(phoneDigitProblem(LONG_TJ)).toEqual({ kind: "long", tajik: true, digits: 10, off: 1 });
    expect(phoneDigitProblemText(LONG_TJ)).toBe("В номере лишняя цифра, уточните у клиента");
    expect(phoneDigitProblem("99200000101")?.tajik).toBe(true); // без «+» — тот же счёт
  });

  it("причина отказа звонка — не «номер не таджикский», а «не хватает цифры»", () => {
    expect(notDialableReasonShort(SHORT_TJ)).toBe("в номере не хватает одной цифры");
    expect(notDialableReasonShort("+7 900 000 00 01")).toBe("номер не таджикский");
    expect(stationDialRefusal(SHORT_TJ)).toMatch(/^В номере не хватает одной цифры, станция его не наберёт/u);
    expect(stationDialRefusal(SHORT_TJ)).not.toMatch(/не таджикский/u);
    expect(stationDialRefusal("12345")).toBe(INVALID_PHONE_CALL_ERROR);
  });

  it("пустой и закрытый маской номер правило не судит", () => {
    expect(phoneDigitProblem("")).toBeNull();
    expect(phoneDigitProblem(null)).toBeNull();
    expect(phoneDigitProblem("+9920000••101")).toBeNull();
  });

  it("чужой номер не собирается из «хвоста»: +992 с восемью цифрами — null, а не другой номер", () => {
    expect(tajikPhoneOrNull(SHORT_TJ)).toBeNull();
    expect(normalizeTjPhone(SHORT_TJ)).toBeNull();
    expect(normalizeTjPhone("+7 900 000 00 01")).toBeNull();
    expect(normalizeTjPhone("+992 20 000 10 07")).toBe("+992200001007");
    // Ручной набор: лишняя цифра не обрезается до «девяти таджикских» — иначе звонок постороннему.
    expect(toLocalDialDigits(LONG_TJ)).toBe("9922000010012");
    expect(toLocalDialDigits("+992 20 000 10 07")).toBe("200001007");
  });
});

describe("разбор номера из переписки (lib/shared/phoneText.ts)", () => {
  it("живой случай: «+992» и восемь цифр не становится номером ни одним путём", () => {
    expect(extractVolunteeredPhone(SHORT_TJ)).toBeNull();
    expect(extractTypedPhone(SHORT_TJ)).toBeNull();
    expect(extractAllPhones(SHORT_TJ)).toEqual([]);
    expect(looksDialable("+99200000101")).toBe(false);
  });

  it("…а становится попыткой номера: бот переспрашивает, сторож видит", () => {
    expect(unparsedPhoneAttempt(SHORT_TJ)).toBe(SHORT_TJ);
    expect(unreadablePhoneAttempt(SHORT_TJ)).toMatchObject({ kind: "short", missing: 1 });
    expect(unreadablePhoneAttempt(LONG_TJ)).toMatchObject({ kind: "long" });
  });

  it("незнакомый код оператора и иностранный номер разбираются как раньше", () => {
    expect(extractVolunteeredPhone("мой номер +992 20 000 10 07")).toBe("+992200001007");
    expect(extractVolunteeredPhone("200001007")).toBe("+992200001007");
    expect(extractTypedPhone("01 000 10 07")).toBe("+992010001007");
    expect(extractVolunteeredPhone("+7 900 000 00 01")).toBe("+79000000001");
  });

  it("маскировка расшифровки по-прежнему прячет цифры кривого номера", () => {
    const occ = extractPhoneOccurrences(`перезвоните на ${SHORT_TJ}`, { includeUnclear: true });
    expect(occ.some((o) => o.unclear && o.raw.includes("000"))).toBe(true);
  });

  it("номер кандидата (вакансии): без списка кодов, длина — общим правилом", () => {
    expect(normalizeCandidatePhone("200001007")).toBe("+992200001007");
    expect(normalizeCandidatePhone("0100001007")).toBe("+992100001007");
    expect(normalizeCandidatePhone(SHORT_TJ)).toBeUndefined();
  });
});

describe("карточка клиента: схема (clientPhoneSchema)", () => {
  const base = { fullName: "Тест Клиент", source: "INSTAGRAM" as const };
  it("«+992» и восемь цифр отвергается понятным текстом", () => {
    const parsed = clientCreateSchema.safeParse({ ...base, phone: SHORT_TJ });
    expect(parsed.success).toBe(false);
    expect(JSON.stringify(parsed.error?.flatten())).toContain("не хватает одной цифры");
  });
  it("запасной номер — то же правило", () => {
    const parsed = clientCreateSchema.safeParse({ ...base, phone: "+992200001007", extraPhones: [LONG_TJ] });
    expect(parsed.success).toBe(false);
  });
  it("незнакомый код и иностранный номер проходят", () => {
    for (const phone of [...UNKNOWN_PREFIX, ...FOREIGN]) {
      expect(clientCreateSchema.safeParse({ ...base, phone }).success, phone).toBe(true);
    }
  });
});

describe("бот: номер с неверным числом цифр — вежливый переспрос, а не «номер получил»", () => {
  const ctx = (over: Partial<Ctx> = {}): Ctx => ({ channel: "INSTAGRAM", phoneKnown: false, leadExists: false, leadPending: false, cardAgentActive: true,
    noAgentWhen: { ru: "завтра с 09:30", tg: "пагоҳ аз соати 09:30" }, recruiterPath: true, ad: { topic: null, propertyId: null },
    focus: null, callbackWhen: { ru: "в ближайшее время", tg: "ба зудӣ" }, maxPhoneAsks: 2,
    vacancies: { open: [], contactPhone: "+992 00 000 00 01" }, brandName: "Royal Home", officePhone: "+992 00 000 00 02",
    sellerCommissionPercent: 2, outOfArea: false, ...over } as Ctx);
  const turn = (text: string, storedState: unknown = null, over: Partial<Ctx> = {}) =>
    runOperatorTurn({ storedState, input: { current: text }, ctx: ctx(over), model: async () => null });

  it("признак: только таджикский счёт и только длина", () => {
    expect(operatorPhoneProblem(SHORT_TJ)).toEqual({ kind: "short" });
    expect(operatorPhoneProblem(LONG_TJ)).toEqual({ kind: "long" });
    expect(operatorPhoneProblem("+992 20 000 10 07")).toBeNull();
    expect(operatorPhoneProblem("Цена 1 350 000 сомони")).toBeNull();
  });

  it("форма живого случая: продавец, бот попросил номер, клиент прислал «+992» и восемь цифр", async () => {
    const first = await turn("Мехоҳам хонаамро фурӯшам");
    const second = await turn("Ду ошёна, Шоҳмансур", first.stored);
    const third = await turn(SHORT_TJ, second.stored);
    const keys = third.steps?.map((step) => step.key) ?? [];
    expect(keys).toContain("phone_check_short");
    expect(keys).not.toContain("phone_received");
    expect(third.text).not.toMatch(/гирифтам|получил/iu);
    // Таджикский разговор — таджикский ответ, на «шумо», без «лутфан».
    expect(third.text).toMatch(/нависед/u);
    expect(third.text).not.toMatch(/лутфан/iu);
    // Заявка с кривым номером не заводится.
    expect(JSON.stringify(third.actions ?? [])).not.toContain("99200000101");
  });

  it("исправленный номер следом — заявка и «номер получил»", async () => {
    const first = await turn("Хочу продать квартиру");
    const bad = await turn(SHORT_TJ, first.stored);
    expect(bad.steps?.map((s) => s.key)).toContain("phone_check_short");
    const good = await turn("+992 00 000 10 17", bad.stored);
    const keys = good.steps?.map((s) => s.key) ?? [];
    expect(keys.some((k) => k === "phone_received" || k.startsWith("lead_"))).toBe(true);
  });

  it("переспрос — не больше двух раз, дальше зовём человека", async () => {
    let state: unknown = null;
    const asks: string[] = [];
    let last: Awaited<ReturnType<typeof turn>> | null = null;
    for (const text of ["Хочу продать квартиру", SHORT_TJ, "+992 00 000 102", "+992 00 000 103"]) {
      last = await turn(text, state);
      state = last.stored;
      asks.push(...(last.steps ?? []).map((s) => s.key).filter((k) => k.startsWith("phone_check")));
    }
    expect(asks).toHaveLength(2);
    expect(JSON.stringify(last?.actions ?? [])).toContain("call_staff");
  });

  it("русский разговор — по-русски, на «вы», одна просьба без второго вопроса", async () => {
    const first = await turn("Хочу продать квартиру");
    const bad = await turn(SHORT_TJ, first.stored);
    expect(bad.text).toMatch(/не хватает/u);
    expect((bad.text.match(/\?/gu) ?? []).length).toBe(0);
  });

  it("WhatsApp: номер известен по каналу — без переспроса", async () => {
    const result = await turn(SHORT_TJ, null, { channel: "WHATSAPP", phoneKnown: true });
    expect(result.steps?.map((s) => s.key) ?? []).not.toContain("phone_check_short");
  });
});

describe("задача «Дозвониться»: номер под подозрением", () => {
  const hours = { start: "09:00", end: "18:00" } as Parameters<typeof planMustReachMiss>[0]["hours"];
  it("сеть не пропустила звонок, номер под подозрением — «уточните номер в переписке»", () => {
    const from = new Date("2026-12-24T06:00:00Z");
    expect(planMustReachMiss({ reason: "CONGESTION", missesBefore: 0, from, hours, numberSuspect: true }).text).toMatch(/уточните номер в переписке/u);
    expect(planMustReachMiss({ reason: "CONGESTION", missesBefore: 0, from, hours }).text).toMatch(/Напишите клиенту в переписке/u);
  });
});

/** Ревью 24.12.2026: одна нормализация на карточку, станцию и набор; старые записи не ломаются. */
describe("одно правило: что карточка принимает, то станция и набирает", () => {
  it.each(["+992 0 00 123 4567", "00992 00 123 4567", "0 00 123 4567", "00 123 4567", "+992001234567"])("«%s» — и в карточку, и в звонок", (raw) => {
    expect(isPlausibleClientPhone(raw)).toBe(true);
    expect(isDialableTajikNumber(raw)).toBe(true);
    expect(normalizeDialNumber(raw)).toBe("001234567");
    expect(toLocalDialDigits(raw)).toBe("001234567");
  });

  it("десять цифр без «+» и без нуля — уточнить (у иностранного здесь нет кода страны); «7…»/«8…» из 11 цифр — иностранный, как был", () => {
    expect(isPlausibleClientPhone("0012345678")).toBe(true); // местный набор через ноль
    expect(phoneDigitProblem("9001234567")).toMatchObject({ tajik: true, kind: "long", off: 1 });
    expect(isPlausibleClientPhone("79161234567")).toBe(true);
    expect(isPlausibleClientPhone("89161234567")).toBe(true);
    expect(isPlausibleClientPhone("+9161234567")).toBe(true); // с «+» человек сам указал код страны
  });

  it("номер собственника: два номера в поле можно, как и раньше; «+992» и восемь цифр — нет", () => {
    expect(isPlausibleOwnerContact("+992 00 123 4567, +992 00 765 4321")).toBe(true);
    expect(isPlausibleOwnerContact("00 123 4567 или 00 765 4321")).toBe(true);
    // Два номера без разделителя не угадываем (ревью #650): форма просит запятую.
    expect(isPlausibleOwnerContact("00 123 4567 00 765 4321")).toBe(false);
    expect(isPlausibleOwnerContact("+992 00 123 456")).toBe(false);
    expect(isPlausibleOwnerContact("+992 00 123 4567, +992 00 765 432")).toBe(false);
  });

  it("разбор объявления: «00992…» и два номера в поле снова дают номер (первый)", () => {
    expect(normalizeTjPhone("00992 00 123 4567")).toBe("+992001234567");
    expect(normalizeTjPhone("00 123 4567, 00 765 4321")).toBe("+992001234567"); // первый — одна дверь с полем собственника
    expect(normalizeTjPhone("+992 00 123 456")).toBeNull();
  });

  it("неизменённый номер убирается из тела правки до проверки", () => {
    const body = { phone: " +992 00 123 456 ", extraPhones: ["+992 00 765 4321"], budget: 1 };
    expect(dropUnchangedPhoneFields(body, { phone: "+992 00 123 456", extraPhones: ["+992 00 765 4321"] }, ["phone", "extraPhones"])).toEqual({ budget: 1 });
    expect(dropUnchangedPhoneFields(body, { phone: "+992 00 999 999", extraPhones: [] }, ["phone", "extraPhones"])).toEqual(body);
  });

  it("задача и СМС не называют таджикский номер с опечаткой «иностранным»", () => {
    expect(notDialableWhy("+992 00 123 456")).toBe("bad_number");
    expect(redialTaskText({ kind: "whatsapp", why: notDialableWhy("+992 00 123 456") }, new Date())).not.toContain("иностранный");
    expect(notDialableWhy("+79161234567")).toBe("foreign");
  });
});
