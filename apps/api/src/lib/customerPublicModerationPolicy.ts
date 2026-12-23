import { brandize } from "../ai/brandPattern.js";
import { prisma } from "../db.js";
import { detectSpam } from "./incomingSpam.js";
import { detectHate } from "./commentHate.js";
import { detectAgencyAd } from "./listingAd.js";
import { looksLikeRentRequest } from "../ai/rentGuard.js";
import { AGENCY_FACTS } from "../ai/agencyFacts.js";
import { commentAsksUsToSell, commentRecommendsUs, customerBuyerEvidence, customerCommentIntent, detectForeignAd, detectSellerAdvert, detectSmear } from "./publicCommentAbuse.js";

export type CustomerPublicEffectKind = "hide" | "delete" | "private_reply";
/** How long a deterministic moderation may still act after the comment arrived (09.12.2026).
 * Not the model's 120 s reply deadline: hiding spam five minutes late is still right. */
export const PUBLIC_MODERATION_WINDOW_MS = 15 * 60_000;
/** Every category the plan can return. The guard test requires a real positive example for each. */
export const CUSTOMER_PUBLIC_MODERATION_CATEGORIES = ["spam", "abuse", "foreign_ad", "smear", "agency_ad", "seller_ad"] as const;
export type CustomerPublicModerationCategory = typeof CUSTOMER_PUBLIC_MODERATION_CATEGORIES[number];
export interface CustomerPublicModerationPlan {
  category: CustomerPublicModerationCategory;
  steps: readonly CustomerPublicEffectKind[];
  /** Why (for the staff note); absent for the old categories. */
  reason?: string;
}
/** Owner switches the plan obeys. Required: every caller decides, none forgets. */
export interface CustomerPublicModerationSwitches {
  /** Settings.commentSmearModerationEnabled: smear + foreign business adverts. */
  smear: boolean;
  /** Settings.commentDeleteAfterRefusedHideEnabled (охота 22.12.2026, по умолчанию ВЫКЛЮЧЕН): Meta отказала скрыть
   * объявление продавца или чужую рекламу — удалить его. Удаление необратимо, поэтому только по рубильнику. */
  deleteAfterRefusedHide: boolean;
}
export async function loadCustomerPublicModerationSwitches(): Promise<CustomerPublicModerationSwitches> {
  try {
    const s = await prisma.settings.findUnique({ where: { id: "singleton" },
      select: { commentSmearModerationEnabled: true, commentDeleteAfterRefusedHideEnabled: true } });
    return { smear: s?.commentSmearModerationEnabled ?? true, deleteAfterRefusedHide: s?.commentDeleteAfterRefusedHideEnabled ?? false };
  } catch {
    // Настройки не прочитались: скрытие (обратимо) — как по умолчанию, удаления по новому рубильнику нет (23.12).
    return { smear: true, deleteAfterRefusedHide: false };
  }
}

/** Existing conservative classifiers, not a model's permission to delete.
 * Seller adverts are hidden before DM; irreversible removal follows its receipt.
 * Criticism/direct seller requests are not advertisements.
 * Smear (09.12.2026): hidden (reversible) and shown to staff, never deleted. Foreign business
 * adverts: hidden only (23.12: no new kind of deletion by default; see DELETE_AFTER_REFUSED_HIDE). */
export function customerPublicModerationPlan(text: string, switches: CustomerPublicModerationSwitches): CustomerPublicModerationPlan | null {
  return decidePublicComment(text, switches).plan;
}

/**
 * THE ONE DECISION for a public comment (core lane, legacy Facebook/YouTube lane and the comment-phone
 * lead door all read it — re-review 09.12: the two lanes had drifted apart).
 *  - `plan`: what to hide/delete/DM, or null;
 *  - `buyerIntent`: the author wants to buy/see/be called — its number becomes a lead even when the
 *    comment is moderated (spam/abuse); never true for a seller/agency advert without real buyer words;
 *  - `noBuyerLead`: a seller listing, agency/foreign business advert or smear — its number is NEVER a buyer
 *    lead, whatever the lead switch says later;
 *  - `note`: the detector's reason, for the staff note.
 */
