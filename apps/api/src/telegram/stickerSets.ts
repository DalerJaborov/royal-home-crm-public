import { readFile } from "node:fs/promises";
import path from "node:path";
import { getBotUsername, telegramCall, telegramUpload } from "./api.js";
import type { LoadedSticker, RemoteSticker, StickerSetApi } from "../lib/stickerPack/createSets.js";

/**
 * Bot API для создания стикерпаков Royal Home (30.11.2026, одноразовый запуск lib/stickerPack/runCreateSets.ts).
 * Методы: getStickerSet, createNewStickerSet, addStickerToSet (core.telegram.org/bots/api#createnewstickerset):
 * формат (static/video) задаётся у КАЖДОГО InputSticker, а не у набора. Ключ бота живёт только в api.ts.
 */

function inputSticker(item: LoadedSticker, attachName: string): Record<string, unknown> {
  return {
    sticker: `attach://${attachName}`,
    format: item.format,
    emoji_list: item.emojiList,
    ...(item.keywords.length ? { keywords: item.keywords } : {}),
  };
}

function blobOf(item: LoadedSticker, bytes: Buffer): Blob {
  return new Blob([new Uint8Array(bytes)], { type: item.format === "video" ? "video/webm" : "image/webp" });
}

export function realStickerSetApi(): StickerSetApi {
  return {
    botUsername: () => getBotUsername(),
    async getSet(name: string): Promise<{ stickers: RemoteSticker[] } | null> {
      try {
        const set = await telegramCall<{ stickers?: Array<{ file_id?: string; file_unique_id?: string; emoji?: string }> }>("getStickerSet", { name });
        return {
          stickers: (set.stickers ?? []).map((s) => ({ fileId: s.file_id ?? "", fileUniqueId: s.file_unique_id ?? "", emoji: s.emoji ?? "" })),
        };
      } catch (err) {
        // Набора нет: Bot API отвечает 400 «STICKERSET_INVALID» («Stickerset_invalid»).
        if (/STICKERSET_INVALID|sticker\s*set.*(?:not found|invalid)/iu.test(String((err as Error)?.message ?? ""))) return null;
        throw err;
      }
    },
    async createSet(userId: string, name: string, title: string, items: LoadedSticker[]): Promise<void> {
      const bytes = await Promise.all(items.map((i) => readFile(i.path)));
      await telegramUpload<boolean>("createNewStickerSet", () => {
        const form = new FormData();
        form.append("user_id", userId);
        form.append("name", name);
        form.append("title", title);
        form.append("sticker_type", "regular");
        form.append("stickers", JSON.stringify(items.map((it, n) => inputSticker(it, `f${n}`))));
        items.forEach((it, n) => form.append(`f${n}`, blobOf(it, bytes[n]!), path.basename(it.path)));
        return form;
      });
    },
    async addSticker(userId: string, name: string, item: LoadedSticker): Promise<void> {
      const bytes = await readFile(item.path);
      await telegramUpload<boolean>("addStickerToSet", () => {
        const form = new FormData();
        form.append("user_id", userId);
        form.append("name", name);
        form.append("sticker", JSON.stringify(inputSticker(item, "f0")));
        form.append("f0", blobOf(item, bytes), path.basename(item.path));
        return form;
      });
    },
  };
}
