import { brandize } from "../ai/brandPattern.js";
import { prisma } from "../db.js";
import { detectSpam } from "./incomingSpam.js";
import { detectHate } from "./commentHate.js";
import { detectAgencyAd, detectListingAd } from "./listingAd.js";
import { looksLikeRentRequest } from "../ai/rentGuard.js";
import { AGENCY_FACTS } from "../ai/agencyFacts.js";
import { detectForeignAd, detectSellerOffer, detectSmear } from "./publicCommentAbuse.js";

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
}
export async function loadCustomerPublicModerationSwitches(): Promise<CustomerPublicModerationSwitches> {
  const s = await prisma.settings.findUnique({ where: { id: "singleton" }, select: { commentSmearModerationEnabled: true } });
  return { smear: s?.commentSmearModerationEnabled ?? true };
}

/** Existing conservative classifiers, not a model's permission to delete.
 * Seller adverts are hidden before DM; irreversible removal follows its receipt.
 * Criticism/direct seller requests are not advertisements.
 * Smear (09.12.2026): hidden (reversible) and shown to staff; deleted only when
 * the text carries a competitor's number/link. Foreign business adverts likewise. */
export function customerPublicModerationPlan(text: string, switches: CustomerPublicModerationSwitches): CustomerPublicModerationPlan | null {
  if (detectSpam(text, { comment: true })) return { category: "spam", steps: ["hide"] };
  if (detectHate(text)) return { category: "abuse", steps: ["delete"] };
  if (switches.smear) {
    const smear = detectSmear(text);
    if (smear) return { category: "smear", steps: smear.contact ? ["hide", "delete"] : ["hide"], reason: smear.reason };
  }
  // Old advert detector only exempted '?'. A direct request remains a lead even
  // when the person gives a full description and forgets the question mark.
  if (/(?:помоги(?:те)?\s+(?:мне\s+)?продать|продать\s+(?:через\s+вас|вам)|(?:кумак|кӯмак)\s+кунед|бо\s+шумо\s+кор)/iu.test(text)) return null;
  if (detectAgencyAd(text)) return { category: "agency_ad", steps: ["delete"] };
  // detectSellerOffer: "хонаи фуруши дорем" without the old detector's phone/two-sign threshold (audit A3, 09.12).
  if (detectListingAd(text) || (switches.smear && detectSellerOffer(text))) {
    if (!AGENCY_FACTS.rent && looksLikeRentRequest(text)) return { category: "spam", steps: ["hide"] };
    return { category: "seller_ad", steps: ["hide", "private_reply", "delete"] };
  }
  // After the property-advert checks: a seller who also writes "обращайтесь" keeps
  // the seller outreach (DM) instead of a plain removal.
  const ad = switches.smear ? detectForeignAd(text) : null;
  if (ad) return { category: "foreign_ad", steps: ad.contact ? ["hide", "delete"] : ["hide"], reason: ad.reason };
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
