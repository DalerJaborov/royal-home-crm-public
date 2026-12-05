import { rmdir, unlink } from "node:fs/promises";
import path from "node:path";
import sharp from "sharp";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { formatPropertyCode } from "@royal-home/shared";

/**
 * КАРТОЧКИ ОБЪЕКТОВ ВМЕСТО ТЕКСТОВОГО СПИСКА (владелец 29.11.2026, рубильник shabnamPropertyCardsEnabled).
 * Подпись, кнопки, лимит 1024, нет фото, ru/tg, «Ещё», и ЖЁСТКОЕ ПРАВИЛО: телефона собственника нет нигде —
 * ни в подписи, ни в reply_markup, ни в ссылках, ни в callback_data, ни в личке, ни в группе.
 */
vi.mock("../src/upload.js", async (importOriginal) => {
  const { mkdtemp } = await import("node:fs/promises");
  const { tmpdir } = await import("node:os");
  return { ...(await importOriginal<typeof import("../src/upload.js")>()), uploadsDir: await mkdtemp(path.join(tmpdir(), "shabnam-cards-fixture-")) };
});

vi.mock("../src/telegram/api.js", async (importOriginal) => {
  const previous = process.env.TELEGRAM_BOT_TOKEN;
  process.env.TELEGRAM_BOT_TOKEN = "test-shabnam-cards-transport";
  try {
    return await importOriginal<typeof import("../src/telegram/api.js")>();
  } finally {
    if (previous === undefined) delete process.env.TELEGRAM_BOT_TOKEN;
    else process.env.TELEGRAM_BOT_TOKEN = previous;
  }
});

const voice = vi.hoisted(() => vi.fn(async (_chatId: string, _text: string, _replyTo?: number, _lang?: string, _thread?: number) => true));
vi.mock("../src/telegram/assistantVoice.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../src/telegram/assistantVoice.js")>()),
  sendAssistantVoiceReply: voice,
}));

vi.mock("../src/ai/assistant.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../src/ai/assistant.js")>()),
  isAiAssistantEnabled: async () => true,
}));

import { prisma } from "../src/db.js";
import { uploadsDir } from "../src/upload.js";
import { sendStaffPropertyCard } from "../src/telegram/assistantStaffPropertyCard.js";
import { renderPropertyCard, stripPhoneRuns, visibleCaptionLength, propertySelect } from "../src/telegram/assistantPropertyCardText.js";
import {
  explicitPageCount, handlePropertyMoreCallback, propertyCardsMode, propertySelection, propertyVoiceIntroText,
  propertyVoiceMoreText, sendMoreStaffProperties, sendStaffPropertySelection,
} from "../src/telegram/assistantPropertyPages.js";

const OWNER_PHONE = "+992 93 123 45 67";
const OWNER_DIGITS = "931234567";
const CRM = "https://crm.example.test";
const fetchMock = vi.fn<typeof fetch>();
const photoName = "cards-fixture.webp";
const ids: string[] = [];
let agentId: string;
let districtId: string;
let counter = 0;
const stamp = String(Date.now()).slice(-6);
const linkedTelegramId = `51${stamp}7`;
// Имя района своё на каждый прогон; буквами, чтобы не походить на номер телефона.
const tag = [...stamp].map(digit => "абвгдежзик"[Number(digit)]).join("");
const districtName = `Альфемо-${tag}`;
const districtNameTj = `Алфемо-${tag}`;

/** Строка настроек общая для всех файлов: меняем только эти поля и возвращаем как было. */
const SETTINGS_FIELDS = {
  shabnamPropertyCardsEnabled: true, shabnamPropertyCardsCount: true, shabnamPropertyVoiceIntroEnabled: true,
  shabnamGroupVoiceEnabled: true, telegramDiscussionGroupId: true,
} as const;
let settingsBefore: Record<string, unknown> | null = null;

type Call = { method: string; body: FormData | Record<string, unknown> };
const calls: Call[] = [];
const respond = (url: string, init?: RequestInit) => {
  const method = url.split("/").pop() ?? "";
  const body = init?.body as FormData | string | undefined;
  calls.push({ method, body: typeof body === "string" ? JSON.parse(body) : (body as FormData) });
  const result = method === "sendMediaGroup" ? [{ message_id: 1 }] : method.startsWith("send") ? { message_id: 100 + calls.length } : true;
  return Response.json({ ok: true, result });
};
const field = (call: Call, key: string): unknown =>
  call.body instanceof FormData ? call.body.get(key) : (call.body as Record<string, unknown>)[key];
const markup = (call: Call): { inline_keyboard: Array<Array<{ text: string; url?: string; callback_data?: string }>> } | null => {
  const raw = field(call, "reply_markup");
  return raw ? (typeof raw === "string" ? JSON.parse(raw) : raw) as never : null;
};
const captionOf = (call: Call) => String(field(call, "caption") ?? field(call, "text") ?? "");
const wholeCall = (call: Call) => JSON.stringify(call.body instanceof FormData
  ? Object.fromEntries([...call.body.entries()].map(([k, v]) => [k, typeof v === "string" ? v : "<file>"])) : call.body);

async function createProperty(urls: string[] = [], override: Record<string, unknown> = {}) {
  counter += 1;
  const row = await prisma.property.create({ data: {
    title: `Тестовый объект ${counter}`, type: "APARTMENT", rooms: 2, areaSqm: 82.8, price: 895000, currency: "TJS", floor: 8, totalFloors: 14,
    districtId, address: "г. Душанбе, ул. Д. Икроми, 24", landmark: "рядом с цирком",
    condition: "NEW_BUILDING", marketType: "NEW_BUILD", stage: "SHELL",
    assignedAgentId: agentId, ownerContact: `Собственник ${OWNER_PHONE}`,
    publishedOnSite: true, siteListingId: 4000 + counter,
    photos: { create: urls.map((url, order) => ({ url, thumbUrl: url, order })) },
    ...override,
  }, select: { id: true, shortId: true, status: true } });
  ids.push(row.id);
  return row;
}

