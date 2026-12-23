import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { prisma } from "../src/db.js";
import { createCustomerMessengerFixture, type CustomerMessengerFixture } from "./helpers/customerMessengerFixture.js";
import { createSettingsMessengerFixture, type SettingsMessengerFixture } from "./helpers/settingsMessengerFixture.js";
import { invalidateLeadMagnetCache, tryLeadMagnetMessage } from "../src/lib/leadMagnet.js";
import { leadMagnetCoreStep, leadMagnetOwnsCoreMessage } from "../src/lib/leadMagnetCoreDm.js";

/**
 * БЕСПЛАТНЫЙ ГАЙД В WHATSAPP И FACEBOOK (решение владельца 23.12.2026: «Да», выдавать
 * сразу, без подписки на Instagram).
 *
 * Что было (16–18.12.2026, 12 диалогов): реклама обещала гайд, человек писал в WhatsApp
 * или Messenger «Санҷиш», «Шумо дастури ройгон … медиҳед?», «15 қоидаҳо мехарам»,
 * «Кани феҳрист», а воронка (lib/leadMagnet.ts) отвечала только в Instagram: обе двери
 * (вебхук старого пути и личка ядра, lib/leadMagnetCoreDm.ts) выходили на первой строке
 * `channel !== "INSTAGRAM"`. Дальше просьбу разбирал оператор заявок и спрашивал
 * «покупаете или продаёте?», а «15 қоидаҳо мехарам» записывал покупателем.
 *
 * Здесь закреплено: слово из рекламы (ru, tg с особыми буквами и без, латиница) в обоих
 * каналах даёт файл сразу; фраза «отправил» звучит только ПОСЛЕ принятого файла; повтор
 * вебхука и два сообщения подряд не дают двух гайдов; переспросил потом — ссылка ещё раз
 * без новой записи; файл не ушёл — ссылка; не ушла и она — честная фраза, а не «отправил».
 *
 * Ревью 23.12.2026: все сценарии идут на подключении через Настройки БЕЗ строки MessengerAccount — так на проде
 * работают 333 из 334 чатов WhatsApp и все чаты Facebook (accountId NULL). Первая версия проверялась только на
 * строке аккаунта и не видела, что разговор не заводится («account_unknown»).
 */

const runId = `lmwa-${Date.now().toString(36)}`;
const savedPublicUrl = process.env.CRM_PUBLIC_URL;

let whatsapp: SettingsMessengerFixture;
let facebook: SettingsMessengerFixture;
/** Второй номер WhatsApp отдельной строкой «не по умолчанию» (как номер «Арван»). */
let otherNumber: CustomerMessengerFixture;
let campaignId = "";

/** Что ушло в Graph API (только отправки; GET профиля тоже считаем — его быть не должно). */
let posts: { url: string; body: Record<string, unknown> }[] = [];
let gets: string[] = [];
/** Отказ Meta по виду отправки: «document»/«file» — файл, «text» — текст. */
let failKinds = new Set<string>();

function kindOf(body: Record<string, unknown>): "document" | "file" | "text" | "other" {
  if (body.messaging_product === "whatsapp") return body.type === "document" ? "document" : body.type === "text" ? "text" : "other";
  const message = body.message as { text?: string; attachment?: { type?: string } } | undefined;
  if (message?.attachment?.type === "file") return "file";
  if (typeof message?.text === "string") return "text";
  return "other";
}

function stubMeta() {
  vi.stubGlobal("fetch", vi.fn(async (url: unknown, init?: { method?: string; body?: unknown }) => {
    const address = String(url);
    if (!init?.method || init.method === "GET") {
      gets.push(address);
      return new Response(JSON.stringify({ username: "someone", is_user_follow_business: false }), { status: 200 });
    }
    const body = JSON.parse(String(init.body ?? "{}")) as Record<string, unknown>;
    posts.push({ url: address, body });
    if (failKinds.has(kindOf(body))) {
      return Response.json({ error: { message: "synthetic upload failed", code: 100 } }, { status: 400 });
    }
    const id = `wamid-${posts.length}`;
    return Response.json(body.messaging_product === "whatsapp" ? { messages: [{ id }] } : { message_id: id });
  }));
}

