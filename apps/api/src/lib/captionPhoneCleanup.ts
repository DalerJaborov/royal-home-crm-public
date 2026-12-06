/**
 * РАЗОВАЯ ЧИСТКА СОХРАНЁННЫХ ПОДПИСЕЙ ОТ НОМЕРА СОБСТВЕННИКА (ревью 7, 30.11.2026).
 *
 * Подписи, собранные до ревью 6 (адрес с номером) или правленные руками, лежат в `Property.reelsCaption`
 * с номером собственника. С ревью 7 наружу они идут только через маску подписи (publicCaption /
 * maskCaptionBody), но в базе и в уже вышедших постах номер остался. Модуль переписывает их той же маской
 * (номер агента в концовке и номер агентства остаются) и, по отдельному флагу, отправляет исправленный
 * текст в вышедшие посты тем же механизмом, что кнопка «Обновить подписи» (Facebook, Telegram, YouTube;
 * Instagram и TikTok правке через API не поддаются — возвращаются шагами руками).
 *
 * ПО УМОЛЧАНИЮ НИЧЕГО НЕ ПИШЕТ (dry-run): только счёт и номера объектов — без текста подписей и цифр.
 *   apply: true        — записать очищенные подписи в базу (условный update: только если текст не поменялся
 *                        с момента чтения; version +1, чтобы открытая форма не затёрла чистку старым текстом);
 *   pushToPosts: true  — (только вместе с apply) обновить подпись в вышедших постах.
 * Повторный прогон безопасен: чистая подпись маской не меняется.
 *
 * На проде tsx нет (контейнер крутит dist), поэтому это модуль. Запуск — ТОЛЬКО с «да» владельца:
 *   docker exec royalhome-crm-api-1 node --input-type=module -e \
 *     "const m = await import('/repo/apps/api/dist/lib/captionPhoneCleanup.js'); \
 *      console.log(JSON.stringify(await m.cleanStoredCaptionPhones({ apply: false }), null, 1)); process.exit(0)"
 */
import { prisma } from "../db.js";
import { maskCaptionBody } from "./reelsCaptionTemplate.js";
import { refreshPublishedCaptions } from "./publishedVideoFix.js";

const BATCH = 200;

export interface CaptionCleanupRow {
  shortId: number;
  deleted: boolean;
  published: string[];
  written?: boolean;
  updated?: string[];
  failed?: { channel: string; error: string }[];
  manual?: unknown;
}

export interface CaptionCleanupReport {
  mode: "dry-run" | "apply" | "apply+posts";
  scanned: number;
  changed: number;
  rows: CaptionCleanupRow[];
}

/** Подпись после чистки — та же дверь, что на выходе наружу. */
export function cleanedCaption(caption: string, ownerContact: string | null | undefined): string {
  return maskCaptionBody(caption, { ownerContact: ownerContact ?? null });
}

export async function cleanStoredCaptionPhones(opts: { apply?: boolean; pushToPosts?: boolean } = {}): Promise<CaptionCleanupReport> {
  const apply = opts.apply === true;
  const push = apply && opts.pushToPosts === true;
  const report: CaptionCleanupReport = { mode: push ? "apply+posts" : apply ? "apply" : "dry-run", scanned: 0, changed: 0, rows: [] };
  let cursor: string | undefined;
  for (;;) {
    const batch = await prisma.property.findMany({
      where: { reelsCaption: { not: null } },
      select: { id: true, shortId: true, reelsCaption: true, ownerContact: true, publishedChannels: true, deletedAt: true },
      orderBy: { id: "asc" },
      take: BATCH,
      ...(cursor ? { skip: 1, cursor: { id: cursor } } : {}),
    });
    if (!batch.length) break;
    cursor = batch[batch.length - 1]!.id;
    for (const p of batch) {
      report.scanned++;
      const before = p.reelsCaption ?? "";
      const next = cleanedCaption(before, p.ownerContact);
      if (next === before) continue;
      report.changed++;
      const row: CaptionCleanupRow = { shortId: p.shortId, deleted: p.deletedAt !== null, published: p.publishedChannels ?? [] };
      if (apply) {
        const write = await prisma.property.updateMany({
          where: { id: p.id, reelsCaption: before },
          data: { reelsCaption: next, version: { increment: 1 } },
        });
        row.written = write.count === 1;
        // По одному: каждый вышедший объект — до трёх вызовов внешних API, лимиты у них на частоту.
        if (push && row.written && !row.deleted && row.published.length > 0) {
          const result = await refreshPublishedCaptions(p.id, { keepStoredCaption: true });
          row.updated = result.updated;
          row.failed = result.failed;
          row.manual = result.manual;
        }
      }
      report.rows.push(row);
    }
    if (batch.length < BATCH) break;
  }
  return report;
}
