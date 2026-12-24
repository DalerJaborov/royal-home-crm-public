import { describe, expect, it } from "vitest";
import { parseMessageEditEvents } from "../src/messengers/messageEditEvents.js";
import { sameClientText } from "../src/lib/messageEdits.js";
import { whatsappServiceEventReason } from "../src/messengers/meta.js";

/**
 * ПРАВКА СООБЩЕНИЯ КЛИЕНТОМ — разбор вебхуков Meta (24.12.2026). Формы — из документации Meta (Messenger message_edits,
 * Instagram message_edit, WhatsApp messages type "edit"). Номера вымышленные (код «00»).
 */
describe("разбор правок из вебхуков Meta", () => {
  it("Instagram: messaging[].message_edit — mid, текст, номер правки, кто и куда", () => {
    const events = parseMessageEditEvents({
      object: "instagram",
      entry: [{ id: "ig-acc-1", time: 1766563200000, messaging: [{
        sender: { id: "igsid-client-1" }, recipient: { id: "ig-acc-1" }, timestamp: 1766563200123,
        message_edit: { mid: "aWdfZAG1-mid-1", text: "мой номер +992 00 123 4567", num_edit: 1 },
      }] }],
    });
    expect(events).toEqual([{ channel: "INSTAGRAM", accountExternalId: "ig-acc-1", senderId: "igsid-client-1", mid: "aWdfZAG1-mid-1",
      text: "мой номер +992 00 123 4567", version: 1, at: new Date(1766563200123) }]);
  });

  it("Messenger: object page — канал FACEBOOK, num_edit как версия", () => {
    const [event] = parseMessageEditEvents({ object: "page", entry: [{ id: "page-1", messaging: [{
      sender: { id: "psid-1" }, recipient: { id: "page-1" }, timestamp: 1766563200000,
      message_edit: { mid: "m_abc", text: "исправил", num_edit: 3 } }] }] });
    expect(event).toMatchObject({ channel: "FACEBOOK", senderId: "psid-1", mid: "m_abc", text: "исправил", version: 3 });
  });

  it("WhatsApp: type edit — original_message_id, текст или подпись, время как версия", () => {
    const events = parseMessageEditEvents({ object: "whatsapp_business_account", entry: [{ id: "waba-1", changes: [{ field: "messages", value: {
      messaging_product: "whatsapp", metadata: { phone_number_id: "pn-1" },
      messages: [
        { from: "99200000001", id: "wamid.new1", timestamp: "1766563300", type: "edit",
          edit: { original_message_id: "wamid.orig1", message: { type: "text", text: { body: "+992 00 765 4321" } } } },
        { from: "99200000001", id: "wamid.new2", timestamp: "1766563400", type: "edit",
          edit: { original_message_id: "wamid.orig2", message: { type: "image", image: { caption: "фото кухни" } } } },
        { from: "99200000001", id: "wamid.plain", timestamp: "1766563500", type: "text", text: { body: "обычное" } },
      ] } }] }] });
    expect(events).toHaveLength(2);
    expect(events[0]).toMatchObject({ channel: "WHATSAPP", accountExternalId: "pn-1", senderId: "99200000001", mid: "wamid.orig1",
      text: "+992 00 765 4321", version: 1766563300 });
    expect(events[1]).toMatchObject({ mid: "wamid.orig2", text: "фото кухни" });
  });

  it("обычные сообщения, эхо, мусор — не правки", () => {
    expect(parseMessageEditEvents(null)).toEqual([]);
    expect(parseMessageEditEvents({ object: "instagram", entry: [{ messaging: [{ sender: { id: "x" }, message: { mid: "m", text: "привет" } }] }] })).toEqual([]);
    expect(parseMessageEditEvents({ object: "instagram", entry: [{ messaging: [{ sender: { id: "x" }, message_edit: { text: "без mid" } }] }] })).toEqual([]);
    expect(parseMessageEditEvents({ object: "page", entry: "не массив" })).toEqual([]);
  });

  it("правка WhatsApp — служебное событие: бот на неё не отвечает как на новую реплику", () => {
    expect(whatsappServiceEventReason({ from: "99200000001", type: "edit" } as never)).toBe("клиент исправил сообщение");
  });
});

describe("тот же ли текст лежит в CRM", () => {
  it("маска «*» на месте цифры — тот же текст", () => {
    expect(sameClientText("звоните +992*****4567", "звоните +992001234567")).toBe(true);
  });
  it("склеенная реплика кончается этим текстом — тот же", () => {
    expect(sameClientText("здравствуйте\nмой номер 001234567", "мой номер 001234567")).toBe(true);
  });
  it("не хватало цифры, клиент дописал — другой текст", () => {
    expect(sameClientText("+992 00 123 456", "+992 00 123 4567")).toBe(false);
  });
  it("эмодзи не ломают сравнение", () => {
    expect(sameClientText("спасибо 🙏", "спасибо 🙏")).toBe(true);
    expect(sameClientText("спасибо 🙏", "спасибо 🙂")).toBe(false);
  });
});