/** То, что увидел человек: документ (с адресом и именем) или текст. */
function seen() {
  return posts.map(({ body }) => {
    const kind = kindOf(body);
    if (body.messaging_product === "whatsapp") {
      const document = body.document as { link?: string; filename?: string } | undefined;
      return { kind, text: (body.text as { body?: string } | undefined)?.body, url: document?.link, name: document?.filename };
    }
    const message = body.message as { text?: string; attachment?: { payload?: { url?: string } } } | undefined;
    return { kind, text: message?.text, url: message?.attachment?.payload?.url, name: undefined };
  });
}

const RU_FILE = `/uploads/lead-magnets/${"0".repeat(8)}-ru.pdf`;
const TG_FILE = `/uploads/lead-magnets/${"0".repeat(8)}-tj.pdf`;

const CAMPAIGN = {
  name: `${runId} гайд`,
  enabled: true,
  keywords: ["санҷиш"],
  inviteText: "Мавод тайёр аст",
  inviteButton: "Гирифтани PDF",
  requireFollow: true,
  followText: "Мавод барои обуначиён",
  followButton: "Обуна шудам",
  notFollowingText: "Обунаро ҳанӯз намебинам",
  deliveredText: "Ташаккур барои обуна. Ин аст маводи шумо.",
  filePath: RU_FILE,
  fileName: "Перед покупкой.pdf",
  filePathTg: TG_FILE,
  fileNameTg: "Пеш аз харид.pdf",
};

function message(fixture: SettingsMessengerFixture | CustomerMessengerFixture, peer: string, text: string) {
  return { channel: fixture.turnInput(peer).channel, senderId: peer, accountExternalId: fixture.externalId, text };
}

beforeAll(async () => {
  process.env.CRM_PUBLIC_URL = "https://crm.test";
  whatsapp = await createSettingsMessengerFixture("WHATSAPP");
  facebook = await createSettingsMessengerFixture("FACEBOOK");
  otherNumber = await createCustomerMessengerFixture("WHATSAPP");
});

afterAll(async () => {
  await prisma.leadMagnetCampaign.deleteMany({ where: { name: { startsWith: runId } } });
  await whatsapp.dispose();
  await facebook.dispose();
  await otherNumber.dispose();
  if (savedPublicUrl === undefined) delete process.env.CRM_PUBLIC_URL;
  else process.env.CRM_PUBLIC_URL = savedPublicUrl;
});

beforeEach(async () => {
  posts = [];
  gets = [];
  failKinds = new Set();
  stubMeta();
  await prisma.outboundShieldGlobal.deleteMany({});
  await prisma.outboundShieldPulse.deleteMany({});
  campaignId = (await prisma.leadMagnetCampaign.create({ data: CAMPAIGN })).id;
  invalidateLeadMagnetCache();
});

afterEach(async () => {
  vi.unstubAllGlobals();
  await prisma.leadMagnetDelivery.deleteMany({ where: { campaign: { name: { startsWith: runId } } } });
  await prisma.leadMagnetCampaign.deleteMany({ where: { name: { startsWith: runId } } });
  await whatsapp.cleanupConversations();
  await facebook.cleanupConversations();
  await otherNumber.cleanupConversations();
  invalidateLeadMagnetCache();
});

const { botWelcomeDelivered, readOperatorState, saveOperatorStateTx } = await import("../src/ai/operator/state.js");
const peer = (suffix: string) => `99290${Math.floor(Math.random() * 1e7).toString().padStart(7, "0")}${suffix.length}`;

