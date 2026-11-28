import { afterAll, afterEach, beforeAll, expect, it, vi } from "vitest";
import { prisma } from "../src/db.js";
import * as held from "../src/lib/customerHeldMessage.js";
import { createCustomerCoreGoldenFixture, reply } from "./helpers/customerCoreGoldenFixture.js";
import { consumeCustomerInboxTicket } from "../src/lib/customerIngressProducer.js";
import { PAUSED_NO_REPLY_WHY } from "../src/lib/customerTurnSilence.js";
import { CATCH_UP_REPORTED_MARK, PAUSE_ENDED_UNANSWERED_WHY, runCustomerTurnCatchUpTick } from "../src/lib/customerTurnCatchUp.js";

// РАЗБОР 70 ПЕРЕПИСОК БЕЗ ОТВЕТА (28.11.2026, Б1 и Б4) — на НАСТОЯЩЕМ ядре: подписанный вход, FINAL, принципал, пауза.
// Живой класс К4 (25 из 70): сотрудник взял переписку (бот на паузе), клиент прислал номер или вопрос, ход удержан
// `original_context_changed`, и дальше никто не ответил и никого не позвали: дверь «бот не ответил» считала любую паузу
// ответом, а после паузы сторож «клиент ждёт» уже сказал «сигналили» и молчал. Б4: восемь проверок давали один код,
// пауза и смена версии бота не различались.
let f: Awaited<ReturnType<typeof createCustomerCoreGoldenFixture>>;
const reportedKeys: string[] = [];
beforeAll(async () => { f = await createCustomerCoreGoldenFixture(); });
afterEach(() => { vi.restoreAllMocks(); f?.assertIoClean(); });
afterAll(async () => {
  await prisma.processedMessage.deleteMany({ where: { channel: CATCH_UP_REPORTED_MARK, messageId: { in: reportedKeys } } });
  await f?.cleanup();
}, 90_000);

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const ticket = (eventKey: string) => prisma.customerPropertyIngressTicket.findUniqueOrThrow({ where: { eventKey },
  select: { conversationId: true, processingState: true, errorCode: true, heldDetail: true } });

/** Сотрудник ответил руками `hoursAgo` часов назад, и бот стоит на паузе ещё `pauseMs` (как conversationDelivery.ts). */
async function staffTookChat(conversationId: string, hoursAgo: number, pauseMs: number): Promise<Date> {
  const until = new Date(Date.now() + pauseMs), at = new Date(Date.now() - hoursAgo * 3_600_000).toISOString();
  await prisma.$executeRaw`UPDATE "BotConversation" SET "messages" = "messages" || jsonb_build_array(jsonb_build_object(
      'role','assistant','content','Номератонро нависед, занг мезанам.','by',jsonb_build_object('kind','manual'),'at',${at}::text)),
    "pausedUntil" = ${until}, "botPausedAt" = ${new Date()} WHERE "id" = ${conversationId}`;
  return until;
}
/** Вся прежняя переписка (ответ бота на первое сообщение тоже) — `hours` часов назад: живой случай «давно никто не писал». */
async function ageChat(conversationId: string, hours: number): Promise<void> {
  const at = new Date(Date.now() - hours * 3_600_000).toISOString();
  await prisma.$executeRaw`UPDATE "BotConversation" SET "messages" = (SELECT jsonb_agg(CASE WHEN e ? 'at' THEN jsonb_set(e, '{at}', to_jsonb(${at}::text)) ELSE e END ORDER BY o)
    FROM jsonb_array_elements("messages") WITH ORDINALITY AS m(e, o)) WHERE "id" = ${conversationId}`;
}
async function openedChat(): Promise<{ owner: Awaited<ReturnType<typeof f.owner>>; conversationId: string }> {
  const owner = await f.owner();
  const opener = await f.capture(owner, "Мехоҳам хонаамро фурӯшам");
  f.script([[reply([], "property")]]);
  await f.deliver(opener);
  return { owner, conversationId: (await ticket(opener)).conversationId! };
}

