import { describe, expect, it } from "vitest";
import {
  bareAudioQuestion, emojiChitChat, emojiOnly, isBareAudioFile, isCancelOnly, isShortAnimation, reactionFor, rememberBareAudio,
  resetPrivateHumanForTests, takeBareAudio,
} from "../src/telegram/assistantPrivateHuman.js";
import { humanizeAssistantText } from "../src/telegram/assistantHumanText.js";
import { sanitizeLiveReply } from "../src/telegram/assistantGroupLive.js";
import { isDeleteSentRequest } from "../src/telegram/assistantChatCommands.js";
import { isBareDeletionRefusal } from "../src/ai/assistant/deletionRefusal.js";
import { incomingClip } from "../src/telegram/staffClip.js";
import { handleCelebrationSticker, stickerTeachRequest, stickerTeachWindowOpen } from "../src/lib/shabnamRoles/stickers.js";
import type { TelegramIncomingMessage } from "../src/telegram/api.js";

// Переписка владельца с Шабнам 29.11.2026, 19:12–19:21: каждое сообщение воспроизведено, ожидается человеческое поведение.

const msg = (extra: Partial<TelegramIncomingMessage>): TelegramIncomingMessage =>
  ({ message_id: 10, chat: { id: 555, type: "private" }, from: { id: 555 }, date: 1, ...extra }) as TelegramIncomingMessage;

describe("1) стикер в личку — не «запомнила для поздравлений»", () => {
  it("без просьбы словами стикер не добавляется (окна нет)", async () => {
    expect(stickerTeachWindowOpen("agent-x")).toBe(false);
    expect(await handleCelebrationSticker(msg({ sticker: { file_id: "s1", emoji: "😂" } }), { id: "agent-x" })).toBe(false);
  });
  it("просьба словами открывает окно; отрицание — нет", () => {
    expect(stickerTeachRequest("добавь этот стикер в поздравления")).toBe(true);
    expect(stickerTeachRequest("стикер для поздравлений")).toBe(true);
    expect(stickerTeachRequest("убери этот стикер из поздравлений")).toBe(true);
    expect(stickerTeachRequest("удали стикер")).toBe(false);
    expect(stickerTeachRequest("ин стикерро ба табрикҳо илова кун")).toBe(true);
    expect(stickerTeachRequest("не надо добавлять стикер")).toBe(false);
    expect(stickerTeachRequest("какой смешной стикер")).toBe(false);
  });
  it("на стикер — реакция по его смыслу", () => {
    expect(reactionFor("😂", 1)).toMatch(/🤣|😁/u);
    expect(reactionFor("🔥", 1)).toBe("🔥");
    expect(reactionFor("❤️", 2)).toBe("❤");
  });
});

describe("2) гифка — не «ролик объекта»", () => {
  it("animation распознаётся по типу, даже если рядом document video/mp4", () => {
    expect(isShortAnimation(msg({ animation: { file_id: "g", duration: 3 }, document: { file_id: "g", mime_type: "video/mp4" } as never }))).toBe(true);
    expect(isShortAnimation(msg({ video: { file_id: "v" } as never }))).toBe(false);
    // Ролик без звука Telegram тоже присылает как animation: длинный или большой — это ролик.
    expect(isShortAnimation(msg({ animation: { file_id: "r", duration: 25 } }))).toBe(false);
    expect(isShortAnimation(msg({ animation: { file_id: "r", file_size: 9_000_000 } }))).toBe(false);
  });
});