describe("гайд в WhatsApp: слово из рекламы — файл сразу, без подписки", () => {
  it.each([
    ["tg с особыми буквами", "Санҷиш", "tg"],
    ["tg без особых букв", "Шумо дастури ройгон барои харидани манзили дастрас медихед?", "tg"],
    ["«15 қоидаҳо мехарам» — просьба гайда, а не покупатель", "15 қоидаҳо  мехарам", "tg"],
    ["«Кани феҳрист»", "Кани феҳрист", "tg"],
    ["латиница", "dasturi roygon", "tg"],
    ["по-русски", "Здравствуйте, пришлите бесплатный гайд", "ru"],
  ])("%s", async (_label, text, lang) => {
    const who = peer(text);
    expect(await tryLeadMagnetMessage(message(whatsapp, who, text))).toBe(true);

    // Ни одного вопроса про подписку и ни одного запроса профиля Instagram.
    expect(gets).toEqual([]);
    const out = seen();
    expect(out[0]).toMatchObject({
      kind: "document",
      url: `https://crm.test${lang === "ru" ? RU_FILE : TG_FILE}`,
      name: lang === "ru" ? CAMPAIGN.fileName : CAMPAIGN.fileNameTg,
    });
    // «Отправил» — только ПОСЛЕ принятого файла, и на языке человека.
    expect(out[1]?.kind).toBe("text");
    expect(out[1]?.text).toMatch(lang === "ru" ? /^Отправил/ : /^Фиристодам/);
    // Дальше — готовый вопрос оператора заявок (ai/operator/phrases.ts, ask_role): заявка оформится, как у обычного бота.
    expect(out[2]?.text).toBe(lang === "ru" ? "Вы хотите купить или продать недвижимость?" : "Шумо хона мехаред ё мефурӯшед?");
    expect(out).toHaveLength(3);
    // Текст про подписку из Instagram сюда не попадает.
    expect(out.map((o) => o.text ?? "").join(" ")).not.toMatch(/обун|подпис/i);

    const row = await prisma.leadMagnetDelivery.findFirstOrThrow({ where: { campaignId, igUserId: who } });
    expect(row).toMatchObject({ channel: "WHATSAPP", state: "DELIVERED", deliveredAsFile: true });
  });

  it("обычный вопрос о квартире воронка не трогает", async () => {
    expect(await tryLeadMagnetMessage(message(whatsapp, peer("q"), "Ман хона мехарам, се ҳуҷра"))).toBe(false);
    expect(await tryLeadMagnetMessage(message(whatsapp, peer("l"), "Феҳристи хонаҳоро фиристед"))).toBe(false);
    expect(posts).toEqual([]);
    expect(await prisma.leadMagnetDelivery.count({ where: { campaignId } })).toBe(0);
  });

  it("выдача отмечена в переписке: бот не отправит тот же файл второй раз сам", async () => {
    const who = peer("mark");
    expect(await tryLeadMagnetMessage(message(whatsapp, who, "Санҷиш"))).toBe(true);
    const conversation = await prisma.botConversation.findFirstOrThrow({
      where: { channel: "WHATSAPP", subscriberId: who },
      select: { guideSentAt: true, messages: true },
    });
    expect(conversation.guideSentAt).not.toBeNull();
    expect(JSON.stringify(conversation.messages)).toContain("Санҷиш");
    // Номер документа WhatsApp (messages[0].id) сохранён: эхо своей отправки узнаётся.
    expect(JSON.stringify(conversation.messages)).toContain('"mid":"wamid-1"');
  });
});

describe("гайд в Facebook Messenger", () => {
  it("латиница и tg — файл вложением, потом фраза", async () => {
    const who = `psid-${runId}-1`;
    expect(await tryLeadMagnetMessage(message(facebook, who, "sanjish"))).toBe(true);
    expect(gets).toEqual([]);
    const out = seen();
    expect(out[0]).toMatchObject({ kind: "file", url: `https://crm.test${TG_FILE}` });
    expect(out[1]?.text).toMatch(/^Фиристодам/);
    const row = await prisma.leadMagnetDelivery.findFirstOrThrow({ where: { campaignId, igUserId: who } });
    expect(row).toMatchObject({ channel: "FACEBOOK", state: "DELIVERED", deliveredAsFile: true });
  });

  it("по-русски — русский файл", async () => {
    const who = `psid-${runId}-2`;
    expect(await tryLeadMagnetMessage(message(facebook, who, "Хочу чек-лист"))).toBe(true);
    expect(seen()[0]).toMatchObject({ kind: "file", url: `https://crm.test${RU_FILE}` });
    expect(seen()[1]?.text).toMatch(/^Отправил/);
  });
});

