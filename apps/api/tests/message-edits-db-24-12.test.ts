import { afterAll, beforeAll, describe, expect, it } from "vitest";
import bcrypt from "bcrypt";
import { prisma } from "../src/db.js";
import { handleTelegramUpdate } from "../src/telegram/bot.js";
import { applyClientMessageEdit, handleMessageEditWebhook, reconcileEditedTexts, sweepPendingMessageEdits } from "../src/lib/messageEdits.js";
import { findPhonesWithoutLead } from "../src/lib/phoneLeadWatchdog.js";

/**
 * КЛИЕНТ ИСПРАВИЛ СООБЩЕНИЕ (24.12.2026). Живой случай: в Instagram клиент написал «+992» и восемь цифр, карточка
 * завелась с этим номером; через минуту клиент исправил то же сообщение на верный номер — CRM правку не видела,
 * агенты 11 дней звонили в пустоту. Номера вымышленные (код «00»), mid и id — тестовые.
 */
const runId = Date.now();
const tail = String(runId).slice(-7);
const p9 = (n: number) => `+99200${String(Number(tail.slice(0, 5)) * 100 + n * 10 + 3).padStart(7, "0").slice(-7)}`; // +992 и 9 цифр, у каждого n свои первые восемь
const short = (n: number) => p9(n).slice(0, -1); // без одной цифры
const spaced = (phone: string) => phone.replace(/^\+992(\d{2})(\d{3})(\d+)$/, "+992 $1 $2 $3");

let agentId = "";
const clientIds: string[] = [];
const conversationIds: string[] = [];
const telegramIds: string[] = [];
const accountIds: string[] = [];
let switchBefore: { clientMessageEditsEnabled: boolean } | null = null;
const editsSwitch = (on: boolean) => prisma.settings.update({ where: { id: "singleton" }, data: { clientMessageEditsEnabled: on } });

async function card(phone: string, extra: Partial<{ extraPhones: string[] }> = {}) {
  const c = await prisma.client.create({ data: { fullName: `Клиент правки ${runId}-${clientIds.length}`, phone, source: "INSTAGRAM",
    assignedAgentId: agentId, acceptedAt: new Date(), ...extra } });
  clientIds.push(c.id);
  return c.id;
}
async function chat(clientId: string | null, subscriberId: string, messages: unknown[], channel = "INSTAGRAM") {
  const c = await prisma.botConversation.create({ data: { channel, subscriberId, clientId, messages: messages as never, lastMessageAt: new Date() } });
  conversationIds.push(c.id);
  return c.id;
}
async function messageOf(conversationId: string, mid: string) {
  const row = await prisma.botConversation.findUnique({ where: { id: conversationId }, select: { messages: true } });
  return (row!.messages as Array<Record<string, unknown>>).find((m) => m.mid === mid)!;
}
const notes = (clientId: string) => prisma.notification.count({ where: { agentId, kind: "client_phone_corrected", url: `/clients/${clientId}` } });
const ago = (min: number) => new Date(Date.now() - min * 60_000);

beforeAll(async () => {
  await prisma.settings.upsert({ where: { id: "singleton" }, create: { id: "singleton" }, update: {} });
  switchBefore = await prisma.settings.findUnique({ where: { id: "singleton" }, select: { clientMessageEditsEnabled: true } });
  await editsSwitch(true);
  agentId = (await prisma.agent.create({ data: { fullName: "Агент правок", phone: `+99291${tail}`, role: "AGENT",
    passwordHash: await bcrypt.hash("testpass123", 4) } })).id;
});

