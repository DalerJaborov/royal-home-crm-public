import { brandize } from "../ai/brandPattern.js";
import { prisma } from "../db.js";
import { detectSpam } from "./incomingSpam.js";
import { detectHate } from "./commentHate.js";
import { detectAgencyAd, detectListingAd } from "./listingAd.js";
import { looksLikeRentRequest } from "../ai/rentGuard.js";
import { AGENCY_FACTS } from "../ai/agencyFacts.js";
import { commentRecommendsUs, customerCommentIntent, detectForeignAd, detectSellerOffer, detectSmear } from "./publicCommentAbuse.js";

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
 * Smear (09.12.2026): hidden (reversible) and shown to staff, never deleted. Foreign business
 * adverts: deleted only with a strong advert sign AND a competitor's contact, otherwise hidden. */
export function customerPublicModerationPlan(text: string, switches: CustomerPublicModerationSwitches): CustomerPublicModerationPlan | null {
  if (detectSpam(text, { comment: true })) return { category: "spam", steps: ["hide"] };
  if (detectHate(text)) return { category: "abuse", steps: ["delete"] };
  // The author wants to buy/rent/see or asks to be called (review 09.12): nothing below may hide or
  // delete it, and its number becomes a lead (messengers/comments.ts). A missed advert is cheaper
  // than a buyer lost for good.
  if (customerCommentIntent(text)) return null;
  // Smear is ONLY hidden (reversible) and a person is told — never deleted (dispatcher decision 09.12).
  if (switches.smear) {
    const smear = detectSmear(text);
    if (smear) return { category: "smear", steps: ["hide"], reason: smear.reason };
  }
  // Old advert detector only exempted '?'. A direct request remains a lead even
  // when the person gives a full description and forgets the question mark.
  if (/(?:помоги(?:те)?\s+(?:мне\s+)?продать|продать\s+(?:через\s+вас|вам)|(?:кумак|кӯмак)\s+кунед|(?:ёр[ӣи]|ёри)\s+д[иӣ][ҳх]ед|бо\s+шумо\s+кор)/iu.test(text)) return null;
  const agency = detectAgencyAd(text);
  // Irreversible removal only with a real phone; a bare @mention or "муроҷиат кунед" is hidden, and
  // "хизматрасонии хуб, @друг муроҷиат кунед" (praise of us) is left to the reply (review 09.12).
  if (agency && agency.phones.length === 0 && commentRecommendsUs(text)) return null;
  if (agency) return { category: "agency_ad", steps: agency.phones.length > 0 ? ["delete"] : ["hide"] };
  // detectSellerOffer: "хонаи фуруши дорем" without the old detector's phone/two-sign threshold (audit A3, 09.12).
  if (detectListingAd(text) || (switches.smear && detectSellerOffer(text))) {
    if (!AGENCY_FACTS.rent && looksLikeRentRequest(text)) return { category: "spam", steps: ["hide"] };
    return { category: "seller_ad", steps: ["hide", "private_reply", "delete"] };
  }
  // After the property-advert checks: a seller who also writes "обращайтесь" keeps
  // the seller outreach (DM) instead of a plain removal.
  const ad = switches.smear ? detectForeignAd(text) : null;
  if (ad) return { category: "foreign_ad", steps: ad.deletable ? ["hide", "delete"] : ["hide"], reason: ad.reason };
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