describe("один гайд одному человеку", () => {
  it("тот же вебхук дважды одновременно — один файл", async () => {
    const who = peer("dup");
    const both = await Promise.all([
      tryLeadMagnetMessage(message(whatsapp, who, "Санҷиш")),
      tryLeadMagnetMessage(message(whatsapp, who, "Санҷиш")),
    ]);
    expect(both).toEqual([true, true]);
    expect(seen().filter((o) => o.kind === "document")).toHaveLength(1);
    expect(seen().filter((o) => /^Фиристодам/.test(o.text ?? ""))).toHaveLength(1);
    expect(seen().filter((o) => o.text === "Шумо хона мехаред ё мефурӯшед?")).toHaveLength(1);
    expect(await prisma.leadMagnetDelivery.count({ where: { campaignId, igUserId: who } })).toBe(1);
  });

  it("два сообщения подряд — второй гайд не уходит, ход остаётся за воронкой", async () => {
    const who = peer("two");
    expect(await tryLeadMagnetMessage(message(whatsapp, who, "Санҷиш"))).toBe(true);
    expect(await tryLeadMagnetMessage(message(whatsapp, who, "Кани феҳрист"))).toBe(true);
    expect(seen().filter((o) => o.kind === "document")).toHaveLength(1);
    expect(posts).toHaveLength(3);
  });

  it("переспросил позже — ссылка ещё раз, без файла и без новой записи", async () => {
    const who = peer("again");
    expect(await tryLeadMagnetMessage(message(whatsapp, who, "Санҷиш"))).toBe(true);
    await prisma.leadMagnetDelivery.updateMany({
      where: { campaignId, igUserId: who },
      data: { deliveredAt: new Date(Date.now() - 60 * 60 * 1000) },
    });
    posts = [];
    expect(await tryLeadMagnetMessage(message(whatsapp, who, "Дастур куҷост? Наомад"))).toBe(true);
    const out = seen();
    expect(out.some((o) => o.kind === "document")).toBe(false);
    expect(out[0]).toMatchObject({ kind: "text", text: `https://crm.test${TG_FILE}` });
    expect(out[1]?.text).toMatch(/^Фиристодам/);
    expect(await prisma.leadMagnetDelivery.count({ where: { campaignId, igUserId: who } })).toBe(1);
  });

  it("гайд уже отдал бот в разговоре — ссылка, без новой записи выдачи", async () => {
    const who = peer("bot");
    const conversation = await whatsapp.ensureConversation(who);
    await prisma.botConversation.update({
      where: { id: conversation.id },
      data: { guideSentAt: new Date(Date.now() - 2 * 60 * 60 * 1000) },
    });
    expect(await tryLeadMagnetMessage(message(whatsapp, who, "Санҷиш"))).toBe(true);
    expect(seen().some((o) => o.kind === "document")).toBe(false);
    expect(seen()[0]?.text).toBe(`https://crm.test${TG_FILE}`);
    expect(await prisma.leadMagnetDelivery.count({ where: { campaignId, igUserId: who } })).toBe(0);
  });
});

describe("гайд уже получен — чужой разговор воронка не забирает (проверка перед выкладкой 23.12.2026)", () => {
  const later = (who: string, ms: number) => prisma.leadMagnetDelivery.updateMany({
    where: { campaignId, igUserId: who }, data: { deliveredAt: new Date(Date.now() - ms) } });

  it.each([
    ["жалоба: сотрудник не приехал", "Ака бахогузор наомад"],
    ["жалоба: никто не пришёл", "Обещали показать, никто не пришёл"],
    ["своё вложение клиента", "4 комнатная [📎 файл не открылся]"],
    ["спасибо за файл", "Раҳмат, файлро дидам, хонаи 2 хонага мехарам"],
  ])("%s — отвечает обычный бот", async (_label, text) => {
    const who = peer(text);
    await tryLeadMagnetMessage(message(whatsapp, who, "Санҷиш"));
    await later(who, 60 * 60 * 1000);
    posts = [];
    expect(await tryLeadMagnetMessage(message(whatsapp, who, text))).toBe(false);
    expect(posts).toEqual([]);
  });

  it.each(["Файл наомад", "Где файл?", "PDF не пришёл", "Кани маводҳо?"])("«%s» через две минуты — ссылка, а не тишина", async (text) => {
    const who = peer(text);
    await tryLeadMagnetMessage(message(whatsapp, who, "Санҷиш"));
    await later(who, 2 * 60 * 1000);
    posts = [];
    expect(await tryLeadMagnetMessage(message(whatsapp, who, text))).toBe(true);
    expect(seen()[0]?.text).toMatch(/^https:\/\/crm\.test\/uploads/);
  });

  it("«Кани маводҳо?» от того, кто гайд не получал, — просьба гайда; строительные материалы — нет", async () => {
    expect(await tryLeadMagnetMessage(message(facebook, peer("mavod"), "Кани маводҳо?"))).toBe(true);
    expect(seen()[0]?.kind).toBe("file");
    posts = [];
    expect(await tryLeadMagnetMessage(message(facebook, peer("sokht"), "Маводи сохтмон доред?"))).toBe(false);
    expect(await tryLeadMagnetMessage(message(facebook, peer("doma"), "Этажность 1, 2 дома в одном хавли"))).toBe(false);
    expect(posts).toEqual([]);
  });
});