beforeAll(async () => {
  process.env.CRM_PUBLIC_URL = CRM;
  agentId = (await prisma.agent.create({ data: { fullName: "Умед Рахимов", phone: `+992901${stamp}`, passwordHash: "x", role: "DIRECTOR",
    telegramChatId: linkedTelegramId, telegramUserId: linkedTelegramId } })).id;
  districtId = (await prisma.district.create({ data: { name: districtName, nameTj: districtNameTj, city: "Душанбе" } })).id;
  await prisma.settings.upsert({ where: { id: "singleton" }, update: {}, create: { id: "singleton" } });
  settingsBefore = await prisma.settings.findUniqueOrThrow({ where: { id: "singleton" }, select: SETTINGS_FIELDS });
  await sharp({ create: { width: 60, height: 40, channels: 3, background: { r: 30, g: 25, b: 50 } } }).webp().toFile(path.join(uploadsDir, photoName));
});
beforeEach(async () => {
  calls.length = 0;
  voice.mockClear();
  fetchMock.mockReset();
  fetchMock.mockImplementation(async (input, init) => respond(String(input), init));
  vi.stubGlobal("fetch", fetchMock);
  await prisma.settings.update({ where: { id: "singleton" }, data: {
    shabnamPropertyCardsEnabled: true, shabnamPropertyCardsCount: 2, shabnamPropertyVoiceIntroEnabled: true,
    shabnamGroupVoiceEnabled: true,
  } });
  await prisma.shabnamPropertyPage.deleteMany({ where: { agentId } });
});
afterEach(() => vi.unstubAllGlobals());
afterAll(async () => {
  if (settingsBefore) await prisma.settings.update({ where: { id: "singleton" }, data: settingsBefore });
  await prisma.shabnamPropertyPage.deleteMany({ where: { agentId } });
  await prisma.property.deleteMany({ where: { id: { in: ids } } });
  await prisma.agent.deleteMany({ where: { id: agentId } });
  await prisma.district.delete({ where: { id: districtId } });
  await unlink(path.join(uploadsDir, photoName));
  await rmdir(uploadsDir);
  await prisma.$disconnect();
});

const photo = `/uploads/${photoName}`;
const card = { variant: "card", crmBase: CRM } as const;

describe("подпись карточки", () => {
  it("цена крупно первой строкой, «2-комн · 82,8 м² · 8/14 этаж», коробка и дом строится, код ОБ, без слова «ремонт»", async () => {
    const p = await createProperty([photo], { stage: "UNDER_CONSTRUCTION" });
    const row = await prisma.property.findUniqueOrThrow({ where: { id: p.id }, select: propertySelect });
    const text = renderPropertyCard(row, "ru", "card");
    const lines = text.split("\n");
    expect(lines[0]).toMatch(/^💰 <b>895.000 сомони<\/b>$/u);
    expect(lines[1]).toMatch(/^🏠 <b>2-комн · 82,8 м² · 8\/14 этаж<\/b>$/u);
    expect(text.replace(/<[^>]+>/gu, "")).toContain(`📍 район ${districtName}, ул. Д. Икроми, 24. Ориентир рядом с цирком.`);
    expect(text).toContain("🏗 Новостройка · Дом строится");
    expect(lines.at(-1)).toBe(`👤 <a href="tg://user?id=${linkedTelegramId}">Умед Рахимов</a> · ${formatPropertyCode(p.shortId)}`);
    expect(text.toLowerCase()).not.toContain("ремонт");
    expect(text).not.toMatch(/[—–]/u);
    for (const line of lines) expect(line).not.toMatch(/\p{Extended_Pictographic}\s*$/u); // смайлики в начале строк, не в конце
  });

  it("вторичка: «Готовая · хорошее состояние», нужна отделка вместо «требует ремонта»; без этажности — этаж один", async () => {
    const good = await prisma.property.findUniqueOrThrow({ where: { id: (await createProperty([], { marketType: "SECONDARY", stage: null, condition: "GOOD" })).id }, select: propertySelect });
    expect(renderPropertyCard(good, "ru", "card")).toContain("🏗 Вторичка · Готовая · хорошее состояние");
    const bare = await prisma.property.findUniqueOrThrow({ where: { id: (await createProperty([], { marketType: "SECONDARY", stage: null, condition: "NEEDS_REPAIR", totalFloors: null })).id }, select: propertySelect });
    const text = renderPropertyCard(bare, "ru", "card");
    expect(text).toContain("Готовая · нужна отделка");
    expect(text).toContain("8 этаж");
    expect(text.toLowerCase()).not.toContain("ремонт");
  });

  it("по-таджикски: слова ноҳия, ошёна, «Алфемо»", async () => {
    const p = await createProperty([]);
    const row = await prisma.property.findUniqueOrThrow({ where: { id: p.id }, select: propertySelect });
    const text = renderPropertyCard(row, "tg", "card");
    expect(text).toContain("2-ҳуҷра");
    expect(text).toContain("8/14 ошёна");
    expect(text).toContain(`ноҳияи ${districtNameTj}`);
    expect(text).toContain("Нишона рядом с цирком");
  });

  it("лимит 1024: очень длинный адрес, ориентир и имя агента не раздувают подпись карточки", async () => {
    const long = "очень длинная улица ".repeat(80);
    const p = await createProperty([], { address: long, landmark: long });
    const row = await prisma.property.findUniqueOrThrow({ where: { id: p.id }, select: propertySelect });
    expect(visibleCaptionLength(renderPropertyCard(row, "ru", "card"))).toBeLessThanOrEqual(1024);
    expect(visibleCaptionLength(renderPropertyCard(row, "tg", "card"))).toBeLessThanOrEqual(1024);
  });
});