describe("3) mp3 звонка — не черновик объекта", () => {
  it("аудиофайл без слов — запись, спрашиваем, что сделать", () => {
    const audio = msg({ audio: { file_id: "a", file_name: "call-178-fragment-78-105.mp3" } });
    expect(isBareAudioFile(audio)).toBe(true);
    expect(isBareAudioFile(msg({ audio: { file_id: "a" }, caption: "разбери звонок" }))).toBe(false);
    expect(bareAudioQuestion("ru", "call-178-fragment-78-105.mp3")).toContain("Что с ней сделать");
  });
  it("следующие слова становятся подписью записи; «не надо» — запись забыта", () => {
    resetPrivateHumanForTests();
    const audio = msg({ audio: { file_id: "a" } });
    rememberBareAudio("agent-y", audio, 1_000);
    expect(takeBareAudio("agent-y", "расшифруй", 2_000)).toEqual({ msg: audio });
    rememberBareAudio("agent-y", audio, 1_000);
    expect(takeBareAudio("agent-y", "не надо", 2_000)).toEqual({ cancelled: true });
    rememberBareAudio("agent-y", audio, 1_000);
    expect(takeBareAudio("agent-y", "расшифруй", 1_000 + 16 * 60_000)).toBeNull();
    // Не про запись — запись забыта, текст идёт обычным путём (ревью 29.11.2026).
    for (const other of ["👍", "покажи клиентов", "Шабнам, забудь про меня"]) {
      rememberBareAudio("agent-y", audio, 1_000);
      expect(takeBareAudio("agent-y", other, 2_000)).toBeNull();
      expect(takeBareAudio("agent-y", "расшифруй", 2_000)).toBeNull();
    }
    rememberBareAudio("agent-y", audio, 1_000);
    expect(takeBareAudio("agent-y", "занги клиентро таҳлил кун", 2_000)).toEqual({ msg: audio });
    // Похожие слова, но не про запись — не подпись к ней (ревью 29.11.2026).
    for (const other of ["кто звонил по объекту 178?", "запиши Нозе задачу позвонить"]) {
      rememberBareAudio("agent-y", audio, 1_000);
      expect(takeBareAudio("agent-y", other, 2_000)).toBeNull();
    }
  });
});

describe("4) тон: без дежурного позитива и напоминаний про работу", () => {
  it("смайлик — реакция, а 👍 может быть согласием и идёт дальше", () => {
    expect(emojiOnly("😂😂")).toBe(true);
    expect(emojiChitChat("😂")).toBe(true);
    expect(emojiChitChat("👍")).toBe(false);
    expect(emojiChitChat("ок 😂")).toBe(false);
  });
  it("хвосты «обращайтесь», «всегда на связи», «продуктивной работы» срезаются", () => {
    expect(humanizeAssistantText("Готово, цену поменяла. Если появится реальная задача, обращайтесь, всегда на связи")).toBe("Готово, цену поменяла.");
    expect(humanizeAssistantText("Отправила урок. Хорошего вам дня и успехов в делах.")).toBe("Отправила урок.");
    expect(humanizeAssistantText("Сделала. Отличного настроения и продуктивной работы!")).toBe("Сделала.");
    expect(humanizeAssistantText("Спасибо за позитив! Ролик уже у монтажёра.")).toBe("Ролик уже у монтажёра.");
    // Только целое последнее предложение и не в цитате (ревью 29.11.2026).
    expect(humanizeAssistantText("Клиент просил: обращайтесь в любое время к агенту Нозе.")).toBe("Клиент просил: обращайтесь в любое время к агенту Нозе.");
    expect(humanizeAssistantText("Поздравляю с первой сделкой, успехов в делах")).toBe("Поздравляю с первой сделкой, успехов в делах");
    // Контакты и призыв в объявлении — не трогаем; черновик из нескольких абзацев — тоже.
    expect(humanizeAssistantText("Квартира в центре. Обращайтесь: 900000000")).toBe("Квартира в центре. Обращайтесь: 900000000");
    expect(humanizeAssistantText("Пост: Продаётся дом. Обращайтесь в любое время.")).toBe("Пост: Продаётся дом. Обращайтесь в любое время.");
    // Последний короткий абзац чистится и в тексте из нескольких абзацев (третье ревью 29.11.2026).
    expect(humanizeAssistantText("Двушка в Сино.\n\nЦена хорошая. Хорошего дня!")).toBe("Двушка в Сино.\n\nЦена хорошая.");
    expect(humanizeAssistantText("Сделала.\n\nХорошего дня!")).toBe("Сделала.");
    // Черновик, текст клиенту, поздравление — не чистим.
    expect(humanizeAssistantText("Текст клиенту: Здравствуйте, Ноза! Показ завтра в 15:00. Хорошего дня!")).toMatch(/Показ завтра в 15:00. Хорошего дня[.!]$/u);
    expect(humanizeAssistantText("Поздравляю команду с рекордом! Отличного настроения и продуктивной работы!")).toMatch(/Отличного настроения и продуктивной работы[.!]$/u);
    // Смайлик перед хвостом и ответ из одних дежурных фраз.
    expect(humanizeAssistantText("Сделала. 😄 Хорошего дня и продуктивной работы!")).toBe("Сделала.");
    expect(humanizeAssistantText("Поняла, пошутили! Если появится реальная задача, обращайтесь.")).toBe("😁");
    // В группе вычищенный ответ — молчание, а не одинокий «😁»; одно «Отлично!» — по-прежнему реплика.
    expect(sanitizeLiveReply("Поняла, пошутили! Если появится реальная задача, обращайтесь.")).toBeNull();
    expect(sanitizeLiveReply("Отлично!")).toBe("Отлично!");
  });
});

