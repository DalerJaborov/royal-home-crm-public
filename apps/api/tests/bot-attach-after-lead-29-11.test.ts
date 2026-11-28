import { describe, expect, it } from "vitest";

// ХВОСТЫ РАЗБОРА 70 ПЕРЕПИСОК БЕЗ ОТВЕТА (29.11.2026, после #531).
// Б3: после принятой заявки клиент присылает файлы без слов (фото, видео, документ, голосовое) — бот молчит правильно, но
//     агенту нужна пометка «клиент прислал N файлов (по типам)», одна на серию; стикер и лайк — не файлы, пометки нет.
//     Сторож «клиент ждёт» видит такой ход тем же кодом «по содержанию» (#531) и тем же рубильником окна.
// П2 (окно сторожа Telegram) — в bot-attach-telegram-window-29-11.test.ts: ему нужна база.
// Номеров и текстов клиентов нет.

const { decide, initialOperatorState, markOperatorContentSilence, operatorContentMessage, operatorFilesNote } = await import("../src/ai/operator/decide.js");
const { runOperatorTurn, serializeOperatorState } = await import("../src/ai/operator/index.js");
const { customerFileCounts } = await import("../src/lib/customerDmAgentTurn.js");
import type { OperatorContext, OperatorFileCounts, OperatorState, Understanding } from "../src/ai/operator/types.js";


const u = (over: Partial<Understanding> = {}): Understanding => ({
  source: "model", role: null, question: "none", aboutThisProperty: false, details: {}, hasDetails: false, phone: null,
  callback: { when: null, textOnly: false, noCall: false }, language: "tg", languageHint: null, greeting: null, greetingOnly: false,
  ackOnly: false, thanksOnly: false, adOpener: false, bargain: false, rude: false, botQuestion: false, offTopic: false, complaint: false,
  job: { asked: null, openKey: null }, attachments: { voice: "none", ownPost: false, foreignPost: false, media: false }, hasText: true,
  outsidePlace: null, quote: "", ...over,
});
const filesTurn = (files: OperatorFileCounts, media = !!(files.image || files.video)) =>
  u({ hasText: false, quote: "", attachments: { voice: "none", ownPost: false, foreignPost: false, media, files } });
const ctx = (over: Partial<OperatorContext> = {}): OperatorContext => ({
  channel: "WHATSAPP", phoneKnown: true, leadExists: true, leadPending: false, cardAgentActive: true,
  noAgentWhen: { ru: "завтра с 09:30", tg: "пагоҳ аз соати 09:30" }, recruiterPath: false, ad: { topic: null, propertyId: null }, focus: null,
  callbackWhen: { ru: "в ближайшее время", tg: "ба зудӣ" }, maxPhoneAsks: 2, vacancies: { open: [], contactPhone: "+992 00 000 00 01" },
  brandName: "Royal Home", officePhone: "+992 00 000 00 02", sellerCommissionPercent: 2, outOfArea: false, ...over,
});
/** Заявка принята, бот уже ответил продавцу на первое фото («получил») и сказал «заявка у агента»: дальше файлы идут молча. */
function afterLead(): OperatorState {
  const s = initialOperatorState();
  s.role = "seller"; s.step = "done"; s.leadAccepted = true; s.language = "tg";
  s.spoken = { lead_reminder: 1, note_added: 1, question_noted: 1, photo_ack: 1 };
  s.flags = { ...s.flags, lastAck: true, leadHere: true };
  return s;
}
function settle(turn: Understanding, c: OperatorContext) {
  const d = decide(structuredClone(afterLead()), turn, c);
  markOperatorContentSilence(d, turn, c);
  return d;
}
const notes = (d: ReturnType<typeof settle>) => d.actions.filter((a): a is Extract<typeof a, { type: "append_note" }> => a.type === "append_note");