describe("кнопки и доставка одной карточки", () => {
  it("с фото: ОДНО сообщение sendPhoto, подпись и кнопки «Открыть» и агент объекта в одном reply_markup; кнопки «Клиенту» нет", async () => {
    const p = await createProperty([photo, photo]);
    expect(await sendStaffPropertyCard("-10077", p.id, "ru", 5, 9, card)).toBe("sent");
    expect(calls).toHaveLength(1);
    expect(calls[0].method).toBe("sendPhoto");
    const rows = markup(calls[0])!.inline_keyboard;
    expect(rows).toHaveLength(2);
    expect(rows[0].map(b => b.text)).toEqual(["🔗 Открыть в CRM"]);
    expect(rows[0][0].url).toBe(`${CRM}/properties/${p.id}`);
    expect(wholeCall(calls[0])).not.toMatch(/t\.me\/share|Клиенту/u);
    expect(rows[1]).toEqual([{ text: "👤 Агент объекта: Умед Рахимов", url: `tg://user?id=${linkedTelegramId}` }]);
    expect(String(field(calls[0], "parse_mode"))).toBe("HTML");
  });

  it("нет фото: красивая текстовая карточка sendMessage с теми же кнопками", async () => {
    const p = await createProperty([]);
    expect(await sendStaffPropertyCard("5000001", p.id, "ru", undefined, undefined, card)).toBe("sent");
    expect(calls[0].method).toBe("sendMessage");
    expect(captionOf(calls[0])).toContain("💰 <b>895");
    expect(markup(calls[0])!.inline_keyboard[0][0].text).toBe("🔗 Открыть в CRM");
  });

  it("агент не привязан к Telegram: кнопки агента нет, имя остаётся в подписи", async () => {
    const other = await prisma.agent.create({ data: { fullName: "Фарҳод Без Телеграма", phone: `+992902${stamp}`, passwordHash: "x", role: "AGENT" } });
    try {
      const p = await createProperty([], { assignedAgentId: other.id });
      await sendStaffPropertyCard("5000001", p.id, "tg", undefined, undefined, card);
      const rows = markup(calls[0])!.inline_keyboard;
      expect(rows).toHaveLength(1);
      expect(rows[0].map(b => b.text)).toEqual(["🔗 Дар CRM кушодан"]);
      expect(captionOf(calls[0])).toContain("Фарҳод Без Телеграма");
    } finally {
      await prisma.property.deleteMany({ where: { assignedAgentId: other.id } });
      await prisma.agent.delete({ where: { id: other.id } });
    }
  });

  it("рубильник ВЫКЛ (variant album): прежний вид, кнопок нет", async () => {
    const p = await createProperty([photo]);
    await sendStaffPropertyCard("5000001", p.id, "ru");
    expect(markup(calls[0])).toBeNull();
    expect(captionOf(calls[0]).split("\n")[0]).toBe("<b>2-комнатная квартира · 82,8 м²</b>");
  });
});

describe("ЖЁСТКОЕ ПРАВИЛО: телефона собственника нет нигде", () => {
  const privateChat = "5000001";
  const groupChat = "-10088";

  it.each([["личка", privateChat], ["группа", groupChat]])("%s: ни номера собственника, ни tel:, ни кнопки звонка в запросе целиком", async (_name, chat) => {
    const p = await createProperty([photo], {
      address: `ул. Рудаки 5, звоните ${OWNER_PHONE}`, landmark: "тел 93 123 45 67 у цирка", ownerContact: `Закрытый ${OWNER_PHONE}`,
      title: `Квартира ${OWNER_PHONE}`,
    });
    await sendStaffPropertyCard(chat, p.id, "ru", undefined, undefined, card);
    const raw = wholeCall(calls[0]);
    expect(raw).not.toContain(OWNER_DIGITS);
    expect(raw.replace(/\D/gu, "")).not.toContain(OWNER_DIGITS);
    expect(raw).not.toMatch(/tel:|Закрытый|Собственник|owner|позвонить|Позвонить/u);
    const rows = markup(calls[0])!.inline_keyboard.flat();
    for (const b of rows) {
      expect(b.url ?? "").not.toMatch(/tel:/u);
      expect(`${b.text}${b.url ?? ""}${b.callback_data ?? ""}`.replace(/\D/gu, "")).not.toContain("93123");
    }
    // Не частичная маска, а полное отсутствие номера.
    expect(captionOf(calls[0]).replace(/tg:\/\/user\?id=\d+/u, "").replace(/ОБ-\d+/u, "")).not.toMatch(/••|\+992|\d{2,3}\s?\d{2}\s?\d{2}\s?\d{2}/u);
    expect(captionOf(calls[0])).toContain("ул. Рудаки 5");
  });

  it("stripPhoneRuns вырезает номера целиком в любой записи и не трогает адрес и суммы", () => {
    for (const phone of ["+992 93 123 45 67", "0931234567", "93-123-45-67", "(93) 123 4567", "+992931234567", "881234567"]) {
      expect(stripPhoneRuns(`звонить ${phone} вечером`).replace(/\D/gu, "")).toBe("");
    }
    expect(stripPhoneRuns("ул. Пулоди 92, кв 5, 5/18 этаж, 82 мкр")).toBe("ул. Пулоди 92, кв 5, 5/18 этаж, 82 мкр");
  });

  it("в карточке нет поля owner: выборка Prisma не берёт ownerContact и продавца", () => {
    expect(Object.keys(propertySelect)).not.toContain("ownerContact");
    expect(Object.keys(propertySelect)).not.toContain("sellerClientId");
  });
});

