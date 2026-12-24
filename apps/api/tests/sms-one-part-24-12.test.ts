import { readdirSync, readFileSync, statSync } from "node:fs";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { smsLength, smsFitsOnePart, pickOnePartText } from "@royal-home/shared";

/**
 * СМС В ОДНУ ЧАСТЬ (поток R, 24.12.2026; владелец: деньги на СМС кончились, одно сообщение раздувалось в 2-3 части).
 * Кириллица: 70 знаков на часть, дальше по 67; платная каждая часть.
 *
 * Сторож: (1) все места отправки перечислены (новое место без строки здесь краснит тест: человек решает, как
 * уложить его текст в одну часть); (2) у каждого текста худший реальный случай влезает в одну часть;
 * (3) sendSms при длинном тексте пишет предупреждение, но не блокирует отправку; (4) остаток берегут для кодов входа.
 */

const { prisma } = await import("../src/db.js");
const SRC = path.resolve(__dirname, "../src");

function walk(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const full = path.join(dir, name);
    if (statSync(full).isDirectory()) return name === "generated" ? [] : walk(full);
    return full.endsWith(".ts") ? [full] : [];
  });
}
const rel = (f: string) => path.relative(SRC, f).split(path.sep).join("/");

/** Место отправки → чем уложено в одну часть. */
const SENDERS: Record<string, string> = {
  "lib/loginSmsCode.ts": "«код 123456. Никому его не сообщайте.» (52 знака; привязка Telegram — «Отправьте его боту», 64)",
  "lib/newcomerChain.ts": "варианты от полного к краткому под ссылку Telegram (pickOnePartText)",
  "lib/ownerReport/delivery.ts": "ИСКЛЮЧЕНИЕ: секретная ссылка отчёта 70 знаков не укорачивается, потолок две части",
  "lib/telephony/missedCallFollowup.ts": "текст из настроек, по умолчанию 66 знаков; экран считает части",
  "lib/telephony/liveVoiceClientTools.ts": "подтверждение показа: варианты (pickOnePartText)",
  "lib/telephony/liveVoicePropertyTools.ts": "ссылки по звонку: propertiesSmsPlan (сколько объектов влезло)",
  "routes/properties/smsShare.ts": "объект клиенту: варианты под короткую ссылку (propertySmsText)",
  "routes/sms.ts": "проверочное СМС владельцу, 69 знаков",
};