it("К4 (7c89cc3c, 82e86a7e): пауза, а сотрудник не писал клиенту 8 часов — сообщение клиента доходит до человека сразу, с правдой о паузе; у билета виден код «пауза»", async () => {
  const { owner, conversationId } = await openedChat();
  await ageChat(conversationId, 9);
  await staffTookChat(conversationId, 8, 60 * 60_000);
  const notify = vi.spyOn(held, "notifyUnansweredCustomerTurn").mockResolvedValue();
  const asked = await f.capture(owner, "Бале дидам киматар, боз чӣ вариант ҳаст?");
  expect(await consumeCustomerInboxTicket(asked)).toEqual({ status: "held", reason: "original_context_changed" });
  // Б4: прежний код для всех потребителей, а рядом — что именно не прошло.
  const row = await ticket(asked);
  expect(row).toMatchObject({ processingState: "HELD", errorCode: "original_context_changed" });
  expect(row.heldDetail).toMatch(/(?:^|\.)paused$/u);
  await vi.waitFor(() => expect(notify).toHaveBeenCalledTimes(1));
  expect(notify.mock.calls[0]![0]).toMatchObject({ conversationId, reason: "original_context_changed", why: PAUSED_NO_REPLY_WHY });
}, 90_000);

it("пауза, а сотрудник писал клиенту час назад — переписку ведёт человек, мгновенного сигнала нет (как раньше)", async () => {
  const { owner, conversationId } = await openedChat();
  await staffTookChat(conversationId, 1, 60 * 60_000);
  const notify = vi.spyOn(held, "notifyUnansweredCustomerTurn").mockResolvedValue();
  const asked = await f.capture(owner, "Хоб, интизорам");
  expect(await consumeCustomerInboxTicket(asked)).toEqual({ status: "held", reason: "original_context_changed" });
  await sleep(400);
  expect(notify).not.toHaveBeenCalled();
}, 90_000);

it("пауза кончилась, сообщение старше окна догоняния — человек узнаёт со своими словами и своим ключом (конец паузы), даже если во время паузы сигнал уже был", async () => {
  const { owner, conversationId } = await openedChat();
  const until = await staffTookChat(conversationId, 1, 3_000);
  const asked = await f.capture(owner, "Территория профсоюз желательно");
  reportedKeys.push(asked);
  expect(await consumeCustomerInboxTicket(asked)).toEqual({ status: "held", reason: "original_context_changed" });
  // Во время паузы сторож «клиент ждёт» уже сказал об этом ожидании (отметка эпизода стоит) — прежде дверь отвечала «уже».
  const received = (await prisma.customerPropertyIngressTicket.findUniqueOrThrow({ where: { eventKey: asked }, select: { receivedAt: true } })).receivedAt;
  await prisma.botConversation.update({ where: { id: conversationId }, data: { silenceAlertFor: received } });
  await sleep(Math.max(0, until.getTime() - Date.now()) + 700);
  const notify = vi.spyOn(held, "notifyUnansweredCustomerTurn").mockResolvedValue();
  // maxAge «0 seconds»: бот это сообщение уже не догоняет (как старше трёх часов на проде) — только человек.
  const tick = await runCustomerTurnCatchUpTick({ minAge: "0 seconds", maxAge: "0 seconds" });
  expect(tick.reported).toBeGreaterThanOrEqual(1);
  const mine = notify.mock.calls.find(([hold]) => hold.conversationId === conversationId);
  expect(mine?.[0]).toMatchObject({ why: PAUSE_ENDED_UNANSWERED_WHY });
  // Ключ эпизода — конец паузы (позже сообщения), поэтому одна дверь не ответит «уже сказали».
  expect(mine?.[0].since?.getTime()).toBe(until.getTime());
  expect(mine?.[0].since!.getTime()).toBeGreaterThan(received.getTime());
}, 90_000);
