import { readdirSync, readFileSync, statSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";

/**
 * СТОРОЖ «КТО ПИШЕТ КЛИЕНТУ ПЕРВЫМ» (поток O, 24.12.2026; audit/parity-24-12 п.1).
 *
 * «Не пишите мне» = отказ от НАШЕЙ инициативы (lib/customerOptOut.ts). Каждый модуль, который зовёт дверь отправки
 * клиенту (переписка, СМС, очередь ответа ядра, робот-звонок), обязан стоять в списке ниже с видом:
 *  - initiative — пишет ПЕРВЫМ (напоминание, реактивация, опрос, просьба номера): обязан спросить
 *    `initiativeOptedOut(` (все чаты человека) — иначе тест красный;
 *  - reply — отвечает на собственное сообщение/звонок клиента; staff — действие сотрудника; door — сама дверь отправки;
 *  - robot — робот-звонок: запрет проверяет сам мост (robotCallAllowed → hasOptedOutOfContact, ниже).
 * Новый файл с отправкой без строки здесь — красный: человек должен решить, инициатива это или ответ.
 */
const SRC = path.resolve(__dirname, "../src");
const SEND_DOORS: ReadonlyArray<{ name: string; pattern: RegExp }> = [
  { name: "sendBotMessage", pattern: /from\s+"[./]*(?:messengers\/)?sendBotMessage\.js"/ },
  { name: "meta sendMessage", pattern: /import\s*\{[^}]*\bsendMessage\b[^}]*\}\s*from\s*"[./]*(?:messengers\/)?meta\.js"/ },
  { name: "sendSms", pattern: /import\s*\{[^}]*\bsendSms\b[^}]*\}\s*from/ },
  { name: "deliverToConversation", pattern: /\b(?:deliverToConversation|deliverMediaToConversation|deliverVoiceToConversation|deliverBotVoiceReply)\(/ },
  { name: "core outbox", pattern: /\bcreateCustomerOutboxPartsTx\(/ },
  { name: "robot call", pattern: /\boriginateLiveVoice\w*\(/ },
];

type Kind = "initiative" | "reply" | "staff" | "door" | "robot";
const SENDERS: Record<string, { kind: Kind; why: string }> = {
  "cron.ts": { kind: "initiative", why: "напоминания молчащим (sendFollowUps)" },
  "lib/askCandidatePhone.ts": { kind: "initiative", why: "просьба номера у кандидатов" },
  "jobs/clientReactivation.ts": { kind: "initiative", why: "реактивация старых клиентов" },
  "jobs/dealReviewAsk.ts": { kind: "initiative", why: "опрос «как прошла сделка» через 3 дня" },
  "lib/meetingReminders.ts": { kind: "initiative", why: "просьба подтвердить показ" },
  "lib/buyerGuide.ts": { kind: "reply", why: "гид в ответе модели на вопрос клиента" },
  "lib/leadMagnet.ts": { kind: "reply", why: "воронка гида на нажатие кнопки клиентом (сама смотрит optedOutAt)" },
  "messengers/propertyShowcase.ts": { kind: "reply", why: "фото объекта в ответе старого хода" },
  "lib/customerDeliveryAdapters.ts": { kind: "door", why: "транспорт очереди ответа ядра" },
  "lib/customerOutbox.ts": { kind: "door", why: "очередь ответа ядра" },
  "lib/customerDmAgentTurn.ts": { kind: "reply", why: "ход ядра на сообщение клиента" },
  "lib/conversationDelivery.ts": { kind: "door", why: "дверь отправки в переписку" },
  "messengers/sendBotMessage.ts": { kind: "door", why: "дверь отправки бота" },
  "messengers/whatsappServiceEvents.ts": { kind: "reply", why: "ответ на служебное событие клиента" },
  "lib/recruitmentRecovery.ts": { kind: "reply", why: "повтор ответа кандидату в окне 24 ч (сам проверяет optedOutAt)" },
  "lib/stuckConversations.ts": { kind: "reply", why: "повтор неотвеченного сообщения клиента" },
  "lib/absentAgentNotice.ts": { kind: "reply", why: "клиент написал сам, его агент отсутствует" },
  "lib/ownerQuestionAnswer.ts": { kind: "reply", why: "ответ на вопрос клиента собственнику" },
  "lib/telephony/liveVoiceClientTools.ts": { kind: "reply", why: "клиент просит во время звонка" },
  "lib/telephony/liveVoicePropertyTools.ts": { kind: "reply", why: "клиент просит во время звонка" },
  "lib/telephony/missedCallFollowup.ts": { kind: "reply", why: "клиент сам звонил" },
  "routes/webhooks.ts": { kind: "reply", why: "входящее сообщение" },
  "telegram/bot.ts": { kind: "reply", why: "бот Telegram отвечает на сообщение (решение 31.10 — не трогаем)" },
  "lib/conversationPropertySend.ts": { kind: "staff", why: "сотрудник отправляет объекты" },
  "lib/outgoingMediaJobs.ts": { kind: "staff", why: "очередь файлов сотрудника" },
  "lib/whatsappFirstContact.ts": { kind: "staff", why: "агент пишет первым с согласия клиента" },
  "routes/clients/communications.ts": { kind: "staff", why: "кнопки карточки" },
  "routes/clients/matching.ts": { kind: "staff", why: "сотрудник отправляет подбор" },
  "routes/conversations.ts": { kind: "staff", why: "сотрудник пишет в переписке" },
  "routes/sms.ts": { kind: "staff", why: "СМС сотрудника" },
  "routes/properties/smsShare.ts": { kind: "staff", why: "СМС сотрудника" },
  "routes/settings.ts": { kind: "staff", why: "проверочный звонок из Настроек" },
  "lib/loginSmsCode.ts": { kind: "staff", why: "код входа сотрудника" },
  "lib/newcomerChain.ts": { kind: "staff", why: "сотрудник-новичок" },
  "lib/ownerReport/delivery.ts": { kind: "staff", why: "отчёт собственнику по кнопке агента" },
  "lib/interviewInviteCall.ts": { kind: "robot", why: "робот-звонок кандидату" },
  "lib/postShowingCall.ts": { kind: "robot", why: "робот-звонок после показа" },
  "lib/sellerProbeCall.ts": { kind: "robot", why: "робот-звонок продавцу" },
  "lib/telephony/liveVoiceBridge.ts": { kind: "door", why: "мост робота: robotCallAllowed первой строкой" },
  "lib/telephony/outboundRedialClientFirst.ts": { kind: "robot", why: "автоперезвон «сначала клиент»" },
};

function walk(dir: string, out: string[] = []): string[] {
  for (const name of readdirSync(dir)) {
    const full = path.join(dir, name);
    if (statSync(full).isDirectory()) { if (name !== "generated") walk(full, out); }
    else if (name.endsWith(".ts") && !name.endsWith(".d.ts")) out.push(full);
  }
  return out;
}
const rel = (file: string) => path.relative(SRC, file).split(path.sep).join("/");

describe("кто пишет клиенту первым — уважает «не пишите мне»", () => {
  const files = walk(SRC).map(file => ({ file: rel(file), text: readFileSync(file, "utf8") }))
    .filter(({ file, text }) => file !== "lib/customerOptOut.ts" && SEND_DOORS.some(door => door.pattern.test(text)));

  it("каждый модуль с отправкой клиенту записан в список с видом", () => {
    const unknown = files.filter(({ file }) => !SENDERS[file]).map(({ file, text }) =>
      `${file} (${SEND_DOORS.filter(door => door.pattern.test(text)).map(door => door.name).join(", ")})`);
    expect(unknown, "Новый отправитель клиенту: впишите его в SENDERS — initiative обязан звать initiativeOptedOut()").toEqual([]);
  });

  it("каждый, кто пишет первым, спрашивает initiativeOptedOut (все чаты человека)", () => {
    const missing = Object.entries(SENDERS).filter(([, entry]) => entry.kind === "initiative")
      .filter(([file]) => !/\binitiativeOptedOut\(/.test(readFileSync(path.join(SRC, file), "utf8"))).map(([file]) => file);
    expect(missing).toEqual([]);
  });

  // Ревью 24.12.2026: проверка «только для чата бота» (`kind === "bot" && initiativeOptedOut(...)`) пропускала Telegram —
  // человек, отказавшийся в WhatsApp, получал напоминание в Telegram. Отметка смотрится по ЧЕЛОВЕКУ при любом виде чата.
  it("проверка отметки не привязана к виду чата (Telegram тоже)", () => {
    const gated = Object.entries(SENDERS).filter(([, entry]) => entry.kind === "initiative")
      .filter(([file]) => /kind\s*===\s*["']bot["']\s*&&\s*(?:await\s+)?initiativeOptedOut\(/.test(readFileSync(path.join(SRC, file), "utf8")))
      .map(([file]) => file);
    expect(gated).toEqual([]);
  });

  it("список не устарел: каждый записанный файл ещё существует и ещё отправляет", () => {
    const sending = new Set(files.map(({ file }) => file));
    expect(Object.keys(SENDERS).filter(file => !sending.has(file))).toEqual([]);
  });

  it("робот-звонки: дверь политики смотрит отметку по всем чатам человека", () => {
    const policy = readFileSync(path.join(SRC, "lib/robotCallPolicy.ts"), "utf8");
    const bridge = readFileSync(path.join(SRC, "lib/telephony/liveVoiceBridge.ts"), "utf8");
    expect(policy).toMatch(/hasOptedOutOfContact\(own/);
    expect(policy).toMatch(/export async function robotCallRefusal[\s\S]{0,300}robotCallAllowed\(target\)/);
    expect(bridge).toMatch(/robotCallRefusal\(/);
  });

  it("ядро не читает отметку как запрет ответа", () => {
    const principal = readFileSync(path.join(SRC, "lib/customerPrincipal.ts"), "utf8");
    const state = readFileSync(path.join(SRC, "lib/customerState.ts"), "utf8");
    expect(principal).not.toMatch(/"opted_out"/);
    expect(state.match(/function permitted[\s\S]*?\n}\n/)?.[0] ?? "").not.toMatch(/row\.optedOutAt/);
  });
});
