import type { ContactFact } from "@royal-home/shared";
import { budgetBounds, budgetPhraseFromBounds, budgetPhraseFromWords } from "./clientBudget.js";
import { clientPlaceAnswer } from "./clientPlace.js";

/**
 * ФАКТЫ ДОСЬЕ «ЧТО ИЩЕТ» — ЧИСТКА НА ЗАПИСИ И НА ЧТЕНИИ (25.12.2026).
 *
 * До этой двери в `facts.buyer` ложилось всё, что сказано в ответ на вопрос: «кучо» как район, ноль как бюджет. Запись
 * чистит `buyerValuesToStore`, а старые строки исправляются при чтении (`readableBuyerFacts`) — базу для этого не
 * переписываем. Читатели: экран досье (contactProfileView.ts), промпт старого бота и телефонного робота
 * (contactProfileMemory.ts), подпись чата (chatInterest.ts), слияние досье (contactProfiles.ts). Новый читатель
 * `facts.buyer` обязан идти сюда: сторож — tests/dossier-junk.test.ts.
 *
 * Записанное сотрудником (src=agent) не трогаем: он видел разговор, а не разбирал слова.
 */
type FactValue = string | number | boolean | null | undefined;

/** Значения хода перед записью: не место и ноль не пишутся, поэтому прежний верный факт остаётся на месте. */
export function buyerValuesToStore(values: Record<string, FactValue>): Record<string, FactValue> {
  const out = { ...values };
  if ("districtName" in out) out.districtName = clientPlaceAnswer(out.districtName);
  if ("budgetMin" in out || "budgetMax" in out) {
    const bounds = budgetBounds(out.budgetMin, out.budgetMax);
    out.budgetMin = bounds.min;
    out.budgetMax = bounds.max;
  }
  if (out.budgetUnrealistic === 0) out.budgetUnrealistic = undefined;
  return out;
}

/** Ключи, под которыми лежит не факт, а мусор (при чтении они исчезают совсем). */
export function junkBuyerKeys(buyer: Record<string, ContactFact>): Set<string> {
  const readable = readableBuyerFacts(buyer);
  return new Set(["districtName", "budgetMin", "budgetMax", "budgetText"].filter(key => buyer[key] && !readable[key]));
}

/** Факты «ищет» для показа и промпта. Вход не меняется. */
export function readableBuyerFacts(buyer: Record<string, ContactFact>): Record<string, ContactFact> {
  const out = { ...buyer };
  const rent = buyer.intent?.v === "rent";
  const machine = (key: string) => (out[key] && out[key].src !== "agent" ? out[key] : undefined);
  /** Сумма, которую нельзя назвать бюджетом, живёт под ключом «называл сумму». */
  const asDoubt = (fact: ContactFact, text: string) => { if (!machine("budgetUnrealistic") && out.budgetUnrealistic) return; out.budgetUnrealistic = { ...fact, v: text }; };

  const place = machine("districtName");
  if (place) {
    const v = clientPlaceAnswer(place.v);
    if (v) out.districtName = { ...place, v };
    else delete out.districtName;
  }

  for (const key of ["budgetMin", "budgetMax", "budgetUnrealistic"]) {
    const v = machine(key)?.v;
    if (typeof v === "number" && v <= 0) delete out[key];
  }
  const unrealistic = machine("budgetUnrealistic");
  if (unrealistic && typeof unrealistic.v === "number") {
    const phrase = budgetPhraseFromBounds(null, unrealistic.v, { rent });
    if (phrase?.doubtful) asDoubt(unrealistic, phrase.text);
  }
  // «От» больше «до»: верим названному позже; в один ход или без дат — «до».
  if (out.budgetMin && out.budgetMax && Number(out.budgetMin.v) > Number(out.budgetMax.v)) {
    const [stale, fresh] = out.budgetMin.at > out.budgetMax.at ? ["budgetMax", "budgetMin"] : ["budgetMin", "budgetMax"];
    if (machine(stale!)) delete out[stale!];
    else if (machine(fresh!)) delete out[fresh!];
  }
  const bounds = budgetBounds(out.budgetMin?.v, out.budgetMax?.v);
  const top = machine("budgetMax") ?? (out.budgetMax ? undefined : machine("budgetMin"));
  if (top && budgetPhraseFromBounds(bounds.min ?? null, bounds.max ?? null, { rent })?.doubtful) {
    asDoubt(top, budgetPhraseFromBounds(bounds.min ?? null, bounds.max ?? null)!.text);
    if (machine("budgetMin")) delete out.budgetMin;
    if (machine("budgetMax")) delete out.budgetMax;
  }

  const words = machine("budgetText");
  if (words) {
    const phrase = budgetPhraseFromWords(words.v, { rent });
    if (phrase && !phrase.doubtful) out.budgetText = { ...words, v: phrase.text };
    else {
      delete out.budgetText;
      if (phrase) asDoubt(words, phrase.text);
    }
  }
  return out;
}
