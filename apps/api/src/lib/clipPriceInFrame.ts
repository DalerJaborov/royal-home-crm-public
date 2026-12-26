/**
 * ЦЕНА НАБРАНА В КАДР ГОТОВОГО РОЛИКА? (26.11.2026, ревью #445).
 *
 * До 25.11.2026 задание монтажёру (lib/videoHandoff.ts::propertyFactsForMontajer) несло строку «Цена: …», и
 * монтажёр набирал её в кадр; новые задания её не несут (владелец 25.11.2026: «все наши ролики будут без цены»).
 * Признак — факты, ушедшие монтажёру последними (`videoHandoffLastFactsText`): есть строка «Цена:» — цена в кадре.
 * Тогда правка цены ролик старит (монтажёру и модератору сообщаем, lib/propertyEditNotify.ts), а история
 * «цена снижена» на таком ролике показала бы старую сумму под плашкой новой (lib/instagramStories.ts — фото-карточка).
 *
 * Фактов нет вовсе — ролик передан до того, как их начали хранить (20.09.2026), и цена в нём была: считаем «да».
 *
 * Отдельный модуль без импортов: его зовут и videoHandoff-соседи, и instagramStories, а videoHandoff сам
 * импортирует instagramStories — признак, положенный туда, дал бы цикл импортов. Одно место для всех.
 */
export function clipHasPriceInFrame(p: { videoHandoffLastFactsText: string | null }): boolean {
  if (p.videoHandoffLastFactsText == null) return true;
  return /^Цена:/m.test(p.videoHandoffLastFactsText);
}

/** Сумма, набранная в кадр (26.12.2026): число в сомони; «none» — цены в кадре нет, «unknown» — фактов нет или вид строки
 *  не «Цена: 890 000 с.» (доллары, диапазон): не угадываем. */
export function framePriceTjs(p: { videoHandoffLastFactsText: string | null }): number | "none" | "unknown" {
  if (p.videoHandoffLastFactsText == null) return "unknown";
  if (!/^Цена:/m.test(p.videoHandoffLastFactsText)) return "none";
  const amount = Number(/^Цена:[ \t]*(\d[\d \u00a0\u202f]*)(?:с\.|сом|TJS)/imu.exec(p.videoHandoffLastFactsText)?.[1]?.replace(/\D/gu, "") || NaN);
  return Number.isFinite(amount) && amount > 0 ? amount : "unknown";
}

/** Строка «Цена: …» из сохранённых фактов — чтобы обновление фактов не стёрло признак «цена в кадре». */
export function priceLineInFrame(factsText: string | null): string | null {
  return factsText?.match(/^Цена:.*$/m)?.[0] ?? null;
}
