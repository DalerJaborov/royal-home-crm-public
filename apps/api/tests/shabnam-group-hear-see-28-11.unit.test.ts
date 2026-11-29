import { describe, expect, it } from "vitest";
import { liveMediaLabel, pickLivePhoto } from "../src/telegram/assistantGroupSenses.js";
import { assistantGroupFixture as fixture } from "./helpers/assistantGroupFixture.js";

/**
 * ЭТАП 2: ШАБНАМ СЛЫШИТ И ВИДИТ ВСЁ В ГРУППЕ (владелец 28.11.2026, рубильник shabnamGroupHearSeeEnabled).
 * telegram/assistantGroupSenses.ts + места вызова в telegram/assistantBot.ts.
 */
describe("разбор сообщения", () => {
  it("фото для живого решения — самое крупное до 1280 px и 1,5 МБ", () => {
    const sizes = [
      { file_id: "s", width: 90, height: 60, file_size: 2_000 },
      { file_id: "m", width: 800, height: 600, file_size: 90_000 },
      { file_id: "l", width: 1280, height: 960, file_size: 300_000 },
      { file_id: "xl", width: 2560, height: 1920, file_size: 1_200_000 },
    ];
    expect(pickLivePhoto(sizes)?.file_id).toBe("l");
    expect(pickLivePhoto([{ file_id: "huge", width: 1000, height: 800, file_size: 5_000_000 }])).toBeNull();
    expect(pickLivePhoto(undefined)).toBeNull();
  });

  it("метка вместо текста: фото, видео с длительностью, файл", () => {
    expect(liveMediaLabel({ chat: { id: 1, type: "group" }, message_id: 1, photo: [{ file_id: "p" }] } as never)).toBe("[фото]");
    expect(liveMediaLabel({ chat: { id: 1, type: "group" }, message_id: 1, video: { file_id: "v", duration: 94 } } as never)).toBe("[видео 1:34]");
    expect(liveMediaLabel({ chat: { id: 1, type: "group" }, message_id: 1, video_note: { file_id: "v", duration: 7 } } as never)).toBe("[видео 0:07]");
  });
});

describe("адаптер группы", () => {
  it("фото с подписью без имени — живое решение слышит подпись и видит картинку", async () => {
    const f = fixture();
    expect(await f.send("", { text: undefined, caption: "Смотрите какой ремонт сделали", photo: [{ file_id: "p", width: 800, height: 600 }] } as never)).toBe(false);
    expect(f.run).not.toHaveBeenCalled();
    expect(f.liveChime).toHaveBeenCalledOnce();
    const input = f.liveChime.mock.calls[0]?.[0] as { text: string; picture?: () => Promise<unknown> };
    expect(input.text).toBe("Смотрите какой ремонт сделали");
    await input.picture?.();
    expect(f.livePicture).toHaveBeenCalledOnce();
  });

  it("фото без подписи — метка «[фото]» и картинка", async () => {
    const f = fixture();
    await f.send("", { text: undefined, photo: [{ file_id: "p", width: 800, height: 600 }] } as never);
    expect(f.liveChime.mock.calls[0]?.[0]).toMatchObject({ text: "[фото]" });
  });

  it("видео без имени — только кадр-превью, сам ролик не смотрит", async () => {
    const f = fixture();
    await f.send("", { text: undefined, video: { file_id: "v", duration: 34, thumbnail: { file_id: "t" } } } as never);
    expect(f.liveChime.mock.calls[0]?.[0]).toMatchObject({ text: "[видео 0:34]" });
    expect(f.describeVideo).not.toHaveBeenCalled();
  });

  it("рубильник ВЫКЛ — без текста живое решение не зовётся (прежнее)", async () => {
    const f = fixture();
    f.setSwitch("shabnamGroupHearSeeEnabled", false);
    await f.send("", { text: undefined, caption: "Смотрите какой ремонт", photo: [{ file_id: "p" }] } as never);
    expect(f.liveChime).not.toHaveBeenCalled();
  });

  it("голосовое без имени — после расшифровки его слышит живая беседа", async () => {
    const f = fixture();
    f.media.mockResolvedValue({ extraction: { transcript: "Ура, сегодня закрыли сделку на Сино" } });
    expect(await f.send("", { voice: { file_id: "v", duration: 9 }, message_id: 21 })).toBe(false);
    expect(f.run).not.toHaveBeenCalled();
    expect(f.liveChime).toHaveBeenCalledOnce();
    expect(f.liveChime.mock.calls[0]?.[0]).toMatchObject({ text: "Ура, сегодня закрыли сделку на Сино", messageId: 21 });
  });

  it("голосовое без имени при ВЫКЛ — живая беседа не слышит (прежнее)", async () => {
    const f = fixture();
    f.setSwitch("shabnamGroupHearSeeEnabled", false);
    f.media.mockResolvedValue({ extraction: { transcript: "Ура, сегодня закрыли сделку на Сино" } });
    await f.send("", { voice: { file_id: "v", duration: 9 }, message_id: 21 });
    expect(f.liveChime).not.toHaveBeenCalled();
  });

  it("видео по имени — смотрит ролик, пересказ уходит в ход как документ", async () => {
    const f = fixture();
    expect(await f.send("", { text: undefined, caption: "Шабнам", video: { file_id: "v", duration: 20 } } as never)).toBe(true);
    expect(f.describeVideo).toHaveBeenCalledOnce();
    expect(f.run).toHaveBeenCalledOnce();
    expect(JSON.stringify(f.run.mock.calls[0]?.[0])).toContain("свежий ремонт");
  });

  it("видео по имени, ролик не открылся — ход идёт по словам с честной пометкой", async () => {
    const f = fixture();
    f.describeVideo.mockResolvedValue(null);
    await f.send("", { text: undefined, caption: "Шабнам что тут", video: { file_id: "v", duration: 20 } } as never);
    expect(JSON.stringify(f.run.mock.calls[0]?.[0])).toContain("Видео открыть не удалось");
  });

  it("ответ по имени видит беседу, когда память группы включена", async () => {
    const f = fixture();
    f.setContext(true);
    f.conversationBlock.mockResolvedValue("\n<беседа>Умед: кто завтра на показ ОБ-12?</беседа>");
    await f.send("Шабнам, что скажешь?");
    expect(f.conversationBlock).toHaveBeenCalled();
    expect(JSON.stringify(f.run.mock.calls[0]?.[0])).toContain("кто завтра на показ");
  });

  it("память группы выключена — беседу не подмешивает", async () => {
    const f = fixture();
    await f.send("Шабнам, что скажешь?");
    expect(f.conversationBlock).not.toHaveBeenCalled();
  });

  it("видео больше 14 МБ по имени без слов — честная фраза, ролик не качаем", async () => {
    const f = fixture();
    expect(await f.send("", { text: undefined, caption: "Шабнам", video: { file_id: "v", duration: 200, file_size: 30 * 1024 * 1024 } } as never)).toBe(true);
    expect(f.describeVideo).not.toHaveBeenCalled();
    expect(f.run).not.toHaveBeenCalled();
    expect(JSON.stringify([...f.plain.mock.calls, ...f.html.mock.calls])).toContain("Видео большое");
  });
});