describe("все места отправки СМС перечислены", () => {
  it("sendSms( зовут только известные файлы; payomSend( — только lib/sms", () => {
    const callers = new Set<string>();
    for (const file of walk(SRC)) {
      const code = readFileSync(file, "utf8");
      const r = rel(file);
      if (r.startsWith("lib/sms/")) continue;
      if (/\bsendSms\(/.test(code)) callers.add(r);
      expect(/\bpayomSend\(/.test(code), `${r}: прямой payomSend обходит sendSms`).toBe(false);
    }
    expect([...callers].sort()).toEqual(Object.keys(SENDERS).sort());
  });
});

describe("длина СМС в частях", () => {
  it("кириллица 70/67, «ҷ ӯ №» и длинное тире — тоже UCS-2, латиница 160/153, одна буква переводит всё сообщение", () => {
    expect(smsLength("а".repeat(70)).parts).toBe(1);
    expect(smsLength("а".repeat(71)).parts).toBe(2);
    expect(smsLength("а".repeat(134)).parts).toBe(2);
    expect(smsLength("а".repeat(135)).parts).toBe(3);
    for (const ch of ["ҷ", "ӯ", "№", "—", "ғ", "қ", "ҳ", "ӣ"]) {
      expect(smsLength(`a${ch}`).encoding, ch).toBe("UCS2");
    }
    expect(smsLength("a".repeat(160))).toMatchObject({ encoding: "GSM7", parts: 1 });
    expect(smsLength("a".repeat(161)).parts).toBe(2);
    expect(smsLength("a".repeat(153 * 2 + 1)).parts).toBe(3);
    expect(smsLength("a".repeat(100) + "ҷ")).toMatchObject({ encoding: "UCS2", parts: 2 });
    // Знаки расширения GSM-7 — две единицы; эмодзи в UCS-2 — две единицы.
    expect(smsLength("{".repeat(81)).parts).toBe(2);
    expect(smsLength("😀".repeat(36)).parts).toBe(2);
    expect(smsLength("")).toMatchObject({ parts: 0 });
  });

  it("pickOnePartText берёт первый вариант, что влез, иначе самый короткий", () => {
    expect(pickOnePartText(["а".repeat(80), "а".repeat(60), "а".repeat(10)])).toBe("а".repeat(60));
    expect(pickOnePartText(["а".repeat(90), "а".repeat(80)])).toBe("а".repeat(80));
  });
});

const SHORT = "https://crm.royalhome.tj/s/AbCdEfG";

describe("худший реальный случай каждого текста — одна часть", () => {
  it("код входа, подтверждение и привязка Telegram", async () => {
    const { codeText } = await import("../src/lib/loginSmsCode.js");
    for (const purpose of ["login", "step-up", "telegram-link"] as const) {
      const { text, journal } = codeText(purpose, "123456");
      expect(smsFitsOnePart(text), `${purpose}: ${smsLength(text).units}`).toBe(true);
      expect(text).toMatch(/код\D*123456/u); // автоподстановка iOS и Android ищет слово «код» и шесть цифр
      expect(journal).not.toContain("123456");
    }
    expect(codeText("step-up", "123456").journal).not.toBe(codeText("login", "123456").journal);
    // Код привязки Telegram человек отправляет боту: «никому не сообщайте» ему противоречит.
    expect(codeText("telegram-link", "123456").text).not.toContain("Никому");
    expect(codeText("telegram-link", "123456").text).toContain("боту");
  });

  it("СМС новичку: ссылка Telegram с кодом привязки", async () => {
    const { newcomerSmsText } = await import("../src/lib/newcomerChain.js");
    for (const bot of ["RoyalHomeBot", "RoyalHomeShabnam_bot", "royal_home_assistant_bot"]) {
      const text = newcomerSmsText(`https://t.me/${bot}?start=${"A".repeat(16)}`);
      expect(smsFitsOnePart(text), bot).toBe(true);
      expect(text).toContain(`https://t.me/${bot}?start=`);
    }
  });

  it("подтверждение показа", async () => {
    const { showingConfirmationText } = await import("../src/lib/telephony/liveVoiceClientTools.js");
    const at = new Date("2026-12-24T10:00:00Z");
    for (const where of ["", "Сино, ул. Айни", "Шоҳмансур, ул. Рӯдакӣ, ориентир Роҳи Оҳан"]) {
      const text = showingConfirmationText(at, where, "Нозияхон");
      expect(smsFitsOnePart(text), where).toBe(true);
    }
  });

  it("ссылки по звонку: несколько объектов — столько, сколько влезло, но не меньше одного", async () => {
    const { propertiesSmsPlan } = await import("../src/lib/telephony/liveVoicePropertyTools.js");
    const mk = (id: string, shortId: number) => ({ id, shortId, siteListingId: shortId, publishedOnSite: true, rooms: 3, areaSqm: 84.6, price: 1_250_000, currency: "TJS", district: { name: "Шоҳмансур" }, type: "APARTMENT" });
    const props = [mk("a", 1234), mk("b", 1235), mk("c", 1236)];
    const links = new Map(props.map((p, i) => [p.id, `https://crm.royalhome.tj/s/AbCdEf${i}`]));
    const plan = propertiesSmsPlan(props, links);
    expect(smsFitsOnePart(plan.text)).toBe(true);
    expect(plan.includedIds.length).toBeGreaterThanOrEqual(1);
    expect(plan.text).toContain("https://crm.royalhome.tj/s/AbCdEf0");
    // Без короткой ссылки (стенд) полная ссылка сайта тоже не должна терять объект совсем.
    expect(propertiesSmsPlan(props).includedIds.length).toBeGreaterThanOrEqual(1);
  });

  it("объект клиенту: имя и телефон агента не вытесняют номер, цену и ссылку", async () => {
    const { propertySmsText } = await import("../src/routes/properties/smsShare.js");
    const text = propertySmsText({
      shortId: 12345, title: "x", rooms: 3, areaSqm: 120.4, price: 1_250_000, currency: "USD", url: SHORT,
      agent: { fullName: "Абдурахмонзода Фарруххон", phone: "+992900000001" },
    });
    expect(smsFitsOnePart(text)).toBe(true);
    expect(text).toContain("№12345");
    expect(text).toContain(SHORT);
  });

  it("СМС после пропущенного: умолчание в схеме и в миграции — одна часть и один и тот же текст", () => {
    const schema = readFileSync(path.resolve(__dirname, "../prisma/schema.prisma"), "utf8");
    const def = /missedCallSmsText\s+String\s+@default\("([^"]+)"\)/.exec(schema)?.[1] ?? "";
    expect(def).toBe("Салом! Занги шуморо нагирифтем. Нависед/Пишите: wa.me/992777776001");
    expect(smsLength(def)).toMatchObject({ parts: 1, units: 66 });
    const mig = readFileSync(path.resolve(__dirname, "../prisma/migrations/20261224235000_missed_call_sms_one_part/migration.sql"), "utf8");
    expect(mig).toContain(`SET DEFAULT '${def}'`);
    // Свой текст владельца не трогаем: обновление только по точному совпадению со старым умолчанием.
    expect(mig).toMatch(/UPDATE "Settings" SET "missedCallSmsText" = '[^']+' WHERE "missedCallSmsText" = 'Салом\. Шумо занг задед/u);
  });

  it("проверочное СМС владельцу", () => {
    const code = readFileSync(path.join(SRC, "routes/sms.ts"), "utf8");
    const text = /text:\s*"([^"]+)",\s*\n\s*purpose:\s*"TEST"/.exec(code)?.[1] ?? "";
    expect(text.length).toBeGreaterThan(10);
    expect(smsFitsOnePart(text)).toBe(true);
  });

  it("отчёт владельцу (исключение): не больше двух частей, ссылку не укорачиваем", () => {
    const text = `Отчёт по объекту №12345: https://crm.royalhome.tj/o/${"A".repeat(43)}`;
    expect(smsLength(text).parts).toBeLessThanOrEqual(2);
  });
});

