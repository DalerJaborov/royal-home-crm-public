import { afterAll, afterEach, beforeAll, expect, it, vi } from "vitest";
import { prisma } from "../src/db.js";
import { createCustomerCoreGoldenFixture, reply } from "./helpers/customerCoreGoldenFixture.js";
import { consumeCustomerInboxTicket } from "../src/lib/customerIngressProducer.js";
import { runCustomerTurnCatchUpTick, runCustomerCatchUpTurn, CATCH_UP_REPORTED_MARK, CATCH_UP_FINAL_STALE_MAX_AGE_HOURS } from "../src/lib/customerTurnCatchUp.js";
import { dispatchCustomerOutboxPart } from "../src/lib/customerDeliveryDispatcher.js";
import * as recovery from "../src/lib/customerIngressRecovery.js";

// ТЕХНИЧЕСКИЙ СБОЙ ХОДА БЕЗ ПОВТОРА (перенос #541, 6.12.2026) — на НАСТОЯЩЕМ ядре: подписанный вход,
// FINAL, принципал, пин, очередь отправки. Синтетические только ответ модели, отправка в Meta и один сбой чтения входа.
//
// Последнее сообщение клиента закончилось `original_final_stale` (принятый вход не
// прочитался), пина нет, ответа нет — и сторож «бот догоняет» его не брал: причины не было в списке возобновляемых.
// Главное требование: повтор НИКОГДА не даёт клиенту второго ответа.
let f: Awaited<ReturnType<typeof createCustomerCoreGoldenFixture>>;
const keys: string[] = [];
beforeAll(async () => { f = await createCustomerCoreGoldenFixture(); });
afterEach(() => { vi.useRealTimers(); vi.restoreAllMocks(); f?.assertIoClean(); });
afterAll(async () => {
  await prisma.backgroundJob.deleteMany({ where: { dedupeKey: { in: keys.map((key) => `customer-inbox-catch-up:${key}`) } } });
  await prisma.processedMessage.deleteMany({ where: { channel: CATCH_UP_REPORTED_MARK, messageId: { in: keys } } });
  await f?.cleanup();
}, 90_000);

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const job = (eventKey: string) => prisma.backgroundJob.findUnique({ where: { dedupeKey: `customer-inbox-catch-up:${eventKey}` } });
const ticket = (eventKey: string) => prisma.customerPropertyIngressTicket.findUniqueOrThrow({ where: { eventKey },
  select: { conversationId: true, processingState: true, errorCode: true, resumedAt: true, agentRevisionId: true, inputRecordedAt: true } });
/** Принятый вход этого хода не прочитался — ровно то, что вернула настоящая дверь восстановления на проде. */
const finalStaleOnce = () => vi.spyOn(recovery, "recoverAndFinalizeCustomerInboxInput")
  .mockResolvedValueOnce({ status: "held", reason: "original_final_stale" });

/** Переписка ядра, где последнее сообщение клиента записано в CRM, без пина, и закончилось `original_final_stale`.
 *  Запись входа без пина даёт короткая пауза сотрудника (первый проход — original_context_changed), второй проход после
 *  паузы падает на чтении входа — так и было на проде: вход записан, модель не закреплялась. */
async function technicallyHeld(text: string) {
  const owner = await f.owner();
  const opener = await f.capture(owner, "Салом, хона мефурӯшед?");
  f.script([[reply([], "property")]]);
  await f.deliver(opener);
  const conversationId = (await ticket(opener)).conversationId!;
  const until = new Date(Date.now() + 2_000);
  await prisma.botConversation.update({ where: { id: conversationId }, data: { pausedUntil: until, botPausedAt: new Date() } });
  const asked = await f.capture(owner, text);
  keys.push(asked);
  expect(await consumeCustomerInboxTicket(asked)).toEqual({ status: "held", reason: "original_context_changed" });
  await sleep(Math.max(0, until.getTime() - Date.now()) + 700);
  finalStaleOnce();
  expect(await consumeCustomerInboxTicket(asked)).toEqual({ status: "held", reason: "original_final_stale" });
  const held = await ticket(asked);
  expect(held).toMatchObject({ processingState: "HELD", errorCode: "original_final_stale", agentRevisionId: null, resumedAt: null });
  expect(held.inputRecordedAt).not.toBeNull();
  return { owner, conversationId, asked };
}