describe("вопрос после гайда не звучит дважды (ревью 23.12.2026)", () => {
  const ROLE_QUESTION = /мехаред ё мефурӯшед|купить или продать/u;

  it("вопрос записан как уже заданный ботом: оператор на «Ташаккур» его не повторит", async () => {
    const who = peer("asked");
    await tryLeadMagnetMessage(message(whatsapp, who, "Санҷиш"));
    const row = await prisma.botConversation.findFirstOrThrow({ where: { subscriberId: who }, select: { messages: true } });
    expect(botWelcomeDelivered(row.messages)).toBe(true);
  });

  it("человек уже сказал, что покупает, — после гайда не спрашиваем", async () => {
    const who = peer("buyer");
    const conversation = await whatsapp.ensureConversation(who);
    await saveOperatorStateTx(prisma, conversation.id, { ...readOperatorState(null), role: "buyer" });
    await tryLeadMagnetMessage(message(whatsapp, who, "Санҷиш"));
    expect(seen()[0]?.kind).toBe("document");
    expect(seen().some((o) => ROLE_QUESTION.test(o.text ?? ""))).toBe(false);
  });

  it("бот уже спрашивал — второй раз не спрашиваем", async () => {
    const who = peer("already");
    const conversation = await whatsapp.ensureConversation(who);
    const state = readOperatorState(null);
    await saveOperatorStateTx(prisma, conversation.id, { ...state, asked: { ...state.asked, role: 1 } });
    await tryLeadMagnetMessage(message(whatsapp, who, "Санҷиш"));
    expect(seen().some((o) => ROLE_QUESTION.test(o.text ?? ""))).toBe(false);
  });
});

describe("не ушло — честно", () => {
  it("файл не принят — уходит ссылка, и только потом «Фиристодам»", async () => {
    failKinds = new Set(["document"]);
    const who = peer("nofile");
    expect(await tryLeadMagnetMessage(message(whatsapp, who, "Санҷиш"))).toBe(true);
    const out = seen();
    expect(out.map((o) => o.kind)).toEqual(["document", "text", "text", "text"]);
    expect(out[1]?.text).toBe(`https://crm.test${TG_FILE}`);
    expect(out[2]?.text).toMatch(/^Фиристодам/);
    const row = await prisma.leadMagnetDelivery.findFirstOrThrow({ where: { campaignId, igUserId: who } });
    expect(row).toMatchObject({ state: "DELIVERED", deliveredAsFile: false });
  });

  it("не ушли ни файл, ни ссылка — ни слова «отправил», запись FAILED, следующая просьба пробует снова", async () => {
    failKinds = new Set(["document", "file"]);
    // Ссылка тоже не уходит: первый же текст (ссылка) получает отказ, честная фраза — тоже текст.
    let textCalls = 0;
    vi.stubGlobal("fetch", vi.fn(async (url: unknown, init?: { method?: string; body?: unknown }) => {
      if (!init?.method || init.method === "GET") { gets.push(String(url)); return Response.json({}); }
      const body = JSON.parse(String(init.body ?? "{}")) as Record<string, unknown>;
      posts.push({ url: String(url), body });
      const kind = kindOf(body);
      if (kind === "document" || (kind === "text" && ++textCalls === 1)) {
        return Response.json({ error: { message: "synthetic", code: 100 } }, { status: 400 });
      }
      return Response.json({ messages: [{ id: `wamid-${posts.length}` }] });
    }));
    const who = peer("fail");
    expect(await tryLeadMagnetMessage(message(whatsapp, who, "Санҷиш"))).toBe(true);
    const texts = seen().filter((o) => o.kind === "text").map((o) => o.text ?? "");
    expect(texts.join(" ")).not.toMatch(/Фиристодам|Отправил/);
    expect(texts.at(-1)).toMatch(/натавонистам/);
    const row = await prisma.leadMagnetDelivery.findFirstOrThrow({ where: { campaignId, igUserId: who } });
    expect(row.state).toBe("FAILED");
    expect(row.lastError).toBeTruthy();

    stubMeta();
    posts = [];
    expect(await tryLeadMagnetMessage(message(whatsapp, who, "Санҷиш"))).toBe(true);
    expect(seen()[0]?.kind).toBe("document");
    expect((await prisma.leadMagnetDelivery.findFirstOrThrow({ where: { campaignId, igUserId: who } })).state).toBe("DELIVERED");
  });
});

