import { prisma } from "../../db.js";
import { deliverFunMedia } from "../shabnamRoles/groupDoor.js";
import type { PacingConfig } from "../shabnamPacing.js";
import { giphyKey, gifQueryAllowed, searchGifsOutcome } from "./giphy.js";
import { renderMeme } from "./meme.js";
import { hasOwnStickers, pickAnyOwnSticker, pickOwnSticker, recordStickerUse } from "./stickerPick.js";
import { maskAssistantContacts } from "../assistantContacts.js";

/**
 * СТИКЕР, ГИФКА И МЕМ ПО ПРОСЬБЕ (владелец 30.11.2026: «стикеры и гифки уже работают, могу ли я попросить её отправить?»).
 *
 * Раньше она отвечала «Стикеры я тоже пока отправлять не умею»: умение было только у её самостоятельной «жизни» (wake.ts), а
 * у просьбы человека инструмента не было. Это ядро: выбор материала и отправка в чат; права и текст ответа — в инструменте
 * (ai/assistant/tools/funMediaTool.ts). Выбор:
 *  - стикер: свои наборы Royal Home по смыслу (`pickOwnSticker`). Тему не назвали — любой свой подходящий
 *    (`pickAnyOwnSticker`, 06.12.2026); назвали, а по ней ничего нет — не шлём случайный, а говорим об этом
 *    (`no-topic-match`; из общего пула — только с тем же эмодзи); наборов нет — стикер общего пула (`Settings.shabnamStickerSets`, стикеры
 *    руководства). «Стикеров пока нет» — только когда своих правда нет; есть, но не для этого чата — так и сказать;
 *  - гифка: GIPHY по запросу (`searchGifs`, ключ в Настройках), запрос без политики и взрослого (`gifQueryAllowed`);
 *  - мем: фирменная картинка Royal Home (`renderMeme`), подпись сверху и снизу.
 * Уходит через модуль человеческого темпа (`runPacedSeries`: «печатает…», порядок), как и вся её отправка.
 */

export type FunMediaKind = "sticker" | "gif" | "meme";

export interface FunMediaRequest {
  chatId: string;
  kind: FunMediaKind;
  /** Про что: настроение, повод, поисковый запрос гифки (свободные слова человека). */
  about: string;
  /** Эмодзи-подсказка для стикера. */
  emoji?: string;
  /** Подписи мема. */
  memeTop?: string;
  memeBottom?: string;
  /** Группа команды (командные стикеры допустимы) или чужой чат (только общие). */
  audience: "team" | "client";
  /** Тема группы с темами, где попросили. */
  messageThreadId?: number;
  rand?: () => number;
  pacing?: PacingConfig;
  pacingSleep?: (ms: number) => Promise<void>;
}

export type FunMediaResult =
  | { ok: true; kind: FunMediaKind; source: "own" | "common" | "giphy" | "meme"; ownSetsReady: boolean }
  | { ok: false; reason: "no-stickers" | "no-suitable-sticker" | "no-topic-match" | "no-giphy-key" | "gif-query" | "gif-none" | "gif-unavailable" | "meme-empty" | "send-failed" | "too-often"; ownSetsReady: boolean };

/** Стикер общего пула по эмодзи/давности (тот же выбор, что у «жизни» при отсутствии своих наборов). */
async function commonSticker(emoji: string | undefined, rand: () => number, onlyMatch: boolean): Promise<string | null> {
  // Фирменные стикеры Royal Home (со своей подписью в ShabnamStickerMeaning) сюда не попадают: их выбирает только смысл.
  const own = await prisma.shabnamStickerMeaning.findMany({ where: { fileId: { not: "" } }, select: { fileId: true }, take: 600 });
  const pool = await prisma.shabnamSticker.findMany({ where: own.length ? { fileId: { notIn: own.map((m) => m.fileId) } } : undefined, orderBy: [{ lastUsedAt: { sort: "asc", nulls: "first" } }], take: 200, select: { fileId: true, emoji: true } });
  if (!pool.length) return null;
  const match = emoji ? pool.filter((s) => s.emoji && emoji.includes(s.emoji)) : [];
  const from = match.length ? match : onlyMatch ? [] : pool.slice(0, 20);
  if (!from.length) return null;
  const pick = from[Math.floor(rand() * from.length)] ?? from[0]!;
  await prisma.shabnamSticker.update({ where: { fileId: pick.fileId }, data: { lastUsedAt: new Date() } }).catch(() => undefined);
  return pick.fileId;
}

