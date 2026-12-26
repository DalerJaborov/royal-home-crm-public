import { channelName } from "./propertyChangeRequests.js";
import type { EditNarrationPlan } from "./narrationForecast.js";

/**
 * ОТВЕТ ПОСЛЕ СМЕНЫ ЦЕНЫ — ПО ПЛОЩАДКАМ И ПО ИМЕНАМ (26.12.2026). Раньше человек читал «Есть площадки, где нужна ручная
 * правка» и думал, что обновилось всё. Один текст для Шабнам, заявки у руководителя и карточки CRM.
 */
/** Площадки, где подпись вышедшего поста чужой программе менять не дают вовсе. */
export const FIXED_CAPTION_CHANNELS = ["INSTAGRAM", "TIKTOK", "THREADS"] as const;
const isFixed = (c: string) => (FIXED_CAPTION_CHANNELS as readonly string[]).includes(c);
const names = (channels: readonly string[]) => [...new Set(channels)].map((c) => channelName(c)).join(", ");

export type PriceDeliveryFacts = { site: boolean; auto: readonly string[]; manual: readonly string[] };
/** До записи: что обновится само, а что нет, — по тому, где ролик вышел. */
export function expectedPriceDelivery(p: { publishedOnSite: boolean; publishedChannels: readonly string[] | null }): PriceDeliveryFacts {
  const channels = p.publishedChannels ?? [];
  return { site: p.publishedOnSite, auto: channels.filter((c) => !isFixed(c)), manual: channels.filter(isFixed) };
}
/** После записи: что встало в очередь отправки на самом деле. */
export function stagedPriceDelivery(channels: readonly string[], staged: { siteQueued?: boolean; caption?: { queued: string[]; manual: string[] } } | null | undefined): PriceDeliveryFacts {
  return { site: !!staged?.siteQueued, auto: staged?.caption?.queued ?? [], manual: [...new Set([...channels.filter(isFixed), ...(staged?.caption?.manual ?? [])])] };
}

export function priceChangeText(delivery: PriceDeliveryFacts, narration: Pick<EditNarrationPlan, "text" | "releases" | "warning"> | null, tense: "will" | "done"): string {
  const auto = [...(delivery.site ? ["сайт"] : []), ...(delivery.auto.length ? [names(delivery.auto)] : [])].join(", ");
  const fixed = delivery.manual.filter(isFixed);
  const other = delivery.manual.filter((c) => !isFixed(c));
  return [
    tense === "done" ? "Цена в карточке изменена." : "Цена в карточке изменится сразу.",
    auto ? `${tense === "done" ? "Обновляются сами" : "Обновятся сами"} за несколько минут: ${auto}.` : "",
    fixed.length ? `Подпись ${tense === "done" ? "осталась" : "останется"} со старой ценой: ${names(fixed)} (менять её программе не дают). ${narration?.releases ? "Новая цена придёт туда с новым роликом." : "Поправьте её в самом приложении."}` : "",
    other.length ? `Проверьте цену в подписи сами: ${names(other)}.` : "",
    narration?.text ?? "",
    narration?.warning ?? "",
  ].filter(Boolean).join(" ");
}