it("сбой чтения входа: сторож возобновляет ход ОДИН раз, клиент получает ровно один ответ, повторы ничего не шлют", async () => {
  const { asked } = await technicallyHeld("Хонаи дуҳуҷрагӣ дар Сино ҳаст?");
  const before = f.physical.length;
  for (let i = 0; i < 10 && !(await job(asked)); i++) await runCustomerTurnCatchUpTick({ minAge: "0 seconds" });
  expect(await job(asked)).toMatchObject({ type: "customer-inbox-consume", status: "PENDING", payload: { version: 1, eventKey: asked, resume: true } });

  f.script([[reply([], "property")]]);
  const planned = await runCustomerCatchUpTurn(asked);
  if (!planned || planned.status !== "planned") throw new Error(`catch-up did not plan: ${JSON.stringify(planned)}`);
  expect(planned.partIds).toHaveLength(1);
  expect(await dispatchCustomerOutboxPart(planned.partIds[0])).toEqual({ status: "accepted" });
  expect(f.physical.length).toBe(before + 1);

  // Всё, что может случиться потом: второй тик сторожа, повтор задания очереди, живой повтор хода, повторная отправка.
  expect((await runCustomerTurnCatchUpTick({ minAge: "0 seconds" })).queued).toBe(0);
  expect(await runCustomerCatchUpTurn(asked)).toBeNull();
  expect(await consumeCustomerInboxTicket(asked)).toEqual({ status: "unchanged", reason: "already_planned" });
  expect(await dispatchCustomerOutboxPart(planned.partIds[0])).toEqual({ status: "accepted" });
  expect(f.physical.length).toBe(before + 1);
  // Второй раз часы хода база не даст (триггер customer_ticket_resume_once).
  await expect(prisma.$executeRaw`UPDATE "CustomerPropertyIngressTicket" SET "resumedAt" = now() WHERE "eventKey" = ${asked}`).rejects.toThrow();
}, 120_000);

it("сотрудник уже ответил клиенту после сбоя — бот не повторяет (иначе клиент получил бы два ответа)", async () => {
  const { conversationId, asked } = await technicallyHeld("Нархаш чанд?");
  const before = f.physical.length;
  await prisma.$executeRaw`UPDATE "BotConversation" SET "messages" = "messages" || jsonb_build_array(jsonb_build_object(
      'role','assistant','content','Нарх 450 000 сомонӣ.','by',jsonb_build_object('kind','manual'))) WHERE "id" = ${conversationId}`;
  for (let i = 0; i < 5; i++) await runCustomerTurnCatchUpTick({ minAge: "0 seconds" });
  expect(await job(asked)).toBeNull();
  // Модель не зовётся вовсе: сценария нет, и любой её вызов фикстура засчитала бы нарушением.
  expect(await runCustomerCatchUpTurn(asked)).toBeNull();
  expect((await ticket(asked)).resumedAt).toBeNull();
  expect(f.physical.length).toBe(before);
}, 120_000);

it("клиент написал снова и получил ответ — старое сообщение со сбоем не повторяется", async () => {
  const { owner, asked } = await technicallyHeld("Хона дар Шоҳмансур ҳаст?");
  const newer = await f.capture(owner, "Се ҳуҷрагӣ лозим");
  keys.push(newer);
  f.script([[reply([], "property")]]);
  await f.deliver(newer);
  const before = f.physical.length;
  for (let i = 0; i < 5; i++) await runCustomerTurnCatchUpTick({ minAge: "0 seconds" });
  expect(await job(asked)).toBeNull();
  expect(await runCustomerCatchUpTurn(asked)).toBeNull();
  expect(f.physical.length).toBe(before);
}, 120_000);

/** receivedAt неизменяем по триггеру базы; в тесте отключаем пользовательские триггеры только на одну транзакцию; время наблюдения отправителя сдвигаем вместе (check-ограничение). */
const backdate = (eventKey: string, hours: number) => prisma.$transaction(async (tx) => {
  await tx.$executeRaw`SET LOCAL session_replication_role = replica`;
  await tx.$executeRaw`UPDATE "CustomerPropertyIngressTicket" SET "receivedAt" = now() - make_interval(hours => ${hours}::int),
      "senderObservedAt" = "senderObservedAt" - "receivedAt" + now() - make_interval(hours => ${hours}::int) WHERE "eventKey" = ${eventKey}`;
});

it("сбой чтения входа старше двух часов — бот не догоняет (после выката не уходит пачка старых ответов)", async () => {
  const { asked } = await technicallyHeld("Хона дар Рӯдакӣ ҳаст?");
  const before = f.physical.length;
  await backdate(asked, 3);
  for (let i = 0; i < 5; i++) await runCustomerTurnCatchUpTick({ minAge: "0 seconds" });
  expect(await job(asked)).toBeNull();
  expect(f.physical.length).toBe(before);
  // Моложе двух часов — догоняется.
  await backdate(asked, CATCH_UP_FINAL_STALE_MAX_AGE_HOURS - 1);
  for (let i = 0; i < 10 && !(await job(asked)); i++) await runCustomerTurnCatchUpTick({ minAge: "0 seconds" });
  expect(await job(asked)).not.toBeNull();
}, 120_000);