describe("Б3: файлы без слов после заявки — пометка агенту «клиент прислал N файлов», одна на серию", () => {
  it("фото и видео: число и типы в пометке, код «по содержанию», клиенту ничего", () => {
    const d = settle(filesTurn({ image: 3, video: 1 }), ctx({ recentTurn: false }));
    expect(d.steps).toEqual([]);
    expect(d.contentSilence).toBe(true);
    expect(notes(d).map((a) => a.note)).toEqual(["Клиент прислал 4 файла (фото: 3, видео: 1), бот не ответил: посмотрите переписку"]);
  });

  it("серия: следующие файлы в пределах серии — тот же код, но второй пометки нет", () => {
    const first = settle(filesTurn({ image: 1 }), ctx({ recentTurn: false }));
    const next = settle(filesTurn({ image: 1 }), ctx({ recentTurn: true }));
    expect(notes(first)).toHaveLength(1);
    expect(next.contentSilence).toBe(true);
    expect(notes(next)).toHaveLength(0);
  });

  it("документ и голосовое без слов — тоже ход по делу (раньше их не видел никто: «вложение» значило только фото и видео)", () => {
    const doc = filesTurn({ document: 2 });
    expect(operatorContentMessage(doc)).toBe(true);
    const d = settle(doc, ctx({ recentTurn: false }));
    expect(d.contentSilence).toBe(true);
    expect(notes(d)[0]?.note).toBe("Клиент прислал 2 файла (документов: 2), бот не ответил: посмотрите переписку");
    expect(operatorFilesNote({ audio: 1 })).toBe("Клиент прислал 1 файл (голосовых: 1)");
  });

  it("стикер, лайк, ссылка, чужой пост — не файлы: пометки нет, тишина намеренная", () => {
    // Стикер и лайк Messenger отсеяны ещё на входе (messengers/meta.ts) и до счёта не доходят; ссылки, посты, исчезающие — не типы файлов.
    expect(customerFileCounts([["link", "share", "foreign_share", "own_share_unlinked", "ephemeral", "unknown"]])).toEqual({});
    const like = u({ reaction: true, hasText: false, quote: "👍" });
    expect(operatorContentMessage(like)).toBe(false);
    const noFiles = settle(filesTurn({}, false), ctx());
    expect(noFiles.contentSilence).toBeUndefined();
    expect(notes(noFiles)).toHaveLength(0);
    const foreign = u({ hasText: false, quote: "", attachments: { voice: "none", ownPost: false, foreignPost: true, media: false, files: { image: 1 } } });
    expect(operatorContentMessage(foreign)).toBe(false);
    expect(operatorContentMessage(u({ reaction: true, hasText: false, quote: "👍", attachments: { voice: "none", ownPost: false, foreignPost: false, media: false, files: { image: 1 } } }))).toBe(false);
  });

  it("счёт: этот ход плюс отложенные до него в пачке, только четыре типа", () => {
    expect(customerFileCounts([["image", "image", "video"], ["image"], ["audio", "document", "link"], []]))
      .toEqual({ image: 3, video: 1, audio: 1, document: 1 });
  });

  it("склонение: 1 файл, 2 файла, 5 файлов, 11 файлов, 21 файл, 22 файла", () => {
    const word = (n: number) => operatorFilesNote({ image: n }).replace(/^Клиент прислал \d+ (\S+) .*$/u, "$1");
    expect([1, 2, 5, 11, 12, 21, 22, 25].map(word)).toEqual(["файл", "файла", "файлов", "файлов", "файлов", "файл", "файла", "файлов"]);
    expect(operatorFilesNote(undefined)).toBe("Клиент прислал вложение без слов");
  });

  it("весь ход оператора (без модели): файлы без слов после заявки доходят до результата — тишина, contentSilence, пометка с числом", async () => {
    const now = new Date();
    const result = await runOperatorTurn({ storedState: serializeOperatorState(afterLead(), now), now, ctx: ctx(),
      input: { current: "", recent: [{ role: "assistant", text: "Дархостатон назди агент аст." }],
        attachments: { voice: "none", ownPost: false, foreignPost: false, media: true, files: { image: 5, video: 2 } } } });
    expect(result.text).toBeNull();
    expect(result.contentSilence).toBe(true);
    expect(result.actions).toContainEqual(expect.objectContaining({ type: "append_note", note: expect.stringContaining("7 файлов (фото: 5, видео: 2)") }));
  });
});
