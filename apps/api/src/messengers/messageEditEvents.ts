/**
 * ПРАВКА СООБЩЕНИЯ КЛИЕНТОМ — РАЗБОР ВЕБХУКОВ META (24.12.2026). Только чтение тела, без базы.
 *
 * Формы событий — по документации Meta (проверено 24.12.2026):
 *  - Messenger, поле подписки `message_edits`: entry[].messaging[] = { sender.id, recipient.id, timestamp,
 *    message_edit: { mid, text, num_edit } } (developers.facebook.com/docs/messenger-platform/reference/webhook-events/message-edits);
 *  - Instagram, поле подписки `message_edit` (Instagram Messaging changelog, 03.11.2025): та же форма в entry[].messaging[]
 *    (developers.facebook.com/documentation/instagram-platform/webhooks/examples);
 *  - WhatsApp: entry[].changes[].value.messages[] = { type: "edit", from, timestamp, edit: { original_message_id,
 *    message: { type, text: { body } | image: { caption } … } } } — только для WhatsApp Business app (Coexistence), в
 *    течение 15 минут после отправки (developers.facebook.com/documentation/business-messaging/whatsapp/webhooks/reference/messages/edit).
 *    Форма текстовой правки в документации показана только для подписи к картинке — разбираем оба вида.
 *
 * `version` — порядок правок одного сообщения: num_edit у Instagram/Messenger, время события (секунды) у WhatsApp. По нему
 * поздняя доставка старой правки не перетирает новую.
 */
export interface MessageEditEvent {
  channel: "INSTAGRAM" | "FACEBOOK" | "WHATSAPP";
  /** Аккаунт/страница/номер компании, куда писал клиент. */
  accountExternalId: string | null;
  /** Кто правил: IGSID / PSID / номер WhatsApp. */
  senderId: string;
  /** Идентификатор ИСХОДНОГО сообщения — тот же mid, что лёг в переписку. */
  mid: string;
  text: string;
  version: number;
  at: Date;
}

type Obj = Record<string, unknown>;
const obj = (v: unknown): Obj | null => (v && typeof v === "object" && !Array.isArray(v) ? (v as Obj) : null);
const arr = (v: unknown): unknown[] => (Array.isArray(v) ? v : []);
const str = (v: unknown): string | null => (typeof v === "string" && v ? v : null);
const num = (v: unknown): number | null => {
  const n = typeof v === "number" ? v : typeof v === "string" && v.trim() ? Number(v) : NaN;
  return Number.isFinite(n) ? n : null;
};

export function parseMessageEditEvents(body: unknown): MessageEditEvent[] {
  const root = obj(body);
  if (!root) return [];
  const object = str(root.object);
  const out: MessageEditEvent[] = [];
  for (const rawEntry of arr(root.entry)) {
    const entry = obj(rawEntry);
    if (!entry) continue;
    if (object === "instagram" || object === "page") {
      const channel = object === "instagram" ? "INSTAGRAM" : "FACEBOOK";
      const events = [...arr(entry.messaging), ...arr(entry.changes).flatMap((c) => {
        const change = obj(c);
        return change && (change.field === "message_edit" || change.field === "message_edits") ? [change.value] : [];
      })];
      for (const rawEvent of events) {
        const event = obj(rawEvent);
        const edit = obj(event?.message_edit);
        const senderId = str(obj(event?.sender)?.id);
        const mid = str(edit?.mid);
        if (!event || !edit || !senderId || !mid || typeof edit.text !== "string") continue;
        const ts = num(event.timestamp);
        out.push({ channel, accountExternalId: str(obj(event.recipient)?.id) ?? str(entry.id), senderId, mid, text: edit.text,
          version: num(edit.num_edit) ?? (ts ? Math.floor(ts / 1000) : 0), at: ts ? new Date(ts) : new Date() });
      }
    } else if (object === "whatsapp_business_account") {
      for (const rawChange of arr(entry.changes)) {
        const value = obj(obj(rawChange)?.value);
        const phoneId = str(obj(value?.metadata)?.phone_number_id);
        for (const rawMessage of arr(value?.messages)) {
          const message = obj(rawMessage);
          if (!message || message.type !== "edit") continue;
          const edit = obj(message.edit);
          const mid = str(edit?.original_message_id);
          const inner = obj(edit?.message);
          const text = str(obj(inner?.text)?.body) ?? str(obj(inner?.image)?.caption) ?? str(obj(inner?.video)?.caption) ?? str(obj(inner?.document)?.caption);
          const senderId = str(message.from) ?? str(message.from_user_id);
          const ts = num(message.timestamp);
          if (!mid || text === null || !senderId) continue;
          out.push({ channel: "WHATSAPP", accountExternalId: phoneId, senderId, mid, text, version: ts ?? 0, at: ts ? new Date(ts * 1000) : new Date() });
        }
      }
    }
  }
  return out;
}