describe("sendSms: предупреждение о длине, запас остатка, короткие ссылки", () => {

  let saved: Record<string, unknown> = {};
  const FIELDS = ["smsProvider", "smsApiToken", "smsSender"] as const;
  const prevCrm = process.env.CRM_PUBLIC_URL;
  const phone = "+992900000099";

  beforeAll(async () => {
    const { encryptSecret } = await import("../src/crypto.js");
    const cur = await prisma.settings.upsert({ where: { id: "singleton" }, update: {}, create: { id: "singleton" } });
    saved = Object.fromEntries(FIELDS.map((k) => [k, (cur as Record<string, unknown>)[k]]));
    await prisma.settings.update({ where: { id: "singleton" }, data: { smsProvider: "payom", smsApiToken: encryptSecret("test-token-not-real"), smsSender: "RoyalHome" } });
  });
  afterAll(async () => {
    const { __setSmsTransportForTests, __setSmsReserveReaderForTests } = await import("../src/lib/sms/index.js");
    __setSmsTransportForTests(null);
    __setSmsReserveReaderForTests(null);
    await prisma.settings.update({ where: { id: "singleton" }, data: saved });
    await prisma.errorLog.deleteMany({ where: { message: { contains: "не влезает в одну часть" } } });
    await prisma.smsMessage.deleteMany({ where: { phone: "992900000099" } });
    await prisma.smsReserveRefusal.deleteMany({});
    process.env.CRM_PUBLIC_URL = prevCrm;
    if (prevCrm === undefined) delete process.env.CRM_PUBLIC_URL;
  });

  it("длинный текст уходит, а в журнале ошибок появляется предупреждение с ключом по назначению", async () => {
    const { sendSms, __setSmsTransportForTests } = await import("../src/lib/sms/index.js");
    const seen: string[] = [];
    __setSmsTransportForTests(async (_c, _p, text) => {
      seen.push(text);
      return { ok: true, messageId: "t1", parts: 2, deliveryStatus: null };
    });
    const text = "Это сообщение намного длиннее семидесяти знаков кириллицей, поэтому оно разобьётся на две части.";
    const r = await sendSms({ phone, text, purpose: "TEST" });
    expect(r.ok).toBe(true);
    expect(seen).toEqual([text]);
    const warn = await prisma.errorLog.findFirst({ where: { message: { contains: "«TEST» не влезает в одну часть" } } });
    expect(warn).not.toBeNull();
    __setSmsTransportForTests(null);
  });

  it("ниже 15 TJS клиентам не шлём, код входа и проверку — шлём; выше — шлём всем", async () => {
    const { sendSms, __setSmsTransportForTests, __setSmsReserveReaderForTests } = await import("../src/lib/sms/index.js");
    const { __resetSmsBalanceForTests } = await import("../src/lib/sms/balanceGuard.js");
    const sent: string[] = [];
    __setSmsTransportForTests(async (_c, _p, text) => {
      sent.push(text);
      return { ok: true, messageId: "t2", parts: 1, deliveryStatus: null };
    });
    __resetSmsBalanceForTests();
    __setSmsReserveReaderForTests(async () => ({ ok: true, balance: 6.62, currency: "TJS" }));
    const refused = await sendSms({ phone, text: "Привет", purpose: "MISSED_CALL_WA" });
    expect(refused.ok).toBe(false);
    // Сотруднику: без суммы и без «пополните» (это руководству, в тревоге о балансе), с путём в WhatsApp.
    if (!refused.ok) {
      expect(refused.reserveLow).toBe(true);
      expect(refused.error).toContain("WhatsApp");
      expect(refused.error).not.toMatch(/пополн|TJS|\d/u);
    }
    // Строки FAILED нет (она закрыла бы номер на 30 дней), а счётчик по видам растёт.
    expect(await prisma.smsMessage.count({ where: { phone: "992900000099", status: "FAILED" } })).toBe(0);
    const { smsReserveRefusals } = await import("../src/lib/sms/balanceGuard.js");
    await new Promise((r) => setTimeout(r, 300));
    const counted = await smsReserveRefusals(1);
    expect(counted.find((c) => c.purpose === "MISSED_CALL_WA")?.count).toBeGreaterThanOrEqual(1);
    expect((await sendSms({ phone, text: "Привет", purpose: "PROPERTY_SHARE" })).ok).toBe(false);
    expect(sent).toEqual([]);
    expect((await sendSms({ phone, text: "Код 123456", purpose: "LOGIN_CODE", journalText: "код ••••••" })).ok).toBe(true);
    expect((await sendSms({ phone, text: "Проверка", purpose: "TEST" })).ok).toBe(true);
    expect(sent).toHaveLength(2);
    __resetSmsBalanceForTests();
    __setSmsReserveReaderForTests(async () => ({ ok: true, balance: 120, currency: "TJS" }));
    expect((await sendSms({ phone, text: "Привет", purpose: "MISSED_CALL_WA" })).ok).toBe(true);
    // Не смогли узнать остаток — не блокируем.
    __resetSmsBalanceForTests();
    __setSmsReserveReaderForTests(async () => ({ ok: false, error: "сеть" }));
    expect((await sendSms({ phone, text: "Привет", purpose: "MISSED_CALL_WA" })).ok).toBe(true);
    __setSmsReserveReaderForTests(null);
    __setSmsTransportForTests(null);
  });

  it("ссылки на саму CRM укорачиваются и при выключенном рубильнике сайта, чужие остаются", async () => {
    process.env.CRM_PUBLIC_URL = "https://crm.royalhome.tj";
    const { shortenLinksInSmsText } = await import("../src/lib/shortLinks.js");
    const long = `https://crm.royalhome.tj/api/v1/l/${"x".repeat(32)}/go`;
    const out = await shortenLinksInSmsText(`Объект: ${long}`);
    const m = /https:\/\/crm\.royalhome\.tj\/s\/([A-Za-z0-9]{7})/.exec(out);
    expect(m).not.toBeNull();
    expect(out).not.toContain("/api/v1/l/");
    expect(smsFitsOnePart(`№1234 450 000 с.: ${m![0]}`)).toBe(true);
    const row = await prisma.shortLink.findUnique({ where: { code: m![1]! } });
    expect(row?.target).toBe(long);
    await prisma.shortLink.deleteMany({ where: { code: m![1]! } });
    // Чужое и секретное — как были.
    const foreign = "https://example.org/abc/def";
    expect(await shortenLinksInSmsText(foreign)).toBe(foreign);
    const secret = `https://crm.royalhome.tj/o/${"A".repeat(43)}`;
    expect(await shortenLinksInSmsText(secret)).toBe(secret);
    void vi;
  });
});
