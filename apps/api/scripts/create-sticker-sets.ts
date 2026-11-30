/**
 * ОДНОРАЗОВО: создать стикерпаки Royal Home в Telegram и загрузить их смысл в базу (30.11.2026).
 * Запуск ТОЛЬКО по «да» владельца, внутри контейнера API (там ключ бота и база):
 *
 *   npx tsx scripts/create-sticker-sets.ts --dir /path/to/ready              # план: ничего не создаёт и не пишет
 *   npx tsx scripts/create-sticker-sets.ts --dir /path/to/ready --apply      # создать наборы и записать смысл
 *   ... --only rh_static1,rh_anim   только эти наборы   ... --out report.json   куда записать отчёт
 *
 * Папка `ready`: pack1_static, pack2_static, animated_50 (в каждой set.json, meaning.json и файлы).
 * Идемпотентно: набор уже есть — добавит только недостающее. Telegram-id владельца берётся из базы (Agent.isOwner)
 * и нигде не печатается; ключ бота не читается и не печатается. С --apply имена наборов дописываются в
 * Settings.shabnamStickerSets и выполняется syncShabnamStickers (стикеры попадают в выбор Шабнам).
 */
import { writeFile } from "node:fs/promises";
import { prisma } from "../src/db.js";
import { maskTelegramFilePath } from "../src/telegram/api.js";
import { realStickerSetApi } from "../src/telegram/stickerSets.js";
import { syncShabnamStickers } from "../src/lib/shabnamRoles/stickers.js";
import { DEFAULT_RUN_OPTIONS, runCreate, type CreateStore } from "../src/lib/stickerPack/createSets.js";

function arg(name: string): string | undefined {
  const i = process.argv.indexOf(`--${name}`);
  return i >= 0 ? process.argv[i + 1] : undefined;
}

const store: CreateStore = {
  async ownerTelegramUserId() {
    const owner = await prisma.agent.findFirst({
      where: { isOwner: true, isActive: true, OR: [{ telegramUserId: { not: null } }, { telegramChatId: { not: null } }] },
      select: { telegramUserId: true, telegramChatId: true },
    });
    // В личке id чата равен id пользователя.
    return owner?.telegramUserId ?? owner?.telegramChatId ?? null;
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

async function main(): Promise<void> {
  const dir = arg("dir");
  if (!dir) throw new Error("укажите папку: --dir <путь к ready>");
  const apply = process.argv.includes("--apply");
  const only = arg("only")?.split(",").map((x) => x.trim()).filter(Boolean);
  const log = (line: string) => console.log(`[sticker-sets] ${line}`);
  const result = await runCreate(
    realStickerSetApi(),
    store,
    dir,
    { ...DEFAULT_RUN_OPTIONS, dryRun: !apply, sleep: (ms) => new Promise((r) => setTimeout(r, ms)), log },
    only,
  );
  let synced: unknown = null;
  if (apply && result.packs.some((p) => p.mapped > 0)) synced = await syncShabnamStickers();
  const report = JSON.stringify({ apply, ...result, synced }, null, 2);
  const out = arg("out") ?? `sticker-sets-report-${new Date().toISOString().replace(/[:.]/gu, "-")}.json`;
  await writeFile(out, report, "utf8");
  console.log(report);
  log(`отчёт записан: ${out}`);
  if (!result.ok) process.exitCode = 1;
}

main()
  .catch((err) => {
    // Ключ бота может оказаться в тексте сетевой ошибки: маскируем.
    console.error("[sticker-sets] ошибка:", maskTelegramFilePath(String((err as Error)?.message ?? err)));
    process.exitCode = 1;
  })
  .finally(() => prisma.$disconnect());