afterAll(async () => {
  await prisma.messageEditEvent.deleteMany({ where: { senderId: { startsWith: `edit-${runId}` } } });
  await prisma.botConversation.deleteMany({ where: { id: { in: conversationIds } } });
  await prisma.telegramConversation.deleteMany({ where: { id: { in: telegramIds } } });
  await prisma.notification.deleteMany({ where: { agentId } });
  await prisma.interaction.deleteMany({ where: { clientId: { in: clientIds } } });
  await prisma.client.deleteMany({ where: { id: { in: clientIds } } });
  await prisma.agent.deleteMany({ where: { id: agentId } });
  await prisma.messengerAccount.deleteMany({ where: { id: { in: accountIds } } });
  if (switchBefore) await editsSwitch(switchBefore.clientMessageEditsEnabled);
});

describe("выключатель «Клиент исправил сообщение» (по умолчанию ВЫКЛ)", () => {
  it("выключен — вебхук и Telegram ничего не пишут: ни события, ни правки, ни номера", async () => {
    await editsSwitch(false);
    try {
      const clientId = await card(short(30));
      const sender = `edit-${runId}-off`;
      const conversationId = await chat(clientId, sender, [{ role: "user", content: spaced(short(30)), at: ago(20).toISOString(), mid: "mid-off" }]);
      await handleMessageEditWebhook({ object: "instagram", entry: [{ id: "ig-acc", messaging: [{ sender: { id: sender }, recipient: { id: "ig-acc" },
        timestamp: ago(19).getTime(), message_edit: { mid: "mid-off", text: spaced(p9(30)), num_edit: 1 } }] }] });
      const chatId = String(9_100_000_000 + Number(tail));
      const tg = await prisma.telegramConversation.create({ data: { chatId, clientId, messages: [
        { role: "user", content: spaced(short(30)), at: ago(20).toISOString(), mid: "78" }] as never } });
      telegramIds.push(tg.id);
      await handleTelegramUpdate({ update_id: 2, edited_message: { message_id: 78, date: Math.floor(ago(20).getTime() / 1000),
        edit_date: Math.floor(ago(19).getTime() / 1000), chat: { id: Number(chatId), type: "private" }, from: { id: Number(chatId), is_bot: false, first_name: "Тест" },
        text: spaced(p9(30)) } } as never);
      expect(await prisma.messageEditEvent.count({ where: { senderId: { in: [sender, chatId] } } })).toBe(0);
      expect((await messageOf(conversationId, "mid-off")).content).toBe(spaced(short(30)));
      expect((await prisma.client.findUniqueOrThrow({ where: { id: clientId } })).phone).toBe(short(30));
    } finally {
      await editsSwitch(true);
    }
  });
});