/** Слова самой просьбы («отправь любой стикер»): темой они не являются. */
const GENERIC_WORD = /^(?:стикер\p{L}*|sticker\p{L}*|отправ\p{L}*|скин\p{L}*|пришли\p{L}*|кинь|дай|давай|мне|нам|сюда|ещ[её]|пожалуйста|люб\p{L}*|как(?:ой|ая|ие)|нибудь|что|то|просто|свой|свои|наш\p{L}*|фирменн\p{L}*|случайн\p{L}*|один|одну|настроени\p{L}*|random|any|фирист\p{L}*|ягон|яктоша|ман|мо|илтимос)$/u;

export function hasStickerTopic(about: string): boolean {
  return (about.toLowerCase().match(/\p{L}{2,}/gu) ?? []).some((w) => !GENERIC_WORD.test(w));
}

export async function sendFunMedia(req: FunMediaRequest): Promise<FunMediaResult> {
  const rand = req.rand ?? Math.random;
  const ownSetsReady = await hasOwnStickers();
  const run = (item: Parameters<typeof deliverFunMedia>[1]) => deliverFunMedia(req.chatId, item, { pacing: req.pacing, sleep: req.pacingSleep, rand, messageThreadId: req.messageThreadId });

  if (req.kind === "sticker") {
    const about = maskAssistantContacts(req.about).slice(0, 200);
    // По просьбе человека серьёзные темы не гасим (он сам просит), но командные стикеры уходят только в группу команды.
    const topical = hasStickerTopic(about);
    const own = (await pickOwnSticker(req.chatId, { text: about, tags: [about], emoji: req.emoji, audience: req.audience, rand }).catch(() => null))
      ?? (topical ? null : await pickAnyOwnSticker(req.chatId, req.audience, rand).catch(() => null));
    const fileId = own?.fileId ?? (await commonSticker(req.emoji, rand, topical && ownSetsReady));
    if (!fileId) return { ok: false, reason: !ownSetsReady ? "no-stickers" : topical ? "no-topic-match" : "no-suitable-sticker", ownSetsReady };
    try { await run({ kind: "sticker", fileId }); } catch { return { ok: false, reason: "send-failed", ownSetsReady }; }
    if (own?.fileId) await recordStickerUse(req.chatId, fileId).catch(() => undefined);
    return { ok: true, kind: "sticker", source: own?.fileId ? "own" : "common", ownSetsReady };
  }

  if (req.kind === "gif") {
    const key = await giphyKey();
    if (!key) return { ok: false, reason: "no-giphy-key", ownSetsReady };
    // Запрос уходит во внешний GIPHY: без телефонов и цифр (номера, суммы, коды объектов), как у стикера и мема.
    const query = maskAssistantContacts(req.about).replace(/[\p{N}]+/gu, " ").replace(/\s+/gu, " ").trim().slice(0, 60);
    if (!query || !gifQueryAllowed(query)) return { ok: false, reason: "gif-query", ownSetsReady };
    const outcome = await searchGifsOutcome(query, key).catch(() => ({ gifs: [], unavailable: true }));
    const found = outcome.gifs;
    const pick = found.length ? found[Math.floor(rand() * found.length)]! : null;
    if (!pick) return { ok: false, reason: outcome.unavailable ? "gif-unavailable" : "gif-none", ownSetsReady };
    try { await run({ kind: "gif", url: pick.url }); } catch { return { ok: false, reason: "send-failed", ownSetsReady }; }
    return { ok: true, kind: "gif", source: "giphy", ownSetsReady };
  }

  const top = maskAssistantContacts(req.memeTop ?? "").slice(0, 120);
  const bottom = maskAssistantContacts(req.memeBottom ?? "").slice(0, 120);
  if (!top && !bottom) return { ok: false, reason: "meme-empty", ownSetsReady };
  const image = await renderMeme({ top, bottom, emoji: req.emoji, seed: Date.now() }).catch(() => null);
  if (!image) return { ok: false, reason: "send-failed", ownSetsReady };
  try { await run({ kind: "photo", image }); } catch { return { ok: false, reason: "send-failed", ownSetsReady }; }
  return { ok: true, kind: "meme", source: "meme", ownSetsReady };
}
