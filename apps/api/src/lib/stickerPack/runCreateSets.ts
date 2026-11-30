/**
 * ОДНОРАЗОВО: создать стикерпаки Royal Home в Telegram и загрузить их смысл в базу (30.11.2026).
 * Запуск ТОЛЬКО по «да» владельца, внутри контейнера API (там ключ бота и база). Точка входа лежит в src/, чтобы
 * собраться в `dist`: в рабочем образе нет ни scripts/, ни src/, ни tsx (`npm prune --omit=dev`).
 *
 *   node dist/lib/stickerPack/runCreateSets.js --dir /tmp/rh-stickers/ready              # план: ничего не создаёт и не пишет
 *   node dist/lib/stickerPack/runCreateSets.js --dir /tmp/rh-stickers/ready --apply      # создать наборы и записать смысл
 *   ... --only rh_static1,rh_anim   только эти наборы   ... --out /tmp/report.json   куда записать отчёт
 *
 * Папка `ready`: pack1_static, pack2_static, animated_50 (в каждой set.json, meaning.json и файлы). Бинарные стикеры в
 * репозиторий НЕ коммитятся (репозиторий публичный): копия лежит вне git, шаги переноса — в журнале
 * docs/journal/2026-11-30-стикерпак-royal-home-и-выбор-по-смыслу.md.
 * Идемпотентно: что уже загружено, помнит база (файл → file_unique_id); набор уже есть — добавит только недостающее.
 * Telegram-id владельца берётся из базы (Agent.isOwner) и нигде не печатается; ключ бота не читается и не печатается.
 * С --apply имена наборов дописываются в Settings.shabnamStickerSets и выполняется syncShabnamStickers.
 */
import { writeFile } from "node:fs/promises";
import { pathToFileURL } from "node:url";
import { prisma } from "../../db.js";
import { maskTelegramFilePath } from "../../telegram/api.js";
import { realStickerSetApi } from "../../telegram/stickerSets.js";
import { syncShabnamStickers } from "../shabnamRoles/stickers.js";
import { DEFAULT_RUN_OPTIONS, runCreate, scrubError, type CreateStore } from "./createSets.js";

function argOf(argv: string[], name: string): string | undefined {
  const i = argv.indexOf(`--${name}`);
  return i >= 0 ? argv[i + 1] : undefined;
}

export const prismaCreateStore: CreateStore = {
  async ownerTelegramUserId() {
    const owner = await prisma.agent.findFirst({
      where: { isOwner: true, isActive: true, OR: [{ telegramUserId: { not: null } }, { telegramChatId: { not: null } }] },
      select: { telegramUserId: true, telegramChatId: true },
    });
    // В личке id чата равен id пользователя.
    return owner?.telegramUserId ?? owner?.telegramChatId ?? null;
  },
  async loadMapped(setName) {
    const rows = await prisma.shabnamStickerMeaning.findMany({ where: { setName, fileUniqueId: { not: "" } }, select: { file: true, fileUniqueId: true } });
    return new Map(rows.map((r) => [r.file, r.fileUniqueId]));
  },
  async saveMeaning(row) {
    const data = { ...row };
    await prisma.shabnamStickerMeaning.upsert({
      where: { setName_file: { setName: row.setName, file: row.file } },
      create: data,
      update: data,
    });
  },
  async addToSettingsSets(names) {
    const s = await prisma.settings.upsert({ where: { id: "singleton" }, update: {}, create: { id: "singleton" }, select: { shabnamStickerSets: true } });
    const next = [...new Set([...(s.shabnamStickerSets ?? []), ...names])];
    await prisma.settings.update({ where: { id: "singleton" }, data: { shabnamStickerSets: next } });
  },
};

export async function main(argv: string[] = process.argv): Promise<number> {
  const dir = argOf(argv, "dir");
  if (!dir) throw new Error("укажите папку: --dir <путь к ready>");
  const apply = argv.includes("--apply");
  const only = argOf(argv, "only")?.split(",").map((x) => x.trim()).filter(Boolean);
  const log = (line: string) => console.log(`[sticker-sets] ${line}`);
  const result = await runCreate(
    realStickerSetApi(),
    prismaCreateStore,
    dir,
    { ...DEFAULT_RUN_OPTIONS, dryRun: !apply, sleep: (ms) => new Promise((r) => setTimeout(r, ms)), log, mask: maskTelegramFilePath },
    only,
  );
  let synced: unknown = null;
  if (apply && result.packs.some((p) => p.mapped > 0)) synced = await syncShabnamStickers();
  const report = JSON.stringify({ apply, ...result, synced }, null, 2);
  const out = argOf(argv, "out") ?? `sticker-sets-report-${new Date().toISOString().replace(/[:.]/gu, "-")}.json`;
  await writeFile(out, report, "utf8");
  console.log(report);
  log(`отчёт записан: ${out}`);
  return result.ok ? 0 : 1;
}

// Запуск только как самостоятельного процесса: при импорте (тесты) — ничего.
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main()
    .then((code) => { process.exitCode = code; })
    .catch((err) => {
      // Ключ бота может оказаться в тексте сетевой ошибки: маскируем.
      console.error("[sticker-sets] ошибка:", scrubError(err, maskTelegramFilePath));
      process.exitCode = 1;
    })
    .finally(async () => {
      await prisma.$disconnect().catch(() => undefined);
      // Импорт кода API поднимает соединения, которые держат процесс живым после отчёта: скрипт разовый — выходим явно.
      process.exit();
    });
}