describe("правка сообщения клиентом", () => {
  it("живой случай: номер без цифры исправлен в том же сообщении — карточка с верным номером, старый текст в истории, агенту сказано", async () => {
    const clientId = await card(short(1));
    const sender = `edit-${runId}-live`;
    const conversationId = await chat(clientId, sender, [
      { role: "assistant", content: "Оставьте, пожалуйста, номер телефона", at: ago(30).toISOString() },
      { role: "user", content: `мой номер ${spaced(short(1))}`, at: ago(29).toISOString(), mid: "mid-live-1" },
      { role: "assistant", content: "Спасибо, агент свяжется с вами", at: ago(29).toISOString() },
    ]);
    const body = { object: "instagram", entry: [{ id: "ig-acc", messaging: [{ sender: { id: sender }, recipient: { id: "ig-acc" },
      timestamp: ago(28).getTime(), message_edit: { mid: "mid-live-1", text: `мой номер ${spaced(p9(1))}`, num_edit: 1 } }] }] };
    await handleMessageEditWebhook(body);

    const client = await prisma.client.findUniqueOrThrow({ where: { id: clientId } });
    expect(client.phone).toBe(p9(1));
    expect(client.extraPhones).not.toContain(short(1)); // номер без цифры запасным не остаётся
    const m = await messageOf(conversationId, "mid-live-1");
    expect(m.content).toBe(`мой номер ${spaced(p9(1))}`);
    expect(m.editedAt).toBeTruthy();
    expect(m.editVersion).toBe(1);
    expect((m.edits as Array<{ content: string }>)[0]!.content).toBe(`мой номер ${spaced(short(1))}`);
    expect(await notes(clientId)).toBe(1);
    const timeline = await prisma.interaction.findFirst({ where: { clientId, notes: { contains: "Клиент исправил номер" } } });
    expect(timeline).toBeTruthy();

    // Meta доставила ту же правку ещё раз — ничего не повторяется.
    await handleMessageEditWebhook(body);
    expect(await notes(clientId)).toBe(1);
    expect(await prisma.messageEditEvent.count({ where: { senderId: sender } })).toBe(1);
  });

  it("правки пришли не по порядку — поздняя старая не перетирает новую", async () => {
    const clientId = await card(p9(2));
    const sender = `edit-${runId}-order`;
    const conversationId = await chat(clientId, sender, [{ role: "user", content: "буду в 5", at: ago(10).toISOString(), mid: "mid-order" }]);
    const base = { channel: "INSTAGRAM" as const, senderId: sender, mid: "mid-order", at: ago(5) };
    expect(await applyClientMessageEdit({ ...base, text: "буду в 7", version: 3 })).toBe("applied");
    expect(await applyClientMessageEdit({ ...base, text: "буду в 6", version: 2 })).toBe("stale");
    const m = await messageOf(conversationId, "mid-order");
    expect(m.content).toBe("буду в 7");
    expect(await notes(clientId)).toBe(0); // номера в правке нет — агента не дёргаем
  });

  it("номер в карточке человек уже поменял — новый номер ложится запасным, карточный не трогаем", async () => {
    const clientId = await card(p9(3)); // агент вписал другой номер
    const sender = `edit-${runId}-human`;
    await chat(clientId, sender, [{ role: "user", content: `мой номер ${spaced(short(4))}`, at: ago(20).toISOString(), mid: "mid-human" }]);
    await applyClientMessageEdit({ channel: "INSTAGRAM", senderId: sender, mid: "mid-human", text: `мой номер ${spaced(p9(4))}`, version: 1, at: ago(19) });
    const client = await prisma.client.findUniqueOrThrow({ where: { id: clientId } });
    expect(client.phone).toBe(p9(3));
    expect(client.extraPhones).toContain(p9(4));
    expect(await notes(clientId)).toBe(1);
  });

  it("по номеру уже поговорили — он рабочий: новый только запасным", async () => {
    const clientId = await card(p9(5));
    await prisma.interaction.create({ data: { clientId, agentId, type: "CALL", callAttempt: "TALKED", notes: "разговор" } });
    const sender = `edit-${runId}-talked`;
    await chat(clientId, sender, [{ role: "user", content: spaced(p9(5)), at: ago(20).toISOString(), mid: "mid-talked" }]);
    await applyClientMessageEdit({ channel: "INSTAGRAM", senderId: sender, mid: "mid-talked", text: spaced(p9(6)), version: 1, at: ago(19) });
    const client = await prisma.client.findUniqueOrThrow({ where: { id: clientId } });
    expect(client.phone).toBe(p9(5));
    expect(client.extraPhones).toContain(p9(6));
  });

  it("исправленный номер уже у другой карточки — ничего не пишем, агенту сказано проверить", async () => {
    await card(p9(7));
    const clientId = await card(short(8));
    const sender = `edit-${runId}-taken`;
    await chat(clientId, sender, [{ role: "user", content: spaced(short(8)), at: ago(20).toISOString(), mid: "mid-taken" }]);
    await applyClientMessageEdit({ channel: "INSTAGRAM", senderId: sender, mid: "mid-taken", text: spaced(p9(7)), version: 1, at: ago(19) });
    const client = await prisma.client.findUniqueOrThrow({ where: { id: clientId } });
    expect(client.phone).toBe(short(8));
    expect(client.extraPhones).not.toContain(p9(7));
    expect(await notes(clientId)).toBe(1);
  });

  it("правка раньше самого сообщения — ждёт и применяется проходом, когда сообщение легло", async () => {
    const clientId = await card(p9(9));
    const sender = `edit-${runId}-early`;
    const at = new Date();
    expect(await applyClientMessageEdit({ channel: "FACEBOOK", senderId: sender, mid: "mid-early", text: "исправлено", version: 1, at }, at)).toBe("pending");
    const conversationId = await chat(clientId, sender, [{ role: "user", content: "исправлна", at: at.toISOString(), mid: "mid-early" }], "FACEBOOK");
    await sweepPendingMessageEdits(new Date(at.getTime() + 3 * 60_000));
    expect((await messageOf(conversationId, "mid-early")).content).toBe("исправлено");
    const row = await prisma.messageEditEvent.findFirstOrThrow({ where: { senderId: sender } });
    expect(row.outcome).toBe("applied");
    expect(row.text).toBe(""); // текст клиента после применения не хранится
  });

  it("правка, которую сутки не удалось применить, закрывается «expired» и не держит очередь", async () => {
    const sender = `edit-${runId}-stale`;
    const at = new Date();
    await prisma.messageEditEvent.create({ data: { channel: "FACEBOOK", mid: "mid-stale", editKey: "1:stale", version: 1, senderId: sender,
      text: "старый текст клиента", editedAt: at, receivedAt: new Date(at.getTime() - 25 * 60 * 60_000) } });
    await sweepPendingMessageEdits(at);
    const row = await prisma.messageEditEvent.findFirstOrThrow({ where: { senderId: sender } });
    expect(row.outcome).toBe("expired");
    expect(row.appliedAt).not.toBeNull();
    expect(row.text).toBe("");
  });

  it("сообщение не нашлось (склеено под другим mid) — номер всё равно доходит до карточки запасным", async () => {
    const clientId = await card(p9(10));
    const sender = `edit-${runId}-merged`;
    await chat(clientId, sender, [{ role: "user", content: "привет\nномер ниже", at: ago(20).toISOString(), mid: "mid-last-of-batch" }]);
    const outcome = await applyClientMessageEdit({ channel: "INSTAGRAM", senderId: sender, mid: "mid-first-of-batch", text: spaced(p9(11)), version: 1, at: ago(15) });
    expect(outcome).toBe("phone_only");
    expect((await prisma.client.findUniqueOrThrow({ where: { id: clientId } })).extraPhones).toContain(p9(11));
  });

  it("Telegram: правка в личном чате — та же дверь по message_id (в Telegram, как у двери номера, только «мой номер …»)", async () => {
    const clientId = await card(short(12));
    const chatId = `edit-${runId}-tg`;
    const tg = await prisma.telegramConversation.create({ data: { chatId, clientId, messages: [
      { role: "user", content: `мой номер ${spaced(short(12))}`, at: ago(20).toISOString(), mid: "41" }] as never } });
    telegramIds.push(tg.id);
    expect(await applyClientMessageEdit({ channel: "TELEGRAM", senderId: chatId, mid: "41", text: `мой номер ${spaced(p9(12))}`, version: 1766563300, at: ago(19) })).toBe("applied");
    expect((await prisma.client.findUniqueOrThrow({ where: { id: clientId } })).phone).toBe(p9(12));
  });

  it("Telegram: edited_message из личного чата доходит до двери правок через обработчик апдейтов", async () => {
    const clientId = await card(short(16));
    const chatId = String(9_000_000_000 + Number(tail));
    const tg = await prisma.telegramConversation.create({ data: { chatId, clientId, messages: [
      { role: "user", content: `мой номер ${spaced(short(16))}`, at: ago(20).toISOString(), mid: "77" }] as never } });
    telegramIds.push(tg.id);
    await handleTelegramUpdate({ update_id: 1, edited_message: { message_id: 77, date: Math.floor(ago(20).getTime() / 1000),
      edit_date: Math.floor(ago(19).getTime() / 1000), chat: { id: Number(chatId), type: "private" }, from: { id: Number(chatId), is_bot: false, first_name: "Тест" },
      text: `мой номер ${spaced(p9(16))}` } } as never);
    expect((await prisma.client.findUniqueOrThrow({ where: { id: clientId } })).phone).toBe(p9(16));
    await prisma.messageEditEvent.deleteMany({ where: { senderId: chatId } });
  });

  it("клиент дописал номер жены, свой остался в тексте — номер третьего лица не пишем (то же правило, что у двери номера)", async () => {
    const clientId = await card(p9(17));
    const sender = `edit-${runId}-second`;
    await chat(clientId, sender, [{ role: "user", content: `мой ${spaced(p9(17))}`, at: ago(20).toISOString(), mid: "mid-second" }]);
    await applyClientMessageEdit({ channel: "INSTAGRAM", senderId: sender, mid: "mid-second", text: `мой ${spaced(p9(17))}, жены ${spaced(p9(18))}`, version: 1, at: ago(19) });
    const client = await prisma.client.findUniqueOrThrow({ where: { id: clientId } });
    expect(client.phone).toBe(p9(17));
    expect(client.extraPhones).not.toContain(p9(18));
    expect(await notes(clientId)).toBe(0);
  });

  it("ревью #651, п.3: номер убран из сообщения — карточный номер не меняется", async () => {
    const clientId = await card(short(31));
    const sender = `edit-${runId}-removed`;
    await chat(clientId, sender, [{ role: "user", content: `мой номер ${spaced(short(31))}`, at: ago(20).toISOString(), mid: "mid-removed" }]);
    expect(await applyClientMessageEdit({ channel: "INSTAGRAM", senderId: sender, mid: "mid-removed", text: "номер напишу позже", version: 1, at: ago(19) })).toBe("applied");
    const client = await prisma.client.findUniqueOrThrow({ where: { id: clientId } });
    expect(client.phone).toBe(short(31));
    expect(client.extraPhones).toEqual([]);
    expect(await notes(clientId)).toBe(0);
  });

  it("ревью #651, п.3: исправил на номер другого человека («номер мужа …») — карточку не трогаем", async () => {
    const clientId = await card(short(32));
    const sender = `edit-${runId}-third`;
    await chat(clientId, sender, [{ role: "user", content: spaced(short(32)), at: ago(20).toISOString(), mid: "mid-third" }]);
    await applyClientMessageEdit({ channel: "INSTAGRAM", senderId: sender, mid: "mid-third", text: `номер мужа ${spaced(p9(32))}`, version: 1, at: ago(19) });
    const client = await prisma.client.findUniqueOrThrow({ where: { id: clientId } });
    expect(client.phone).toBe(short(32));
    expect(client.extraPhones).not.toContain(p9(32));
  });

  it("ревью #651, п.4: сообщение не нашлось — номер идёт в переписку ТОГО аккаунта компании, куда пришла правка", async () => {
    // Один человек пишет двум нашим номерам WhatsApp — две переписки; у Instagram/Messenger переписка с человеком одна.
    const mine = await prisma.messengerAccount.create({ data: { channel: "WHATSAPP", externalId: `wa-mine-${runId}`, title: "Наш A", token: "x" } });
    const other = await prisma.messengerAccount.create({ data: { channel: "WHATSAPP", externalId: `wa-other-${runId}`, title: "Наш B", token: "x" } });
    accountIds.push(mine.id, other.id);
    const mineCard = await card(p9(33));
    const otherCard = await card(p9(34));
    const sender = `edit-${runId}-acct`;
    const c1 = await prisma.botConversation.create({ data: { channel: "WHATSAPP", subscriberId: sender, clientId: mineCard, accountId: mine.id,
      messages: [{ role: "user", content: "привет", at: ago(30).toISOString(), mid: "mid-a1" }] as never, lastMessageAt: ago(30) } });
    const c2 = await prisma.botConversation.create({ data: { channel: "WHATSAPP", subscriberId: sender, clientId: otherCard, accountId: other.id,
      messages: [{ role: "user", content: "привет", at: ago(5).toISOString(), mid: "mid-b1" }] as never, lastMessageAt: ago(5) } });
    conversationIds.push(c1.id, c2.id);
    expect(await applyClientMessageEdit({ channel: "WHATSAPP", accountExternalId: `wa-mine-${runId}`, senderId: sender, mid: "mid-a-unknown",
      text: spaced(p9(35)), version: 1, at: ago(4) })).toBe("phone_only");
    expect((await prisma.client.findUniqueOrThrow({ where: { id: mineCard } })).extraPhones).toContain(p9(35));
    expect((await prisma.client.findUniqueOrThrow({ where: { id: otherCard } })).extraPhones).not.toContain(p9(35));
    // Незнакомый аккаунт при заведённых аккаунтах — «последнюю переписку» не угадываем.
    await applyClientMessageEdit({ channel: "WHATSAPP", accountExternalId: "wa-stranger", senderId: sender, mid: "mid-x-unknown",
      text: spaced(p9(36)), version: 1, at: ago(3) });
    for (const id of [mineCard, otherCard]) expect((await prisma.client.findUniqueOrThrow({ where: { id } })).extraPhones).not.toContain(p9(36));
  });
});

