/**
 * УДАЛЕНИЕ ПОД ПОСТОМ ПО УМОЛЧАНИЮ НЕ ШИРЕ, ЧЕМ ДО 09.12 (диспетчер 23.12.2026, обещание владельцу: новое удаление чужих
 * комментариев — только по отдельному рубильнику «удалять, если не дали скрыть», выключенному по умолчанию).
 * `mainDeletes` — правило main до переноса PR 601 (те же детекторы, тот же порядок). Тексты синтетические.
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import { prisma } from "../src/db.js";
import { detectSpam } from "../src/lib/incomingSpam.js";
import { detectHate } from "../src/lib/commentHate.js";
import { detectAgencyAd, detectListingAd } from "../src/lib/listingAd.js";
import { looksLikeRentRequest } from "../src/ai/rentGuard.js";
import { AGENCY_FACTS } from "../src/ai/agencyFacts.js";
import {
  CUSTOMER_PUBLIC_MODERATION_CATEGORIES, customerPublicDeleteAfterRefusedHide, customerPublicModerationPlan,
  loadCustomerPublicModerationSwitches,
} from "../src/lib/customerPublicModerationPolicy.js";

const DEFAULTS = { smear: true, deleteAfterRefusedHide: false };

function mainDeletes(text: string): boolean {
  if (detectSpam(text, { comment: true })) return false;
  if (detectHate(text)) return true;
  if (/(?:помоги(?:те)?\s+(?:мне\s+)?продать|продать\s+(?:через\s+вас|вам)|(?:кумак|кӯмак)\s+кунед|бо\s+шумо\s+кор)/iu.test(text)) return false;
  if (detectAgencyAd(text)) return true;
  if (detectListingAd(text)) return AGENCY_FACTS.rent || !looksLikeRentRequest(text);
  return false;
}

const EXAMPLES = [
  "📢 РЕКЛАМА Хизматрасонӣ ё мол доред? Ба WhatsApp муроҷиат кунед. +992 000 000 106",
  "Мехоҳед аз хона нишаста, тавассути телефон кор кунед ва даромади иловагӣ ба даст оред? Ба дастаи мо ҳамроҳ шавед!",
  "Массаж, хиҷома, укол — ҳамаашро дорем, нависед",
  "Не покупайте у них, они все врут и обманывают людей, мошенники",
  "Агентство недвижимости, большой выбор квартир во всех районах, подписывайтесь @dom_example",
  "Агентство недвижимости продаёт квартиры, звоните +992 900 11 22 33",
  "Срочна замини фуруши тарафи калхоз 3сотик хучатош 💯 номер 888000103",
  "Салом катлавани фуруши дорем дар Апачон",
  "Мефурӯшам хонаамро, 3 хонагӣ, 6 ошёна",
  "Сдаю квартиру 2 комнаты, 3000 сомони, звоните 900000001",
  "Пиздец цена",
  "Подпишись и выиграй iPhone, переходи по ссылке bit.ly/x",
  "продаю квартиру, помогите",
  "Хочу купить 2 комнатную, мой номер 900000001",
  "Обещали перезвонить и обманули",
];

afterEach(() => vi.restoreAllMocks());

describe("по умолчанию удаляется только то, что удалял main", () => {
  it.each(EXAMPLES)("%s", (text) => {
    const plan = customerPublicModerationPlan(text, DEFAULTS);
    if (plan?.steps.includes("delete")) expect(mainDeletes(text)).toBe(true);
  });
  it("каждая категория плана представлена примером", () => {
    const seen = new Set(EXAMPLES.map((t) => customerPublicModerationPlan(t, DEFAULTS)?.category).filter(Boolean));
    for (const category of CUSTOMER_PUBLIC_MODERATION_CATEGORIES) expect(seen.has(category), category).toBe(true);
  });
  it("рубильник «удалять, если не дали скрыть» выключен — запасного удаления нет ни у одной категории", () => {
    for (const text of EXAMPLES) {
      const plan = customerPublicModerationPlan(text, DEFAULTS);
      if (plan) expect(customerPublicDeleteAfterRefusedHide(plan, DEFAULTS)).toBe(false);
    }
  });
  it("чужая реклама и объявление без номера — без удаления; объявление с номером и рекламу агентства с номером main удалял", () => {
    expect(customerPublicModerationPlan(EXAMPLES[0]!, DEFAULTS)).toMatchObject({ category: "foreign_ad", steps: ["hide"] });
    expect(customerPublicModerationPlan(EXAMPLES[7]!, DEFAULTS)).toBeNull();
    expect(customerPublicModerationPlan("Хавлии фуруши дорем 6 сотих, @dom_example", DEFAULTS))
      .toMatchObject({ category: "seller_ad", steps: ["hide", "private_reply"] });
    expect(customerPublicModerationPlan(EXAMPLES[6]!, DEFAULTS)?.steps).toContain("delete");
    expect(customerPublicModerationPlan(EXAMPLES[5]!, DEFAULTS)?.steps).toEqual(["delete"]);
  });
});

it("настройки не прочитались — удаления по новому рубильнику нет", async () => {
  vi.spyOn(prisma.settings, "findUnique").mockRejectedValue(new Error("synthetic settings read failure"));
  expect(await loadCustomerPublicModerationSwitches()).toEqual({ smear: true, deleteAfterRefusedHide: false });
});
