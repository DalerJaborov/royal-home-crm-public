import { describe, expect, it } from "vitest";
import { smsPartsEstimate } from "./MissedCallSetting";

describe("число частей СМС (кириллица: 70 знаков, в склейке по 67)", () => {
  it("считает по знакам, а не по байтам", () => {
    expect(smsPartsEstimate("")).toBe(0);
    expect(smsPartsEstimate("а".repeat(70))).toBe(1);
    expect(smsPartsEstimate("а".repeat(71))).toBe(2);
    expect(smsPartsEstimate("а".repeat(134))).toBe(2);
    expect(smsPartsEstimate("а".repeat(135))).toBe(3);
  });

  it("утверждённый текст 24.12: 66 знаков, одна часть; прежний 159 знаков — три", () => {
    const text = "Салом! Занги шуморо нагирифтем. Нависед/Пишите: wa.me/992777776001";
    expect(Array.from(text).length).toBe(66);
    expect(smsPartsEstimate(text)).toBe(1);
    const old = "Салом. Шумо занг задед, мо ҷавоб дода натавонистем. Ба WhatsApp нависед: https://wa.me/992777776001 Вы звонили, мы не успели ответить. Напишите нам в WhatsApp.";
    expect(Array.from(old).length).toBe(159);
    expect(smsPartsEstimate(old)).toBe(3);
  });

  it("латиница считается по 160, одна кириллическая буква переводит всё сообщение на 70", () => {
    expect(smsPartsEstimate("a".repeat(160))).toBe(1);
    expect(smsPartsEstimate("a".repeat(161))).toBe(2);
    expect(smsPartsEstimate("a".repeat(100) + "ҷ")).toBe(2);
  });
});

describe("часы СМС «вы звонили» на экране (24.12.2026)", () => {
  it("показываем часы приёма входящих; выключены — рабочие часы; одинаковые — круглосуточно", async () => {
    const { missedCallSmsHoursText } = await import("./MissedCallSetting");
    expect(missedCallSmsHoursText({ incomingHoursEnabled: true, incomingHoursStart: "10:00", incomingHoursEnd: "21:30", workHoursStart: "09:30", workHoursEnd: "18:00" })).toBe("с 10:00 до 21:30");
    expect(missedCallSmsHoursText({ incomingHoursEnabled: false, workHoursStart: "09:30", workHoursEnd: "18:00" })).toBe("с 09:30 до 18:00");
    expect(missedCallSmsHoursText({ incomingHoursEnabled: true, incomingHoursStart: "00:00", incomingHoursEnd: "00:00" })).toBe("круглосуточно");
    expect(missedCallSmsHoursText(undefined)).toBe("в рабочие часы");
  });
});