describe("слияние карточек: правки идут вслед за перепиской", () => {
  it("ждущая правка дубля после слияния — у основной карточки и применяется к перенесённой переписке", async () => {
    const primary = await card(p9(40));
    const duplicate = await card(short(41));
    const sender = `edit-${runId}-merge`;
    const at = new Date();
    // Правка пришла раньше сообщения и ждёт; отметка клиента — дубль (как её поставил бы проход по старой переписке).
    expect(await applyClientMessageEdit({ channel: "FACEBOOK", senderId: sender, mid: "mid-merge", text: "исправлено после слияния", version: 1, at }, at)).toBe("pending");
    await prisma.messageEditEvent.updateMany({ where: { senderId: sender }, data: { clientId: duplicate } });
    const conversationId = await chat(duplicate, sender, [{ role: "user", content: "исправлна", at: at.toISOString(), mid: "mid-merge" }], "FACEBOOK");
    const { mergeClients } = await import("../src/lib/clientMerge.js");
    await mergeClients(primary, duplicate, agentId, "тест: слияние с ждущей правкой");
    expect((await prisma.messageEditEvent.findFirstOrThrow({ where: { senderId: sender } })).clientId).toBe(primary);
    expect((await prisma.botConversation.findUniqueOrThrow({ where: { id: conversationId } })).clientId).toBe(primary);
    await sweepPendingMessageEdits(new Date(at.getTime() + 3 * 60_000));
    expect((await messageOf(conversationId, "mid-merge")).content).toBe("исправлено после слияния");
  });
});

