import { beforeEach, describe, expect, it, vi } from "vitest";

/**
 * ВТОРАЯ КНОПКА НА НЕОБРАТИМОЕ (director-control, этап 3, 29.11.2026, telegram/assistantSecondConfirm.ts):
 * первое «Подтвердить» только меняет кнопки, исполняет лишь «Да, выполнить» в течение двух минут; обратимое — с первого.
 */

const calls: { method: string; body: Record<string, unknown> }[] = [];
vi.mock("../src/telegram/api.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../src/telegram/api.js")>()),
  telegramCall: vi.fn(async (method: string, body: Record<string, unknown>) => {
    calls.push({ method, body });
    return true;
  }),
}));

const gate = await import("../src/telegram/assistantSecondConfirm.js");

const BUNDLE = "11111111-1111-4111-8111-111111111111";
const irreversible = [{ status: "PENDING", preview: { title: "Уволить", irreversible: true } }];
const reversible = [{ status: "PENDING", preview: { title: "Цена" } }];

beforeEach(() => {
  calls.length = 0;
  gate.__resetSecondConfirm();
});

describe("вторая кнопка", () => {
  it("обратимое — исполняется с первого нажатия, кнопки не трогаем", async () => {
    expect(await gate.secondConfirmGate({ verb: "ok", bundleId: BUNDLE, actions: reversible, chatId: "1", messageId: 5 })).toBe("pass");
    expect(calls).toHaveLength(0);
  });

  it("необратимое: первое нажатие меняет кнопки, второе («ok2») пропускает", async () => {
    const t = 1_000_000;
    expect(await gate.secondConfirmGate({ verb: "ok", bundleId: BUNDLE, actions: irreversible, chatId: "1", messageId: 5, now: t })).toBe("armed");
    const edit = calls.find((c) => c.method === "editMessageReplyMarkup")!;
    expect(JSON.stringify(edit.body.reply_markup)).toContain(`as:ok2:${BUNDLE}`);
    expect(await gate.secondConfirmGate({ verb: "ok2", bundleId: BUNDLE, actions: irreversible, chatId: "1", messageId: 5, now: t + 30_000 })).toBe("pass");
  });

  it("«ok» дважды подряд не исполняет: нужен именно «Да, выполнить»", async () => {
    await gate.secondConfirmGate({ verb: "ok", bundleId: BUNDLE, actions: irreversible, chatId: "1", messageId: 5, now: 1 });
    expect(await gate.secondConfirmGate({ verb: "ok", bundleId: BUNDLE, actions: irreversible, chatId: "1", messageId: 5, now: 2 })).toBe("armed");
  });

  it("«ok2» без первого нажатия или позже двух минут — снова первое нажатие", async () => {
    expect(await gate.secondConfirmGate({ verb: "ok2", bundleId: BUNDLE, actions: irreversible, chatId: "1", messageId: 5, now: 10 })).toBe("armed");
    expect(await gate.secondConfirmGate({ verb: "ok2", bundleId: BUNDLE, actions: irreversible, chatId: "1", messageId: 5, now: 10 + gate.SECOND_CONFIRM_TTL_MS + 1 })).toBe("armed");
  });

  it("отметка одноразовая: после исполнения повтор «ok2» снова требует первого нажатия", async () => {
    await gate.secondConfirmGate({ verb: "ok", bundleId: BUNDLE, actions: irreversible, chatId: "1", messageId: 5, now: 100 });
    expect(await gate.secondConfirmGate({ verb: "ok2", bundleId: BUNDLE, actions: irreversible, chatId: "1", messageId: 5, now: 200 })).toBe("pass");
    expect(await gate.secondConfirmGate({ verb: "ok2", bundleId: BUNDLE, actions: irreversible, chatId: "1", messageId: 5, now: 300 })).toBe("armed");
  });
});