describe("рубильник канала", () => {
  it("WhatsApp выключен — воронка молчит в WhatsApp, Facebook работает", async () => {
    await prisma.leadMagnetCampaign.update({ where: { id: campaignId }, data: { deliverInWhatsapp: false } });
    invalidateLeadMagnetCache();
    expect(await tryLeadMagnetMessage(message(whatsapp, peer("off"), "Санҷиш"))).toBe(false);
    expect(posts).toEqual([]);
    expect(await tryLeadMagnetMessage(message(facebook, `psid-${runId}-on`, "Санҷиш"))).toBe(true);
    expect(seen()[0]?.kind).toBe("file");
  });
});

describe("личка ядра пускает WhatsApp и Facebook", () => {
  it("слово из рекламы в WhatsApp — шаг воронки; обычный вопрос — нет", async () => {
    expect(await leadMagnetOwnsCoreMessage(peer("core"), undefined, new Date(), "Санҷиш", "WHATSAPP")).toBe(true);
    expect(await leadMagnetOwnsCoreMessage(peer("core2"), undefined, new Date(), "Нархи хона чанд?", "WHATSAPP")).toBe(false);
  });

  it("ход ядра в WhatsApp выдаёт гайд; вход старше суток ядро забирает себе (окно Meta закрыто)", async () => {
    const who = peer("step");
    const payload = { channel: "WHATSAPP" as const, peer: who, accountExternalId: whatsapp.externalId, eventKind: "message" as const,
      inputText: "Санҷиш", observations: { providerEcho: false, referralOnly: false } };
    expect(await leadMagnetCoreStep(payload, new Date(Date.now() - 25 * 60 * 60 * 1000))).toBe(false);
    expect(posts).toEqual([]);
    expect(await leadMagnetCoreStep(payload, new Date())).toBe(true);
    expect(seen()[0]?.kind).toBe("document");
  });
});

