/**
 * МЕТКУ МОДЕЛИ КОД ОТБРАСЫВАЕТ ТОЛЬКО ПРИ ЯВНОМ ПРОТИВОРЕЧИИ В СЛОВАХ КЛИЕНТА (проверка ветки 22.12.2026).
 *
 * Первая версия охоты 22.12 требовала для меток «жалоба», «аренда», «работа» слово из словаря («звон», «иҷора», «кор лозим»).
 * Словарь никогда не полон: «Обещали приехать и не приехали», «Ака бахогузор наомад» (жалоба руководителю не доходила),
 * «Хочу устроиться к вам», «Дар шумо кор кунам» (соискатель получал «купить или продать?» и заявку покупателя),
 * «На месяц квартира», «kiroya xona», «Сдаётся?» (аренда уходила покупателем). Модель как раз и нужна для слов, которых
 * нет в словаре.
 *
 * Правило одно на все три метки: модель предлагает, код снимает метку, только когда слова клиента ей ПРОТИВОРЕЧАТ:
 *  - жалоба: спокойный вопрос «когда позвонят?» без упрёка и срока ожидания, отрицание просьбы («я ничего не просил»), отказ;
 *  - аренда: сумма продажи (от MIN_REAL_PURCHASE_TJS: «нархаш 560 ҳазор» — продавец, не арендатор) или слова купли-продажи
 *    без слов аренды; отказ;
 *  - работа: слова жилья (купить, продать, снять), реклама или предложение чужих услуг («мы делаем рекламу, напишите»), отказ.
 * Исходные ошибки, ради которых проверка появилась (продавцу «с арендой не работаем», рекламе услуг «номер получил»), — как
 * раз противоречия, и они по-прежнему отбрасываются.
 *
 * Новое противоречие — сюда, а не отдельным списком в understand.ts.
 */

import { contactWhenQuestionOnly } from "../complaintGuard.js";
import { customerRoleSignals } from "../customerAgentRole.js";
import { MIN_REAL_PURCHASE_TJS } from "../moneyThresholds.js";
import { extractPrices } from "../priceGuard.js";
import { detectServiceOffer } from "../serviceOfferGuard.js";

export type CheckedModelLabel = "complaint" | "rent" | "job";

/** Что код уже знает о словах клиента (understand.ts::codeFacts). */
export interface ModelLabelFacts {
  /** Свои слова клиента в этом сообщении. */
  own: string;
  refusalOnly: boolean;
  deniesRequest: boolean;
  /** Словарь аренды (ai/rentGuard.ts). */
  rent: boolean;
  /** Словарь найма (ai/customerAgentRecruitmentProtocol.ts). */
  job: boolean;
  spam: boolean;
}

/** Сумма, за которую жильё покупают, а не снимают («560 ҳазор», «65 000$»). */
function saleScaleSum(text: string): boolean {
  return extractPrices(text).some(value => value >= MIN_REAL_PURCHASE_TJS);
}

/**
 * Причина явного противоречия метке модели (для журнала `rejected`) или null — метку принимаем.
 */
export function modelLabelContradiction(label: CheckedModelLabel, facts: ModelLabelFacts): string | null {
  if (facts.refusalOnly) return "refusal";
  if (label === "complaint") {
    if (facts.deniesRequest) return "denies_request";
    if (contactWhenQuestionOnly(facts.own)) return "calm_contact_question";
    return null;
  }
  const role = customerRoleSignals(facts.own);
  const rentWords = facts.rent || role.rent || role.landlord;
  if (label === "rent") {
    if (rentWords) return null;
    if (role.strong === "buyer" || role.strong === "seller") return "buy_sell_words";
    if (saleScaleSum(facts.own)) return "sale_sum";
    return null;
  }
  if (facts.job) return null;
  if (rentWords || role.strong === "buyer" || role.strong === "seller") return "housing_words";
  if (facts.spam) return "spam";
  const offer = detectServiceOffer(facts.own);
  if (offer && offer.reason !== "ищет работу") return "service_offer";
  return null;
}
