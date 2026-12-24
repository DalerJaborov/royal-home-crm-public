import { afterAll, describe, expect, it } from "vitest";

/**
 * Дверь отметки «не пишите мне» / «не звонить» на настоящей базе (ревью 24.12.2026, четвёртый проход):
 *  - пачка — только буфер склейки или ещё не прошедший ход ядра; деловое сообщение без ответа три минуты назад — не пачка;
 *  - жалоба «не звоните» и «нет номера» — не отметка «не звонить».
 */
const { prisma } = await import("../src/db.js");
const { recordCustomerOptOut } = await import("../src/lib/customerOptOut.js");

const runId = Date.now();
const ids: string[] = [];
async function chat(data: Record<string, unknown> = {}) {
  const row = await prisma.botConversation.create({ data: { channel: "WHATSAPP", subscriberId: `opt-out-door-${runId}-${ids.length}`, messages: [], ...data } });
  ids.push(row.id);
  return row.id;
}
const marks = (id: string) => prisma.botConversation.findUniqueOrThrow({ where: { id }, select: { optedOutAt: true, noCallAt: true } });

afterAll(async () => {
  await prisma.botConversation.deleteMany({ where: { id: { in: ids } } });
  await prisma.$disconnect();
});

describe("пачка и окно", () => {
  it("деловое сообщение без ответа (бот выключен) и через три минуты «Удалите меня» — отметка стоит", async () => {
    const at = new Date();
    const id = await chat({ messages: [
      { role: "user", content: "Хочу продать квартиру, 2 комнаты", at: new Date(at.getTime() - 3 * 60_000).toISOString() },
      { role: "user", content: "Удалите меня", at: at.toISOString() },
    ] });
    expect(await recordCustomerOptOut({ conversationId: id, text: "Удалите меня", at })).toBe("marked");
    expect((await marks(id)).optedOutAt).not.toBeNull();
  });
  it("деловое сообщение ещё в буфере склейки старого пути — пачка: отметки нет", async () => {
    const id = await chat({ pendingMessages: ["Хочу продать квартиру, 2 комнаты"] });
    expect(await recordCustomerOptOut({ conversationId: id, text: "Не пишите мне", at: new Date() })).toBe("none");
    expect((await marks(id)).optedOutAt).toBeNull();
  });
});

describe("«не звонить» — только отказ от звонка", () => {
  it.each(["Вы обещали и не звоните", "Почему не звоните?", "ҳоло занг назанед, баъд занг занед", "Рахмат не раками иловагй надорам",
    "Сейчас у меня нет телефона и только вайфай"])("отметки нет: %s", async (text) => {
    const id = await chat();
    await recordCustomerOptOut({ conversationId: id, text, at: new Date() });
    expect(await marks(id)).toEqual({ optedOutAt: null, noCallAt: null });
  });
  it.each(["Не надо звонить просто отправьте информацию", "Рахмат занг назанан мада"])("отметка «не звонить»: %s", async (text) => {
    const id = await chat();
    await recordCustomerOptOut({ conversationId: id, text, at: new Date() });
    const row = await marks(id);
    expect(row.optedOutAt).toBeNull();
    expect(row.noCallAt).not.toBeNull();
  });
});