describe("блокер 1: вопрос клиента не пропадает (ревью 23.12.2026)", () => {
  it.each([
    ["WhatsApp", "Санҷиш, квартираи 2 хонага чанд?", "document"],
    ["Facebook", "пришлите гайд и сколько стоит двушка", "file"],
  ])("%s: просьба вместе с вопросом — файл уходит, а ход остаётся боту", async (channelName, text, kind) => {
    const fixture = channelName === "WhatsApp" ? whatsapp : facebook;
    const who = channelName === "WhatsApp" ? peer("mixed") : `psid-${runId}-mixed`;
    expect(await tryLeadMagnetMessage(message(fixture, who, text))).toBe(false);
    const out = seen();
    expect(out[0]?.kind).toBe(kind);
    expect(out[1]?.text).toMatch(/^(Фиристодам|Отправил)/);
    // Вопрос о роли тут не задаём: на вопрос клиента отвечает бот, второй вопрос подряд был бы лишним.
    expect(out).toHaveLength(2);
    // Бот видит отметку и второй раз гайд не шлёт (lib/buyerGuide.ts, ядро — guideSentAt).
    const conversation = await prisma.botConversation.findFirstOrThrow({ where: { channel: fixture === whatsapp ? "WHATSAPP" : "FACEBOOK", subscriberId: who },
      select: { guideSentAt: true, messages: true } });
    expect(conversation.guideSentAt).not.toBeNull();
    // Вопрос клиента в переписку запишет обычный ход бота; воронка пишет только свои реплики (без дубля).
    expect(JSON.stringify(conversation.messages)).toContain("[файл:");
    expect(JSON.stringify(conversation.messages)).not.toContain(text);

    // Тот же вопрос ещё раз (повтор вебхука) — ни второго файла, ни тишины: ход снова боту.
    posts = [];
    expect(await tryLeadMagnetMessage(message(fixture, who, text))).toBe(false);
    expect(posts).toEqual([]);
  });

  it.each([
    "Санҷиш кардам", "Памятка по ипотеке есть?", "Дастури истифодаи лифт", "Рохнамо лозим", "Феҳристи нархҳо", "Гаидар", "Гайдук",
    "Дастур лозим нест", "Коидаи харид чӣ хел?", "Санчиши ҳуҷҷатҳо",
  ])("название без просьбы — воронка не вмешивается: %s", async (text) => {
    expect(await tryLeadMagnetMessage(message(whatsapp, peer(text), text))).toBe(false);
    expect(posts).toEqual([]);
    expect(await prisma.leadMagnetDelivery.count({ where: { campaignId } })).toBe(0);
  });

  it("сразу после гайда: «Раҳмат, дастурро гирифтам. Хона чанд?» отвечает бот, а не тишина", async () => {
    const who = peer("thanks");
    expect(await tryLeadMagnetMessage(message(whatsapp, who, "Санҷиш"))).toBe(true);
    posts = [];
    expect(await tryLeadMagnetMessage(message(whatsapp, who, "Раҳмат, дастурро гирифтам. Хона чанд?"))).toBe(false);
    expect(posts).toEqual([]);
  });

  it.each(["Где файл договора аренды", "Файли ҳуҷҷатҳоро кай мефиристед"])("чужой файл после гайда — не наш: %s", async (text) => {
    const who = peer(text);
    await tryLeadMagnetMessage(message(whatsapp, who, "Санҷиш"));
    await prisma.leadMagnetDelivery.updateMany({ where: { campaignId, igUserId: who }, data: { deliveredAt: new Date(Date.now() - 2 * 60 * 1000) } });
    posts = [];
    expect(await tryLeadMagnetMessage(message(whatsapp, who, text))).toBe(false);
    expect(posts).toEqual([]);
  });
});

describe("блокер 2: подключение через Настройки (accountId NULL) — разговор, выдача и отметка пишутся", () => {
  it.each([["WHATSAPP", "Санҷиш"], ["FACEBOOK", "Кани феҳрист"]] as const)("%s: новый клиент получает файл, разговор заведён в пространстве Настроек", async (channel, text) => {
    const fixture = channel === "WHATSAPP" ? whatsapp : facebook;
    const who = channel === "WHATSAPP" ? peer("settings") : `psid-${runId}-settings`;
    expect(await tryLeadMagnetMessage(message(fixture, who, text))).toBe(true);
    const conversation = await prisma.botConversation.findFirstOrThrow({ where: { channel, subscriberId: who },
      select: { accountId: true, endpointScopeId: true, guideSentAt: true, messages: true } });
    expect(conversation.accountId).toBeNull();
    expect(conversation.endpointScopeId).toBe(await fixture.scopeId());
    expect(conversation.guideSentAt).not.toBeNull();
    expect(JSON.stringify(conversation.messages)).toContain(text);
    // Отправка ушла маркером из Настроек, на номер/Страницу из Настроек.
    expect(posts[0]?.url).toContain(fixture.externalId);
    expect((await prisma.leadMagnetDelivery.findFirstOrThrow({ where: { campaignId, igUserId: who } })).state).toBe("DELIVERED");
  });
});