type Click = { from?: number; chat?: number; type?: "private" | "group" | "supergroup"; messageId?: number };
let clickNo = 0;
const press = (data: string, click: Click = {}) => handlePropertyMoreCallback({
  id: `cb-${stamp}-${clickNo += 1}`, data, from: { id: click.from ?? Number(linkedTelegramId) },
  message: { chat: { id: click.chat ?? Number(linkedTelegramId), type: click.type ?? "private" }, message_id: click.messageId ?? 777 },
});
const sent = () => calls.filter(c => c.method === "sendPhoto" || (c.method === "sendMessage" && captionOf(c).includes("💰")));
const buttonOf = () => {
  const found = calls.flatMap(c => markup(c)?.inline_keyboard.flat() ?? []).filter(b => b.callback_data?.startsWith("shp:"));
  return found.at(-1) ?? null;
};
const answerText = () => calls.filter(c => c.method === "answerCallbackQuery").map(c => field(c, "text"));
const many = async (n: number) => {
  const props = [];
  for (let i = 0; i < n; i += 1) props.push(await createProperty([]));
  return props;
};
const select = (props: Array<{ id: string; status: string }>) => ({ candidates: props.map(p => ({ id: p.id, status: p.status })) });
const privateScope = () => ({ chatId: linkedTelegramId, agentId });

async function withGroup(run: (group: { chatId: string; scope: Parameters<typeof sendStaffPropertySelection>[0] }) => Promise<void>) {
  const chatId = `-1009${stamp}`;
  const registered = await prisma.assistantTelegramGroup.create({ data: { chatId, registeredByAgentId: agentId, contextEnabledAt: new Date() } });
  try {
    const group = { registeredAt: registered.createdAt, contextEnabledAt: registered.contextEnabledAt!, addressed: true };
    await run({ chatId, scope: { chatId, agentId, telegramUserId: linkedTelegramId, threadId: 7, group } });
  } finally {
    await prisma.assistantTelegramGroup.deleteMany({ where: { chatId } });
  }
}

describe("выбор объектов, настройка и рубильник", () => {
  it("find_properties_by_place: берёт id и статус, пропускает объекты из Корзины", () => {
    const sel = propertySelection("find_properties_by_place", {
      items: [
        { id: "7f9d6a1e-3b4c-4d5e-8f60-1a2b3c4d5e6f", status: "AVAILABLE", inTrash: false },
        { id: "8f9d6a1e-3b4c-4d5e-8f60-1a2b3c4d5e6f", status: "AVAILABLE", inTrash: true },
        { code: "ОБ-1" },
      ],
    });
    expect(sel?.candidates.map(c => c.id)).toEqual(["7f9d6a1e-3b4c-4d5e-8f60-1a2b3c4d5e6f"]);
    expect(sel?.capped).toBeUndefined();
  });

  it("число карточек за раз: по умолчанию 2 (и в схеме); своё число человека важнее; рубильник ВЫКЛ читается", async () => {
    // Умолчания колонок проверяем на отдельной строке: общую "singleton" не удаляем.
    const probeId = `cards-defaults-${stamp}`;
    const row = await prisma.settings.create({ data: { id: probeId } });
    await prisma.settings.delete({ where: { id: probeId } });
    expect(row.shabnamPropertyCardsCount).toBe(2);
    expect(row.shabnamPropertyVoiceIntroEnabled).toBe(true);
    await prisma.settings.update({ where: { id: "singleton" }, data: { shabnamPropertyCardsCount: row.shabnamPropertyCardsCount } });
    expect(await propertyCardsMode()).toEqual({ enabled: true, count: 2 });
    await prisma.settings.update({ where: { id: "singleton" }, data: { shabnamPropertyCardsCount: 4 } });
    expect(await propertyCardsMode()).toEqual({ enabled: true, count: 4 });
    expect(explicitPageCount("покажи 3 варианта")).toBe(3);
    expect(explicitPageCount("найди квартиру в центре")).toBeNull();
    await prisma.settings.update({ where: { id: "singleton" }, data: { shabnamPropertyCardsEnabled: false } });
    expect((await propertyCardsMode()).enabled).toBe(false);
  });
});