describe("ревью #651, п.2: новый лид — карточки ещё нет, клиент исправил номер", () => {
  it("исправленный номер идёт обычным приёмом заявок: сторож лидов снова видит переписку с верным номером", async () => {
    const sender = `edit-${runId}-lead`;
    const msgAt = ago(20);
    const conversationId = await chat(null, sender, [
      { role: "assistant", content: "Оставьте, пожалуйста, ваш номер телефона", at: ago(21).toISOString() },
      { role: "user", content: spaced(short(37)), at: msgAt.toISOString(), mid: "mid-lead" },
      { role: "assistant", content: "Проверьте, пожалуйста, номер: в нём не хватает цифры", at: ago(19).toISOString() },
    ]);
    // Сторож уже разбирал эту переписку (номер был неверный — карточки нет), отметка попытки позже сообщения.
    await prisma.botConversation.update({ where: { id: conversationId }, data: { watchdogAttemptedAt: ago(18), lastMessageAt: ago(19) } });
    expect((await findPhonesWithoutLead(new Date(), { unanswered: false })).some((r) => r.conversationId === conversationId)).toBe(false);

    expect(await applyClientMessageEdit({ channel: "INSTAGRAM", senderId: sender, mid: "mid-lead", text: spaced(p9(37)), version: 1, at: ago(10) })).toBe("applied");
    const row = await prisma.botConversation.findUniqueOrThrow({ where: { id: conversationId }, select: { watchdogAttemptedAt: true } });
    expect(row.watchdogAttemptedAt!.getTime()).toBeLessThan(msgAt.getTime());
    const found = (await findPhonesWithoutLead(new Date(), { unanswered: false })).find((r) => r.conversationId === conversationId);
    expect(found?.phone).toBe(p9(37));
  });
});