describe("5) «удали не надо» — отмена, а не вопрос «что удалить»", () => {
  it("короткое отрицание — отмена", () => {
    // Отказ от удаления — одна дверь #556 (ai/assistant/deletionRefusal.ts).
    expect(isBareDeletionRefusal("удали не надо")).toBe(true);
    expect(isBareDeletionRefusal("не удаляй")).toBe(true);
    expect(isCancelOnly("не надо")).toBe(true);
    expect(isCancelOnly("лозим нест")).toBe(true);
    expect(isCancelOnly("накун")).toBe(true);
    expect(isCancelOnly("бекор")).toBe(true);
    expect(isCancelOnly("не надо удалять клиента, а поменяй цену на ОБ-12")).toBe(false);
    expect(isBareDeletionRefusal("не надо удалять клиента, а поменяй цену на ОБ-12")).toBe(false);
  });
  it("«удали сообщения не надо» не стирает переписку", () => {
    expect(isDeleteSentRequest("удали сообщения")).toBe(true);
    expect(isDeleteSentRequest("удали сообщения не надо")).toBe(false);
    expect(isDeleteSentRequest("не удаляй сообщения")).toBe(false);
    // Просьба с «не нужно» внутри — всё ещё просьба (ревью 29.11.2026).
    expect(isDeleteSentRequest("удали последнее сообщение, оно не нужно")).toBe(true);
    expect(isDeleteSentRequest("не надо, удали сообщения")).toBe(true);
    expect(isDeleteSentRequest("удали сообщение которое не надо")).toBe(true);
    expect(isDeleteSentRequest("сообщение удали, не надо")).toBe(true);
  });
});

describe("находки соседнего чата: гифка во всех путях «ролика»", () => {
  it("гифка (animation + document video/mp4) — не ролик ни для мастера ролика, ни для пустого видео", async () => {
    const { bareVideoReason } = await import("../src/telegram/bareVideoReply.js");
    const gif = msg({ animation: { file_id: "g" }, document: { file_id: "g", mime_type: "video/mp4", file_name: "giphy.mp4" } as never });
    expect(bareVideoReason(gif)).toBeNull();
    expect(incomingClip(gif)).toBeNull();
    // Длинная animation (ролик без звука) — это ролик и для staffClip.
    const silentClip = msg({ animation: { file_id: "r", duration: 40 }, document: { file_id: "r", mime_type: "video/mp4", file_name: "clip.mp4" } as never });
    expect(incomingClip(silentClip)?.fileId).toBe("r");
  });
});