describe("кнопка «Ещё»: подпись, повторы, срок, права", () => {
  it("личка: подпись «Ещё 2 · осталось 4», потом «Ещё 2», нажатие удаляет прежнюю кнопку; в конце кнопки нет", async () => {
    const props = await many(6);
    expect(await sendStaffPropertySelection(privateScope(), select(props), 2, "ru", { enabled: true, crmBase: CRM })).toBe("handled");
    expect(sent()).toHaveLength(2);
    expect(buttonOf()!.text).toBe("Ещё 2 · осталось 4");
    expect(Buffer.byteLength(buttonOf()!.callback_data!)).toBeLessThanOrEqual(64);
    const first = buttonOf()!.callback_data!;
    calls.length = 0;
    await press(first);
    expect(sent()).toHaveLength(2);
    expect(calls.map(c => c.method)).toContain("deleteMessage");
    expect(buttonOf()!.text).toBe("Ещё 2");
    const second = buttonOf()!.callback_data!;
    calls.length = 0;
    await press(second);
    expect(sent()).toHaveLength(2);
    expect(buttonOf()).toBeNull();
  });

  it("по-таджикски «Боз 2 · боқӣ 3», а когда осталось не больше порции «Боз 1»", async () => {
    await sendStaffPropertySelection(privateScope(), select(await many(5)), 2, "tg", { enabled: true });
    expect(buttonOf()!.text).toBe("Боз 2 · боқӣ 3");
    calls.length = 0;
    await sendStaffPropertySelection(privateScope(), select(await many(3)), 2, "tg", { enabled: true });
    expect(buttonOf()!.text).toBe("Боз 1");
  });

  it("не протухает: через сутки и после перезапуска сервера (состояние в базе) кнопка работает; словесное «ещё» гаснет", async () => {
    await sendStaffPropertySelection(privateScope(), select(await many(4)), 2, "ru", { enabled: true });
    const data = buttonOf()!.callback_data!;
    const old = new Date(Date.now() - 24 * 60 * 60_000);
    await prisma.shabnamPropertyPage.updateMany({ where: { agentId }, data: { createdAt: old, verbalUntil: old } });
    expect(await sendMoreStaffProperties(privateScope(), 2, "ru", { enabled: true })).toBe("missing");
    calls.length = 0;
    vi.resetModules();
    const fresh = await import("../src/telegram/assistantPropertyPages.js");
    await fresh.handlePropertyMoreCallback({ id: `cb-${stamp}-restart`, data, from: { id: Number(linkedTelegramId) },
      message: { chat: { id: Number(linkedTelegramId), type: "private" }, message_id: 1 } });
    expect(sent()).toHaveLength(2);
  });

  it("двойное и одновременное нажатие не шлют карточки дважды; старая кнопка отвечает «уже показала»", async () => {
    await sendStaffPropertySelection(privateScope(), select(await many(6)), 2, "ru", { enabled: true });
    const data = buttonOf()!.callback_data!;
    calls.length = 0;
    await Promise.all([press(data), press(data), press(data)]);
    expect(sent()).toHaveLength(2);
    calls.length = 0;
    await press(data);
    expect(sent()).toHaveLength(0);
    expect(answerText()).toEqual(["Эти уже показала"]);
  });

  it("захват, брошенный перезапуском, через три минуты берётся снова; свежий — «уже отправляю»", async () => {
    await sendStaffPropertySelection(privateScope(), select(await many(4)), 2, "ru", { enabled: true });
    const data = buttonOf()!.callback_data!;
    const id = data.split(":")[2]!;
    await prisma.shabnamPropertyPage.update({ where: { id }, data: { claimedAt: new Date() } });
    calls.length = 0;
    await press(data);
    expect(answerText()).toEqual(["Уже отправляю"]);
    expect(sent()).toHaveLength(0);
    await prisma.shabnamPropertyPage.update({ where: { id }, data: { claimedAt: new Date(Date.now() - 4 * 60_000) } });
    calls.length = 0;
    await press(data);
    expect(sent()).toHaveLength(2);
  });

  it("проданные и удалённые с тех пор не показываются; показать нечего — честная короткая фраза", async () => {
    const props = await many(5);
    await sendStaffPropertySelection(privateScope(), select(props), 2, "ru", { enabled: true });
    const data = buttonOf()!.callback_data!;
    await prisma.property.update({ where: { id: props[2]!.id }, data: { status: "SOLD" } });
    await prisma.property.update({ where: { id: props[3]!.id }, data: { deletedAt: new Date() } });
    calls.length = 0;
    await press(data);
    expect(sent()).toHaveLength(1);
    expect(captionOf(sent()[0]!)).toContain(formatPropertyCode(props[4]!.shortId));

    const gone = await many(3);
    calls.length = 0;
    await sendStaffPropertySelection(privateScope(), select(gone), 2, "ru", { enabled: true });
    const last = buttonOf()!.callback_data!;
    await prisma.property.update({ where: { id: gone[2]!.id }, data: { status: "SOLD" } });
    calls.length = 0;
    await press(last);
    expect(sent()).toHaveLength(0);
    expect(calls.filter(c => c.method === "sendMessage").map(captionOf)).toEqual(["Остальные варианты уже недоступны."]);
    expect(buttonOf()).toBeNull();
  });

  it("личка: чужой Telegram получает только короткий ответ", async () => {
    await sendStaffPropertySelection(privateScope(), select(await many(3)), 2, "ru", { enabled: true });
    const data = buttonOf()!.callback_data!;
    calls.length = 0;
    await press(data, { from: 424242 });
    expect(calls.map(c => c.method)).toEqual(["answerCallbackQuery"]);
    expect(answerText()).toEqual(["Кнопка только для сотрудников"]);
  });

  it("группа команды: кнопка есть и работает у другого привязанного сотрудника, в той же теме, без номера собственника", async () => {
    const colleague = await prisma.agent.create({ data: { fullName: "Коллега", phone: `+992903${stamp}`, passwordHash: "x", role: "AGENT",
      telegramUserId: `61${stamp}1`, telegramChatId: `61${stamp}1` } });
    try {
      await withGroup(async ({ chatId, scope }) => {
        await sendStaffPropertySelection(scope, select(await many(4)), 2, "ru", { enabled: true, crmBase: CRM });
        const data = buttonOf()!.callback_data!;
        expect(buttonOf()!.text).toBe("Ещё 2");
        calls.length = 0;
        await press(data, { from: Number(colleague.telegramUserId), chat: Number(chatId), type: "supergroup" });
        expect(sent()).toHaveLength(2);
        for (const c of calls.filter(x => x.method.startsWith("send"))) {
          expect(String(field(c, "message_thread_id"))).toBe("7");
          expect(wholeCall(c).replace(/\D/gu, "")).not.toContain(OWNER_DIGITS);
          expect(wholeCall(c)).not.toMatch(/tel:|Собственник/u);
        }
      });
    } finally {
      await prisma.agent.delete({ where: { id: colleague.id } });
    }
  });

  it("группа: посторонний, отключённый сотрудник, выключенный контекст, переподключение и группа обсуждения — отказ", async () => {
    const inactive = await prisma.agent.create({ data: { fullName: "Уволен", phone: `+992904${stamp}`, passwordHash: "x", role: "AGENT",
      telegramUserId: `62${stamp}1`, isActive: false } });
    try {
      await withGroup(async ({ chatId, scope }) => {
        await sendStaffPropertySelection(scope, select(await many(4)), 2, "ru", { enabled: true });
        const data = buttonOf()!.callback_data!;
        const click = { chat: Number(chatId), type: "supergroup" as const };
        const refused = async (extra: Click = {}) => {
          calls.length = 0;
          await press(data, { ...click, ...extra });
          expect(calls.map(c => c.method)).toEqual(["answerCallbackQuery"]);
          expect(answerText()).toEqual(["Кнопка только для сотрудников"]);
        };
        await refused({ from: 424242 });
        await refused({ from: Number(inactive.telegramUserId) });
        await refused({ chat: -100999 });
        const { telegramDiscussionGroupId } = await prisma.settings.findUniqueOrThrow({ where: { id: "singleton" } });
        await prisma.settings.update({ where: { id: "singleton" }, data: { telegramDiscussionGroupId: chatId } });
        await refused();
        await prisma.settings.update({ where: { id: "singleton" }, data: { telegramDiscussionGroupId } });
        await prisma.assistantTelegramGroup.update({ where: { chatId }, data: { contextEnabledAt: null } });
        await refused();
        // Память выключили и включили снова: время включения другое, прежняя кнопка не оживает.
        await prisma.assistantTelegramGroup.update({ where: { chatId }, data: { contextEnabledAt: new Date(Date.now() + 500) } });
        await refused();
        await prisma.assistantTelegramGroup.update({ where: { chatId }, data: { contextEnabledAt: new Date(), createdAt: new Date(Date.now() + 1000) } });
        await refused();
      });
    } finally {
      await prisma.agent.delete({ where: { id: inactive.id } });
    }
  });

  it("права перепроверяются на каждую карточку: сотрудника отключили после первой — вторая не уходит", async () => {
    await sendStaffPropertySelection(privateScope(), select(await many(4)), 2, "ru", { enabled: true });
    const data = buttonOf()!.callback_data!;
    calls.length = 0;
    fetchMock.mockImplementation(async (input, init) => {
      const response = respond(String(input), init);
      if (String(input).endsWith("/sendMessage")) await prisma.agent.update({ where: { id: agentId }, data: { isActive: false } });
      return response;
    });
    try {
      await press(data);
      expect(sent()).toHaveLength(1);
    } finally {
      await prisma.agent.update({ where: { id: agentId }, data: { isActive: true } });
    }
  });
});

