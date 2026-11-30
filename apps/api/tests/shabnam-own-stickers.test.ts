import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { prisma } from "../src/db.js";
import { pickOwnSticker, recordStickerUse } from "../src/lib/shabnamLife/stickerPick.js";

/**
 * СВОИ СТИКЕРЫ ШАБНАМ: выбор из базы (30.11.2026). Рубильник shabnamOwnStickersEnabled, «набор убран из Настроек — стикер
 * уходит из выбора» (нет в ShabnamSticker), повтор подряд в чате, серьёзная тема. Слова-теги уникальные для прогона.
 */
const run = `st${Date.now().toString(36)}`;
const WORD = `квазар${run.replace(/\d/gu, "")}`;
const chatA = `-100${run}a`;
const files = { a: `fid-${run}-a`, b: `fid-${run}-b`, gone: `fid-${run}-gone`, team: `fid-${run}-team` };
let prevSwitch: boolean | undefined;

beforeAll(async () => {
  const s = await prisma.settings.upsert({ where: { id: "singleton" }, update: {}, create: { id: "singleton" }, select: { shabnamOwnStickersEnabled: true } });
  prevSwitch = s.shabnamOwnStickersEnabled;
  await prisma.settings.update({ where: { id: "singleton" }, data: { shabnamOwnStickersEnabled: true } });
  const row = (fileId: string, file: string, over: { audience?: string; caption?: string } = {}) => ({
    setName: `rh_${run}_by_bot`, file, fileId, fileUniqueId: `u-${fileId}`, caption: over.caption ?? file, emoji: ["🎉"], tagsRu: [WORD], tagsTj: [],
    tone: "joke", rarity: 1, audience: over.audience ?? "any",
  });
  await prisma.shabnamStickerMeaning.createMany({
    data: [row(files.a, "a.webp"), row(files.b, "b.webp"), row(files.gone, "gone.webp"), row(files.team, "team.webp", { audience: "team" })],
  });
  // В выборе Шабнам есть всё, кроме `gone` (набор убрали из Настроек, синхронизация его удалила).
  await prisma.shabnamSticker.createMany({ data: [files.a, files.b, files.team].map((fileId) => ({ fileId, source: `set:rh_${run}_by_bot` })) });
});

afterAll(async () => {
  await prisma.shabnamStickerUse.deleteMany({ where: { chatId: chatA } });
  await prisma.shabnamStickerMeaning.deleteMany({ where: { setName: `rh_${run}_by_bot` } });
  await prisma.shabnamSticker.deleteMany({ where: { fileId: { in: Object.values(files) } } });
  if (prevSwitch !== undefined) await prisma.settings.update({ where: { id: "singleton" }, data: { shabnamOwnStickersEnabled: prevSwitch } });
});

describe("pickOwnSticker", () => {
  it("находит по тегу; убранный из выбора набор не отдаёт", async () => {
    const seen = new Set<string>();
    for (let i = 0; i < 40; i++) {
      const pick = await pickOwnSticker(`${chatA}-x${i}`, { text: `смешной ${WORD}`, audience: "team", rand: () => Math.random() });
      if (pick) seen.add(pick.fileId);
    }
    expect(seen.has(files.gone)).toBe(false);
    expect([...seen].every((f) => [files.a, files.b, files.team].includes(f))).toBe(true);
    expect(seen.size).toBeGreaterThan(0);
  });

  it("клиентам командные стикеры не отдаёт", async () => {
    for (let i = 0; i < 40; i++) {
      const pick = await pickOwnSticker(`${chatA}-c${i}`, { text: WORD, audience: "client" });
      expect(pick?.fileId).not.toBe(files.team);
    }
  });

  it("последние использованные в чате не повторяет: после двух остаётся третий, потом ничего", async () => {
    await recordStickerUse(chatA, files.a);
    await recordStickerUse(chatA, files.b);
    expect((await pickOwnSticker(chatA, { text: WORD, audience: "team" }))?.fileId).toBe(files.team);
    await recordStickerUse(chatA, files.team);
    expect(await pickOwnSticker(chatA, { text: WORD, audience: "team" })).toBeNull();
    // Другой чат — свой счёт.
    expect(await pickOwnSticker(`${chatA}-other`, { text: WORD, audience: "team" })).not.toBeNull();
  });

  it("серьёзная тема — null", async () => {
    expect(await pickOwnSticker(`${chatA}-s`, { text: `${WORD} и штраф агенту`, audience: "team" })).toBeNull();
    expect(await pickOwnSticker(`${chatA}-s`, { text: WORD, contextText: "обсуждаем увольнение", audience: "team" })).toBeNull();
  });

  it("рубильник выключен — null, ничего не читает", async () => {
    await prisma.settings.update({ where: { id: "singleton" }, data: { shabnamOwnStickersEnabled: false } });
    try {
      expect(await pickOwnSticker(`${chatA}-off`, { text: WORD, audience: "team" })).toBeNull();
    } finally {
      await prisma.settings.update({ where: { id: "singleton" }, data: { shabnamOwnStickersEnabled: true } });
    }
  });

  it("запись использования хранит подпись", async () => {
    const row = await prisma.shabnamStickerUse.findFirst({ where: { chatId: chatA, fileId: files.a } });
    expect(row?.caption).toBe("a.webp");
  });
});
