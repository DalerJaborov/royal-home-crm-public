import { describe, expect, it } from "vitest";
import { GROUP_PHONE_ASK_DM, GROUP_PHONE_SENT, asksForPhone, replyHasPhone } from "../src/telegram/assistantGroupPrivacy.js";
import { assistantGroupFixture as fixture } from "./helpers/assistantGroupFixture.js";

/**
 * ПРИВАТНОСТЬ ГРУППЫ (владелец 28.11.2026, поздняя правка): имена клиентов, объекты, цены, статусы — не секрет. Секрет —
 * только номер телефона: в группу никогда, «номер отправила вам в личку» + личка спросившему, если у него есть право.
 * Тест гоняет НАСТОЯЩИЙ адаптер группы (assistantBot.ts) на заглушках Telegram.
 */
const PHONE = "+992 90 123 45 67";
const PHONE_DIGITS = /90[\s-]*123[\s-]*45[\s-]*67/u;
const PHONE_REPLY = `Клиент ПК-000463 Мадина Каримова, номер ${PHONE}. Ведёт Ноза.`;

type Sent = { chatId: string; text: string };
function sentMessages(f: ReturnType<typeof fixture>): Sent[] {
  return [...f.plain.mock.calls, ...f.html.mock.calls, ...f.buttons.mock.calls]
    .map((call) => ({ chatId: String(call[0]), text: String(call[1] ?? "") }));
}

function phoneTurn(f: ReturnType<typeof fixture>, reply = PHONE_REPLY) {
  f.run.mockImplementationOnce(async () => ({ ok: true, reply }));
}

describe("номер из группы — только в личку (28.11.2026)", () => {
  it("спросили номер, право есть: в группе имя есть, номера нет, «отправила в личку»; в личке номер", async () => {
    const f = fixture();
    // Последняя проверка лички (assistantDelivery) открывает номер при ОБОИХ правах — клиента и собственника:
    // по тексту не отличить, чей это номер. Оба права у директора (directorOnly).
    f.setPermissions(["clients.viewPhone", "clients.viewAll", "properties.viewOwners"]);
    phoneTurn(f);
    expect(await f.send("Шабнам, дай номер клиента Мадины")).toBe(true);
    const sent = sentMessages(f);
    const group = sent.filter((m) => m.chatId === "-100").map((m) => m.text).join("\n");
    const dm = sent.filter((m) => m.chatId === "dm-1").map((m) => m.text).join("\n");
    expect(group).toContain("Мадина Каримова");
    expect(group).toContain(GROUP_PHONE_SENT.ru);
    expect(group).not.toMatch(PHONE_DIGITS);
    expect(dm).toMatch(PHONE_DIGITS);
    expect(f.voice).not.toHaveBeenCalled();
    // На этот ход право на номер вернулось, и промт знает, что номер уйдёт в личку.
    const actor = f.run.mock.calls[0]?.[1] as { groupPhoneToDm?: boolean; permissions?: ReadonlySet<string> };
    expect(actor.groupPhoneToDm).toBe(true);
    expect(actor.permissions?.has("clients.viewPhone")).toBe(true);
  });

  it("в личке без права на номера собственников номер закрыт последней проверкой", async () => {
    const f = fixture();
    f.setPermissions(["clients.viewPhone", "clients.viewAll"]);
    phoneTurn(f);
    expect(await f.send("Шабнам, дай номер клиента Мадины")).toBe(true);
    const sent = sentMessages(f);
    expect(sent.map((m) => m.text).join(" ")).not.toMatch(PHONE_DIGITS);
  });

  it("по-таджикски — строка в группе по-таджикски", async () => {
    const f = fixture();
    f.setPermissions(["clients.viewPhone"]);
    phoneTurn(f);
    await f.send("Шабнам, рақами Мадинаро диҳед");
    const group = sentMessages(f).filter((m) => m.chatId === "-100").map((m) => m.text).join("\n");
    expect(group).toContain(GROUP_PHONE_SENT.tg);
    expect(group).not.toMatch(PHONE_DIGITS);
  });

  it("лички нет — «напишите мне в личку», номера в группе ноль", async () => {
    const f = fixture();
    f.setPermissions(["clients.viewPhone"]);
    f.setPrivateChat(null);
    phoneTurn(f);
    await f.send("Шабнам, телефон Мадины какой?");
    const sent = sentMessages(f);
    expect(sent.every((m) => m.chatId === "-100")).toBe(true);
    const group = sent.map((m) => m.text).join("\n");
    expect(group).toContain(GROUP_PHONE_ASK_DM.ru);
    expect(group).not.toMatch(PHONE_DIGITS);
  });

  it("личка не дошла (Telegram отказал) — тоже «напишите в личку», номера в группе ноль", async () => {
    const f = fixture();
    f.setPermissions(["clients.viewPhone"]);
    phoneTurn(f);
    f.html.mockImplementation(async (chatId: unknown) => {
      if (String(chatId) === "dm-1") throw new Error("Forbidden: bot was blocked by the user");
      return {};
    });
    f.plain.mockImplementation(async (chatId: unknown) => {
      if (String(chatId) === "dm-1") throw new Error("Forbidden: bot was blocked by the user");
      return {};
    });
    await f.send("Шабнам, дай номер Мадины");
    const group = sentMessages(f).filter((m) => m.chatId === "-100").map((m) => m.text).join("\n");
    expect(group).toContain(GROUP_PHONE_ASK_DM.ru);
    expect(group).not.toMatch(PHONE_DIGITS);
  });

  it("права на номер нет — право не возвращается, в личку ничего, номер в группе под маской", async () => {
    const f = fixture();
    phoneTurn(f);
    await f.send("Шабнам, дай номер клиента Мадины");
    const actor = f.run.mock.calls[0]?.[1] as { groupPhoneToDm?: boolean; permissions?: ReadonlySet<string> };
    expect(actor.groupPhoneToDm).toBeUndefined();
    expect(actor.permissions?.has("clients.viewPhone") ?? false).toBe(false);
    const sent = sentMessages(f);
    expect(sent.some((m) => m.chatId === "dm-1")).toBe(false);
    expect(sent.map((m) => m.text).join("\n")).not.toMatch(PHONE_DIGITS);
  });

  it("имена, объекты, статусы без номера — в группу, в личку ничего", async () => {
    const f = fixture();
    f.setPermissions(["clients.viewPhone", "clients.viewAll"]);
    phoneTurn(f, "Мадина Каримова смотрела ОБ-120 вчера, статус «думает», ведёт Ноза.");
    await f.send("Шабнам, что с клиенткой Мадиной?");
    const sent = sentMessages(f);
    expect(sent.some((m) => m.chatId === "-100" && m.text.includes("Мадина Каримова"))).toBe(true);
    expect(sent.some((m) => m.chatId === "dm-1")).toBe(false);
    // Номер не спрашивали — право на номер в группе не возвращается.
    const actor = f.run.mock.calls[0]?.[1] as { permissions?: ReadonlySet<string> };
    expect(actor.permissions?.has("clients.viewPhone") ?? false).toBe(false);
  });

  it("ложное «ответила вам в личку» (в личку ничего не ушло) заменяется на «Спросите меня в личке»", async () => {
    const f = fixture();
    f.setPermissions(["clients.viewPhone", "clients.viewAll"]);
    phoneTurn(f, "Про клиентов лучше в личке. Ответила вам в личку.");
    await f.send("Шабнам, расскажи про клиентку Мадину");
    const sent = sentMessages(f);
    const group = sent.filter((m) => m.chatId === "-100").map((m) => m.text).join("\n");
    expect(group).toContain("Спросите меня в личке");
    expect(group).not.toMatch(/Ответила вам в личку/);
    expect(sent.some((m) => m.chatId === "dm-1")).toBe(false);
  });

  it("настоящая отправка номера в личку честную строку «отправила» не трогает", async () => {
    const f = fixture();
    f.setPermissions(["clients.viewPhone", "clients.viewAll", "properties.viewOwners"]);
    phoneTurn(f);
    await f.send("Шабнам, дай номер клиента Мадины");
    const group = sentMessages(f).filter((m) => m.chatId === "-100").map((m) => m.text).join("\n");
    expect(group).toContain(GROUP_PHONE_SENT.ru);
  });

  it("рубильник ВЫКЛ — прежнее: номер под маской, в личку ничего", async () => {
    const f = fixture();
    f.setSwitch("shabnamGroupPrivacyStrictEnabled", false);
    f.setPermissions(["clients.viewPhone"]);
    phoneTurn(f);
    await f.send("Шабнам, дай номер клиента Мадины");
    const sent = sentMessages(f);
    expect(sent.some((m) => m.chatId === "dm-1")).toBe(false);
    expect(sent.map((m) => m.text).join("\n")).not.toMatch(PHONE_DIGITS);
    expect(sent.map((m) => m.text).join("\n")).not.toContain(GROUP_PHONE_SENT.ru);
  });
});