describe("короткое голосовое перед карточками", () => {
  const voiceOn = (scope: Parameters<typeof sendStaffPropertySelection>[0], props: Array<{ id: string; status: string }>, lang: "ru" | "tg" = "ru") =>
    sendStaffPropertySelection(scope, select(props), 2, lang, { enabled: true, voice: true });

  it("фразы только из шаблона, числа словами, без адресов, цен и номеров", () => {
    expect(propertyVoiceIntroText("ru", 5, 2, false)).toBe("Нашла пять вариантов, показываю два.");
    expect(propertyVoiceIntroText("ru", 2, 2, false)).toBe("Нашла два варианта, показываю.");
    expect(propertyVoiceIntroText("ru", 1, 1, false)).toBe("Нашла один вариант, показываю.");
    expect(propertyVoiceIntroText("ru", 8, 2, true)).toBe("Нашла несколько вариантов, показываю два.");
    expect(propertyVoiceIntroText("tg", 5, 2, false)).toBe("Панҷ вариант ёфтам, дутоашро нишон медиҳам.");
    expect(propertyVoiceIntroText("tg", 1, 1, false)).toBe("Як вариант ёфтам, нишон медиҳам.");
    expect(propertyVoiceMoreText("tg", 2)).toBe("Боз дуто нишон медиҳам.");
    for (const text of [propertyVoiceIntroText("ru", 8, 5, false), propertyVoiceIntroText("tg", 8, 5, false)]) expect(text).not.toMatch(/\d/u);
  });

  it("голос идёт до карточек на языке запроса; без голосовой просьбы его нет", async () => {
    await voiceOn(privateScope(), await many(5), "tg");
    expect(voice).toHaveBeenCalledTimes(1);
    expect(voice.mock.calls[0]).toEqual([linkedTelegramId, "Панҷ вариант ёфтам, дутоашро нишон медиҳам.", undefined, "tg", undefined]);
    expect(voice.mock.invocationCallOrder[0]!).toBeLessThan(fetchMock.mock.invocationCallOrder[0]!);
    voice.mockClear();
    await sendStaffPropertySelection(privateScope(), select(await many(3)), 2, "ru", { enabled: true });
    expect(voice).not.toHaveBeenCalled();
  });

  it("озвучка не удалась или бросила ошибку — карточки приходят", async () => {
    voice.mockRejectedValueOnce(new Error("нет сети"));
    expect(await voiceOn(privateScope(), await many(3))).toBe("handled");
    expect(sent()).toHaveLength(2);
  });

  it("рубильник голоса выключает его везде; «голосом в группе» — только в группе", async () => {
    await prisma.settings.update({ where: { id: "singleton" }, data: { shabnamPropertyVoiceIntroEnabled: false } });
    await voiceOn(privateScope(), await many(3));
    expect(voice).not.toHaveBeenCalled();
    await prisma.settings.update({ where: { id: "singleton" }, data: { shabnamPropertyVoiceIntroEnabled: true, shabnamGroupVoiceEnabled: false } });
    await withGroup(async ({ scope }) => {
      await voiceOn(scope, await many(3));
      expect(voice).not.toHaveBeenCalled();
      expect(sent().length).toBeGreaterThan(0);
    });
    await voiceOn(privateScope(), await many(3));
    expect(voice).toHaveBeenCalledTimes(1);
  });
});