export interface PublicCommentDecision {
  plan: CustomerPublicModerationPlan | null;
  buyerIntent: boolean;
  noBuyerLead: boolean;
  note?: string;
}
export function decidePublicComment(text: string, switches: CustomerPublicModerationSwitches): PublicCommentDecision {
  // A seller asking US to sell is a client, checked FIRST — before the agency and seller adverts.
  if (commentAsksUsToSell(text)) {
    return { plan: spamOrHate(text), buyerIntent: true, noBuyerLead: false };
  }
  // Одна дверь «объявление продавца» с ответом бота (охота 22.12.2026, publicCommentAbuse.ts::detectSellerAdvert).
  const advert = switches.smear ? detectSellerAdvert(text, { withoutPhone: false }) : (() => {
    const listing = detectSellerAdvert(text, { withoutPhone: false });
    return listing?.listing ? listing : null;
  })();
  const seller = !!advert;
  const agency = detectAgencyAd(text);
  // Contact words ("позвоните", "мой номер", "занг занед") cancel moderation only when the text has no
  // seller/agency sign; for a seller advert only real buyer words do (re-review 09.12: "…занг занед 904…").
  const sellerish = seller || !!agency;
  const buyerIntent = sellerish ? customerBuyerEvidence(text) : customerCommentIntent(text);
  const early = spamOrHate(text);
  if (early) return { plan: early, buyerIntent, noBuyerLead: sellerish && !buyerIntent };
  // The author wants to buy/see or asks to be called (review 09.12): nothing below may hide or
  // delete it, and its number becomes a lead. A missed advert is cheaper than a buyer lost for good.
  if (buyerIntent) return { plan: null, buyerIntent, noBuyerLead: false };
  // Smear is ONLY hidden (reversible) and a person is told — never deleted (dispatcher decision 09.12).
  if (switches.smear) {
    const smear = detectSmear(text);
    if (smear) return { plan: { category: "smear", steps: ["hide"], reason: smear.reason }, buyerIntent, noBuyerLead: true, note: smear.reason };
  }
  if (agency) {
    // Irreversible removal only with a real phone; a bare @mention or "муроҷиат кунед" is hidden, and
    // "хизматрасонии хуб, @друг муроҷиат кунед" (praise of us) is left to the reply (review 09.12).
    if (agency.phones.length === 0 && commentRecommendsUs(text)) return { plan: null, buyerIntent, noBuyerLead: false };
    return { plan: { category: "agency_ad", steps: agency.phones.length > 0 ? ["delete"] : ["hide"] }, buyerIntent,
      noBuyerLead: true, note: agency.reason };
  }
  // detectSellerOffer: "хонаи фуруши дорем" without the old detector's phone/two-sign threshold (audit A3, 09.12).
  if (seller) {
    const note = advert?.reason ?? "объявление продавца";
    if (!AGENCY_FACTS.rent && looksLikeRentRequest(text)) return { plan: { category: "spam", steps: ["hide"] }, buyerIntent, noBuyerLead: true, note };
    // УДАЛЕНИЕ НЕ ШИРЕ, ЧЕМ ДО 09.12 (диспетчер 23.12, обещание владельцу: новое удаление — только по отдельному рубильнику).
    // Объявление старого детектора (номер и два признака) удаляется, как и было; найденное новым (без номера) — только
    // скрыть и написать продавцу; удалить — лишь если Meta не дала скрыть и включён «удалять, если не дали скрыть».
    return { plan: { category: "seller_ad", steps: advert?.listing ? ["hide", "private_reply", "delete"] : ["hide", "private_reply"] },
      buyerIntent, noBuyerLead: true, note };
  }
  // After the property-advert checks: a seller who also writes "обращайтесь" keeps
  // the seller outreach (DM) instead of a plain removal.
  const ad = switches.smear ? detectForeignAd(text) : null;
  if (ad) {
    // Чужая реклама — только скрыть (её можно вернуть); удалить — лишь по рубильнику «удалять, если не дали скрыть».
    return { plan: { category: "foreign_ad", steps: ["hide"], reason: ad.reason }, buyerIntent,
      noBuyerLead: true, note: ad.reason };
  }
  return { plan: null, buyerIntent, noBuyerLead: false };
}

/**
 * КАКИЕ КАТЕГОРИИ МОЖНО УДАЛИТЬ, ЕСЛИ META НЕ ДАЛА ИХ СКРЫТЬ (охота 22.12.2026: три объявления продавцов остались висеть
 * с `hide:refused`, удаление даже не пробовали). Только реклама: объявление продавца, реклама агентства, чужие услуги.
 * Клевета (решение 09.12: только скрыть), рассылка и мат сюда не входят; покупатель и жалоба до плана не доходят вовсе.
 */
const DELETE_AFTER_REFUSED_HIDE: ReadonlySet<CustomerPublicModerationCategory> = new Set(["seller_ad", "agency_ad", "foreign_ad"]);
export function customerPublicDeleteAfterRefusedHide(plan: CustomerPublicModerationPlan, switches: CustomerPublicModerationSwitches): boolean {
  return switches.deleteAfterRefusedHide && DELETE_AFTER_REFUSED_HIDE.has(plan.category);
}

function spamOrHate(text: string): CustomerPublicModerationPlan | null {
  if (detectSpam(text, { comment: true })) return { category: "spam", steps: ["hide"] };
  if (detectHate(text)) return { category: "abuse", steps: ["delete"] };
  return null;
}

/** Reuses the old seller approach, without unverified buyers or sales promises. */
/** One bot, different brands: only the company name follows the account. */
export function customerSellerPrivateReply(language: "ru" | "tg", brandName?: string | null): string {
  const text = language === "tg"
    ? "Салом! Мо Royal Home, агентии амвол дар Душанбе ҳастем. Эълони фурӯши хонаи шуморо дидем. Агар хоҳед, дар фурӯш кӯмак мекунем. Шартҳои ҳамкориро фаҳмонем?"
    : "Здравствуйте! Это Royal Home, агентство недвижимости в Душанбе. Увидели ваше объявление о продаже. Если хотите, поможем с продажей. Рассказать об условиях сотрудничества?";
  return brandName?.trim() ? brandize(text, brandName) : text;
}