describe("распознавание просьбы о номере", () => {
  it.each(["дай номер клиента", "какой телефон у Мадины", "контакт собственника ОБ-12", "рақами Мадинаро диҳед", "телефонашро фиристед"])("«%s» — просьба о номере", (text) => {
    expect(asksForPhone(text)).toBe(true);
  });
  it.each(["номер объекта ОБ-12 какой", "найди трёшку в Сино", "номер квартиры 45", "рақами хона чанд аст"])("«%s» — не о телефоне", (text) => {
    expect(asksForPhone(text)).toBe(false);
  });
  it("номер в ответе видит та же маска, что и группа", () => {
    expect(replyHasPhone(`Звоните ${PHONE}`)).toBe(true);
    expect(replyHasPhone("Цена 950 000 сомони, 12 817 за метр")).toBe(false);
  });
});

describe("«спросили номер?» — только по словам самого человека (ревью 28.11.2026)", () => {
  it("слово «телефон» в беседе выше не открывает номера: права нет, в личку ничего", async () => {
    const f = fixture();
    f.setPermissions(["clients.viewPhone", "clients.viewAll"]);
    f.setContext(true);
    f.conversationBlock.mockResolvedValue("\n<беседа>Умед: я ей позвоню по телефону вечером</беседа>");
    phoneTurn(f, "Мадину ведёт Умед.");
    await f.send("Шабнам, кто ведёт Мадину?");
    expect(JSON.stringify(f.run.mock.calls[0]?.[0])).toContain("позвоню по телефону");
    const actor = f.run.mock.calls[0]?.[1] as { groupPhoneToDm?: boolean; permissions?: ReadonlySet<string> };
    expect(actor.groupPhoneToDm).toBeFalsy();
    expect(actor.permissions?.has("clients.viewPhone")).toBeFalsy();
    expect(sentMessages(f).some((m) => m.chatId === "dm-1")).toBe(false);
  });
});
