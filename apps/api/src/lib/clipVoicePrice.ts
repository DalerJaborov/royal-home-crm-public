import { prisma } from "../db.js";
import { narrationVersionPrice, narrationVoicePriceBlock } from "./propertyNarration.js";

/**
 * КАКАЯ ОЗВУЧКА ЗВУЧИТ В РОЛИКЕ: наложенная CRM, иначе последняя переданная монтажёру (он вклеил её сам). Одно правило
 * для публикации ролика и для истории «цена снижена» (instagramStories.ts). null — озвучек в ролике нет.
 */
export async function clipVoiceVersion(p: { id: string; videoMasterNarrationVersionId: string | null }) {
  const select = { id: true, revision: true, script: true, factsHash: true, factsSnapshot: true } as const;
  const mixed = p.videoMasterNarrationVersionId ? await prisma.propertyNarrationVersion.findUnique({ where: { id: p.videoMasterNarrationVersionId }, select }) : null;
  if (mixed) return mixed;
  const delivered = await prisma.propertyNarrationDelivery.findFirst({ where: { propertyId: p.id, status: "SENT" }, orderBy: { createdAt: "desc" }, select: { version: { select } } });
  return delivered?.version ?? null;
}

const sum = (n: number) => Math.round(n).toLocaleString("ru-RU").replace(/\s/gu, " ");
/**
 * ПОСЛЕДНЯЯ ДВЕРЬ ПЕРЕД СЕТЬЮ (26.12.2026). Голос в ролике называет не ту цену, что в карточке СЕЙЧАС, — ролик не выходит
 * ни в одну сеть, каким бы путём он сюда ни пришёл: задание по расписанию, «Опубликовать сейчас», повтор канала, кнопка
 * TikTok, дозревший контейнер Instagram. Причина готова для человека; null — можно. Сомнительная сумма (UNSURE) не держит.
 */
export async function clipVoicePriceProblem(propertyId: string): Promise<string | null> {
  const p = await prisma.property.findUnique({ where: { id: propertyId }, select: { id: true, price: true, currency: true, narrationOff: true, videoMasterNarrationVersionId: true } });
  // «Без озвучки»: переданный монтажёру голос он не вклеивал; наложенный самой CRM в файле остаётся.
  if (!p || (p.narrationOff && !p.videoMasterNarrationVersionId)) return null;
  const voice = await clipVoiceVersion(p);
  if (!voice || !narrationVoicePriceBlock(voice, p)) return null;
  const price = narrationVersionPrice(voice, p);
  return price.status === "MISMATCH"
    ? `голос в ролике называет ${sum(price.spoken)} сомони, а в карточке ${price.card == null ? "другая цена" : `${sum(price.card)} сомони`}`
    : "голос в ролике называет цену в долларах";
}
export const CLIP_VOICE_PRICE_HINT = "Если верна цена из ролика, поставьте её в карточке и нажмите «Опубликовать». Если верна карточка, закажите озвучку: CRM наложит новый голос и выпустит ролик, а ролику без основы нужен перемонтаж.";