describe("сверка без вебхука (Graph отдаёт текст по тому же mid)", () => {
  it("текст в Graph другой — правка применяется; Graph отдаёт старый текст после правки — не откатываем", async () => {
    const clientId = await card(short(13));
    const sender = `edit-${runId}-graph`;
    const conversationId = await chat(clientId, sender, [{ role: "user", content: spaced(short(13)), at: ago(20).toISOString(), mid: "mid-graph" }]);
    expect(await reconcileEditedTexts("INSTAGRAM", [{ mid: "mid-graph", fromId: sender, text: spaced(p9(13)) }])).toBe(1);
    expect((await prisma.client.findUniqueOrThrow({ where: { id: clientId } })).phone).toBe(p9(13));
    expect(await reconcileEditedTexts("INSTAGRAM", [{ mid: "mid-graph", fromId: sender, text: spaced(short(13)) }])).toBe(0);
    expect((await messageOf(conversationId, "mid-graph")).content).toBe(spaced(p9(13)));
  });

  it("маска запасного номера, вложения, служебные пометки — не «правка»", async () => {
    const clientId = await card(p9(14));
    const sender = `edit-${runId}-same`;
    const masked = "второй номер +992*****" + p9(15).slice(-4);
    const conversationId = await chat(clientId, sender, [
      { role: "user", content: masked, at: ago(20).toISOString(), mid: "mid-masked" },
      { role: "user", content: "[📷]", at: ago(19).toISOString(), mid: "mid-photo", attachments: [{ kind: "image" }] },
      { role: "user", content: "(комментарий под нашим постом) цена?", at: ago(18).toISOString(), mid: "mid-comment" },
    ]);
    expect(await reconcileEditedTexts("INSTAGRAM", [
      { mid: "mid-masked", fromId: sender, text: `второй номер ${p9(15)}` },
      { mid: "mid-photo", fromId: sender, text: "подпись" },
      { mid: "mid-comment", fromId: sender, text: "цена?" },
    ])).toBe(0);
    expect((await messageOf(conversationId, "mid-masked")).editedAt).toBeUndefined();
  });

  it("ревью #651, п.5: пробелы, переносы, невидимые символы и форма Unicode — не правка", async () => {
    const clientId = await card(p9(38));
    const sender = `edit-${runId}-space`;
    const conversationId = await chat(clientId, sender, [
      { role: "user", content: "Здравствуйте, квартира ещё продаётся?", at: ago(20).toISOString(), mid: "mid-space" },
      { role: "user", content: "привет\nцена какая", at: ago(19).toISOString(), mid: "mid-glued" },
    ]);
    expect(await reconcileEditedTexts("INSTAGRAM", [
      { mid: "mid-space", fromId: sender, text: "Здравствуйте,  квартира\u200b ещё\nпрода\u0435\u0308тся?" },
      { mid: "mid-glued", fromId: sender, text: "привет" },
    ])).toBe(0);
    expect((await messageOf(conversationId, "mid-space")).editedAt).toBeUndefined();
  });
});