/** Отказ Telegram на N-й по счёту отправке карточки; остальные вызовы проходят. */
function failCard(nth: number, failure: () => Response | never, method = /send(?:Photo|Message)$/u) {
  let cards = 0;
  fetchMock.mockImplementation(async (input, init) => {
    const body = typeof init?.body === "string" ? init.body : String((init?.body as FormData | undefined)?.get("caption") ?? "");
    if (method.test(String(input)) && body.includes("💰") && (cards += 1) === nth) return failure();
    return respond(String(input), init);
  });
}
const refusal = (code: number, description: string) => () => Response.json({ ok: false, error_code: code, description });

describe("Telegram временно не принимает: карточка не теряется", () => {
  const failures: Array<[string, () => Response]> = [
    ["429", refusal(429, "Too Many Requests: retry after 30")],
    ["502", refusal(502, "Bad Gateway")],
    ["страница ошибки шлюза", () => new Response("<html>502</html>", { status: 502 })],
    ["нет связи", () => { throw new TypeError("fetch failed"); }],
  ];
  it.each(failures)("%s на второй карточке: стоп, она и остальные в очереди, кнопка «Ещё» есть", async (_name, failure) => {
    const props = await many(4);
    failCard(2, failure);
    expect(await sendStaffPropertySelection(privateScope(), select(props), 2, "ru", { enabled: true })).toBe("handled");
    expect(sent()).toHaveLength(1);
    expect(buttonOf()!.text).toBe("Ещё 2 · осталось 3");
    const data = buttonOf()!.callback_data!;
    calls.length = 0;
    fetchMock.mockImplementation(async (input, init) => respond(String(input), init));
    await press(data);
    expect(sent().map(c => captionOf(c).includes(formatPropertyCode(props[1]!.shortId)))).toEqual([true, false]);
  });

  /** 429 на N-й карточке и (или) на самой кнопке «Ещё». */
  const refuseAfterPress = (card: number | null) => {
    let cards = 0;
    const tries = { button: 0 };
    fetchMock.mockImplementation(async (input, init) => {
      const body = typeof init?.body === "string" ? init.body : String((init?.body as FormData | undefined)?.get("caption") ?? "");
      const button = body.includes("shp:more:");
      if (button) tries.button += 1;
      if (button || (body.includes("💰") && (cards += 1) === card)) return refusal(429, "Too Many Requests")();
      return respond(String(input), init);
    });
    return tries;
  };

  it.each([
    ["429 на второй карточке и на кнопке", 2, 1],
    ["карточки ушли, а новая кнопка нет", null, 2],
  ])("после нажатия «Ещё», %s: прежняя кнопка не пропадает и дошлёт остаток без повторов", async (_name, failing, delivered) => {
    const props = await many(6);
    await sendStaffPropertySelection(privateScope(), select(props), 2, "ru", { enabled: true });
    const data = buttonOf()!.callback_data!;
    calls.length = 0;
    const tries = refuseAfterPress(failing);
    await press(data);
    expect(sent()).toHaveLength(delivered);
    expect(calls.map(c => c.method)).not.toContain("deleteMessage");
    // Telegram отказал на карточке — новую кнопку даже не пробуем: прежняя остаётся.
    expect(tries.button).toBe(failing === null ? 1 : 0);
    calls.length = 0;
    fetchMock.mockImplementation(async (input, init) => respond(String(input), init));
    await press(data);
    expect(answerText()).toEqual([undefined]);
    expect(captionOf(sent()[0]!)).toContain(formatPropertyCode(props[2 + delivered]!.shortId));
    expect(calls.map(c => c.method)).toContain("deleteMessage");
  });

  it("отказ на первой же карточке после «Ещё»: прежняя кнопка остаётся рабочей, ничего не пропущено", async () => {
    const props = await many(4);
    await sendStaffPropertySelection(privateScope(), select(props), 2, "ru", { enabled: true });
    const data = buttonOf()!.callback_data!;
    calls.length = 0;
    failCard(1, refusal(429, "Too Many Requests"));
    await press(data);
    expect(calls.map(c => c.method)).not.toContain("deleteMessage");
    calls.length = 0;
    fetchMock.mockImplementation(async (input, init) => respond(String(input), init));
    await press(data);
    expect(sent()).toHaveLength(2);
    expect(captionOf(sent()[0]!)).toContain(formatPropertyCode(props[2]!.shortId));
  });

  it("не ушла ни одна: кнопка предлагается; не дошла и кнопка — ответ текстом (fallback)", async () => {
    failCard(1, refusal(429, "Too Many Requests"));
    expect(await sendStaffPropertySelection(privateScope(), select(await many(3)), 2, "ru", { enabled: true })).toBe("handled");
    expect(buttonOf()!.text).toBe("Ещё 2 · осталось 3");
    fetchMock.mockImplementation(async () => refusal(403, "Forbidden")());
    await prisma.shabnamPropertyPage.deleteMany({ where: { agentId } });
    const p = await createProperty([]);
    fetchMock.mockImplementation(async () => { throw new TypeError("fetch failed"); });
    expect(await sendStaffPropertySelection(privateScope(), select([p]), 2, "ru", { enabled: true })).toBe("fallback");
  });

  it("прежний вид (альбом) на 429 по-прежнему unavailable", async () => {
    const p = await createProperty([]);
    fetchMock.mockImplementation(async () => refusal(429, "Too Many Requests")());
    expect(await sendStaffPropertyCard("5000001", p.id, "ru")).toBe("unavailable");
    expect(await sendStaffPropertyCard("5000001", p.id, "ru", undefined, undefined, card)).toBe("retry");
  });
});