describe("пауза бота, отказ клиента и рубильник бота — гайд не уходит, как у обычного бота", () => {
  it("в разговоре сотрудник (пауза бота)", async () => {
    const who = peer("pause");
    const conversation = await whatsapp.ensureConversation(who);
    await prisma.botConversation.update({ where: { id: conversation.id },
      data: { pausedUntil: new Date(Date.now() + 60 * 60 * 1000), botPausedAt: new Date() } });
    expect(await tryLeadMagnetMessage(message(whatsapp, who, "Санҷиш"))).toBe(false);
    expect(posts).toEqual([]);
    expect(await prisma.leadMagnetDelivery.count({ where: { campaignId } })).toBe(0);
  });

  it("клиент просил больше не писать (optedOutAt)", async () => {
    const who = peer("optout");
    const conversation = await whatsapp.ensureConversation(who);
    await prisma.botConversation.update({ where: { id: conversation.id }, data: { optedOutAt: new Date() } });
    expect(await tryLeadMagnetMessage(message(whatsapp, who, "Санҷиш"))).toBe(false);
    expect(posts).toEqual([]);
  });

  it("бот в WhatsApp выключен в Настройках — гайд не уходит; Facebook работает", async () => {
    const before = await prisma.settings.findUniqueOrThrow({ where: { id: "singleton" }, select: { botWhatsappEnabled: true } });
    await prisma.settings.update({ where: { id: "singleton" }, data: { botWhatsappEnabled: false } });
    try {
      expect(await tryLeadMagnetMessage(message(whatsapp, peer("botoff"), "Санҷиш"))).toBe(false);
      expect(posts).toEqual([]);
      expect(await tryLeadMagnetMessage(message(facebook, `psid-${runId}-boton`, "Санҷиш"))).toBe(true);
    } finally {
      await prisma.settings.update({ where: { id: "singleton" }, data: before });
    }
  });
});

describe("кампании по номерам", () => {
  it("клиент второго номера не получает гайд кампании основного подключения", async () => {
    expect(await tryLeadMagnetMessage(message(otherNumber, peer("other"), "Санҷиш"))).toBe(false);
    expect(posts).toEqual([]);
  });

  it("кампания второго номера выдаётся только там", async () => {
    const own = await prisma.leadMagnetCampaign.create({ data: { ...CAMPAIGN, name: `${runId} второй номер`, accountId: otherNumber.id,
      filePath: "/uploads/lead-magnets/11111111-ru.pdf", filePathTg: "/uploads/lead-magnets/11111111-tj.pdf" } });
    await prisma.leadMagnetCampaign.update({ where: { id: campaignId }, data: { enabled: false } });
    invalidateLeadMagnetCache();
    expect(await tryLeadMagnetMessage(message(otherNumber, peer("own"), "Санҷиш"))).toBe(true);
    expect(seen()[0]?.url).toBe("https://crm.test/uploads/lead-magnets/11111111-tj.pdf");
    posts = [];
    expect(await tryLeadMagnetMessage(message(whatsapp, peer("main"), "Санҷиш"))).toBe(false);
    expect(posts).toEqual([]);
    expect(await prisma.leadMagnetDelivery.count({ where: { campaignId: own.id } })).toBe(1);
  });
});

describe("две включённые кампании: выдаётся та, у которой свои слова", () => {
  it.each(["Санҷиш", "Кани феҳрист"])("%s — файл кампании со словами, а не копии без слов", async (text) => {
    // Копия без слов и со старым файлом создана РАНЬШЕ: «первая по порядку» отдала бы её.
    await prisma.leadMagnetCampaign.create({ data: { ...CAMPAIGN, name: `${runId} копия`, keywords: [],
      filePath: "/uploads/lead-magnets/22222222-ru.pdf", filePathTg: "/uploads/lead-magnets/22222222-tj.pdf",
      createdAt: new Date(Date.now() - 24 * 60 * 60 * 1000) } });
    invalidateLeadMagnetCache();
    expect(await tryLeadMagnetMessage(message(whatsapp, peer(text), text))).toBe(true);
    expect(seen()[0]?.url).toBe(`https://crm.test${TG_FILE}`);
  });
});

describe("заявка: после голой просьбы — готовый вопрос бота, один раз", () => {
  it("клиент уже в CRM (у разговора есть карточка) — вопроса нет", async () => {
    const who = peer("client");
    const conversation = await whatsapp.ensureConversation(who);
    const client = await prisma.client.create({ data: { fullName: `${runId} клиент`, phone: `+992${who.slice(-9)}`, source: "WHATSAPP" } as never });
    try {
      await prisma.botConversation.update({ where: { id: conversation.id }, data: { clientId: client.id } });
      expect(await tryLeadMagnetMessage(message(whatsapp, who, "Санҷиш"))).toBe(true);
      expect(seen().map((o) => o.kind)).toEqual(["document", "text"]);
    } finally {
      await prisma.botConversation.update({ where: { id: conversation.id }, data: { clientId: null } });
      await prisma.client.delete({ where: { id: client.id } }).catch(() => undefined);
    }
  });
});