describe("кнопка агента, таймаут и тяжёлое фото", () => {
  it.each([["с фото", [`/uploads/${photoName}`]], ["без фото", [] as string[]]])("%s: Telegram отверг tg://user — та же карточка уходит без кнопки агента", async (_name, urls) => {
    const p = await createProperty(urls);
    fetchMock.mockImplementation(async (input, init) => {
      const response = respond(String(input), init);
      return wholeCall(calls.at(-1)!).includes("Агент объекта")
        ? refusal(400, "Bad Request: BUTTON_USER_PRIVACY_RESTRICTED")() : response;
    });
    expect(await sendStaffPropertyCard("5000001", p.id, "ru", undefined, undefined, card)).toBe("sent");
    expect(calls).toHaveLength(2);
    expect(markup(calls[1]!)!.inline_keyboard.flat().map(b => b.text)).toEqual(["🔗 Открыть в CRM"]);
    expect(wholeCall(calls[1]!).replace(/\D/gu, "")).not.toContain(OWNER_DIGITS);
  });

  it("ответа на отправку нет (таймаут): карточка не повторяется, а кнопка «Ещё» всё равно приходит — и с первой порции, и после нажатия", async () => {
    const timeout = () => { throw new DOMException("timeout", "TimeoutError"); };
    const props = await many(6);
    failCard(1, timeout);
    expect(await sendStaffPropertySelection(privateScope(), select(props), 2, "ru", { enabled: true })).toBe("handled");
    expect(buttonOf()!.text).toBe("Ещё 2 · осталось 5");
    const data = buttonOf()!.callback_data!;
    calls.length = 0;
    failCard(1, timeout);
    await press(data);
    expect(buttonOf()!.text).toBe("Ещё 2 · осталось 4");
  });

  it("большое фото уходит уменьшенным, оригинал на диске не меняется", async () => {
    const big = `cards-big-${stamp}.jpg`;
    const file = path.join(uploadsDir, big);
    await sharp({ create: { width: 3200, height: 2400, channels: 3, background: { r: 90, g: 80, b: 70 } } }).jpeg().toFile(file);
    try {
      // Читаем в момент отправки: временную копию код убирает сразу после неё.
      let uploaded: Buffer | null = null;
      fetchMock.mockImplementation(async (input, init) => {
        uploaded = Buffer.from(await ((init!.body as FormData).get("photo") as Blob).arrayBuffer());
        return respond(String(input), init);
      });
      await sendStaffPropertyCard("5000001", (await createProperty([`/uploads/${big}`])).id, "ru", undefined, undefined, card);
      const meta = await sharp(uploaded!).metadata();
      expect([meta.width, meta.height]).toEqual([1600, 1200]);
      expect((await sharp(file).metadata()).width).toBe(3200);
    } finally {
      await unlink(file).catch(() => undefined);
    }
  });
});

describe("оговорка о месте перед карточками: одна фраза, до карточек", () => {
  const phrase = "Рядом только один, остальные в том же районе.";
  const noted = async () => ({ ...select(await many(2)), notice: "one-district" as const });
  const messages = () => calls.filter(c => c.method === "sendMessage" && captionOf(c) === phrase);

  it("текстом — до первой карточки, ровно один раз", async () => {
    expect(await sendStaffPropertySelection(privateScope(), await noted(), 2, "ru", { enabled: true })).toBe("handled");
    expect(messages()).toHaveLength(1);
    expect(calls.indexOf(messages()[0])).toBeLessThan(calls.indexOf(sent()[0]));
  });

  it("на голосовую просьбу та же фраза голосом, без второго текста и без «нашла …»", async () => {
    await sendStaffPropertySelection(privateScope(), await noted(), 2, "ru", { enabled: true, voice: true });
    expect(voice.mock.calls.map(call => call[1])).toEqual([phrase]);
    expect(messages()).toHaveLength(0);
  });

  it("голос не вышел — фраза уходит текстом; рубильник карточек выключен — фразы нет", async () => {
    voice.mockResolvedValueOnce(false);
    await sendStaffPropertySelection(privateScope(), await noted(), 2, "ru", { enabled: true, voice: true });
    expect(messages()).toHaveLength(1);
    calls.length = 0;
    await prisma.shabnamPropertyPage.deleteMany({ where: { agentId } });
    await sendStaffPropertySelection(privateScope(), await noted(), 2, "ru", { enabled: false });
    expect(messages()).toHaveLength(0);
  });
});

describe("поиск по месту: хвост не теряется, лишнее идёт текстом", () => {
  const uuid = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
  const result = (n: number, liveFound = n) => ({
    total: liveFound, searched: { liveFound },
    items: Array.from({ length: n }, (_, i) => ({ id: uuid(i), status: "AVAILABLE", inTrash: false })),
  });

  it("берутся все двадцать, а не восемь; нашлось больше, чем вернули, — список помечен неполным", () => {
    expect(propertySelection("find_properties_by_place", result(20))!.candidates).toHaveLength(20);
    expect(propertySelection("find_properties_by_place", result(20))!.capped).toBeUndefined();
    expect(propertySelection("find_properties_by_place", result(10, 27))!.capped).toBe(true);
    expect(propertySelection("search_properties", result(20).items)!.candidates).toHaveLength(8);
  });

  it("«+» в счётчике и честная строка в конце, когда доискать нечем", async () => {
    const props = await many(3);
    await sendStaffPropertySelection(privateScope(), { ...select(props), capped: true }, 2, "ru", { enabled: true });
    expect(buttonOf()!.text).toBe("Ещё 1 · осталось 1+");
    const data = buttonOf()!.callback_data!;
    calls.length = 0;
    await press(data);
    expect(calls.filter(c => c.method === "sendMessage").map(captionOf).at(-1)).toContain("Это не все варианты");
    expect(buttonOf()).toBeNull();
    calls.length = 0;
    expect(await sendMoreStaffProperties(privateScope(), 2, "ru", { enabled: true })).toBe("partial");
  });
});
