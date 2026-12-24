/**
 * ДЛИНА СМС В ЧАСТЯХ — ОДНА ДВЕРЬ НА API И ЭКРАН (24.12.2026).
 *
 * Провайдер берёт деньги за каждую часть. Латиница и цифры (набор GSM-7): 160 знаков в одной части, в длинном
 * сообщении по 153. Кириллица, таджикские «ҷ ӯ ғ қ ҳ ӣ», «№», длинное тире, эмодзи (набор UCS-2): 70 знаков в одной
 * части, в длинном по 67. Один знак вне GSM-7 переводит ВСЁ сообщение в UCS-2.
 * Считаем в единицах провайдера: знаки расширения GSM-7 («^ { } \ [ ~ ] | €») занимают две, знаки вне базовой
 * плоскости (эмодзи) в UCS-2 — тоже две.
 */

export const SMS_GSM7_SINGLE = 160;
export const SMS_GSM7_MULTI = 153;
export const SMS_UCS2_SINGLE = 70;
export const SMS_UCS2_MULTI = 67;

const GSM7_BASIC = new Set(
  "@£$¥èéùìòÇ\nØø\rÅåΔ_ΦΓΛΩΠΨΣΘΞ\u001bÆæßÉ !\"#¤%&'()*+,-./0123456789:;<=>?¡ABCDEFGHIJKLMNOPQRSTUVWXYZÄÖÑÜ§¿abcdefghijklmnopqrstuvwxyzäöñüà".split("")
);
const GSM7_EXT = new Set("^{}\\[~]|€".split(""));

export type SmsEncoding = "GSM7" | "UCS2";

export interface SmsLength {
  encoding: SmsEncoding;
  /** Сколько единиц провайдер насчитает в тексте. */
  units: number;
  /** Знаков для человека (эмодзи — один знак). */
  chars: number;
  /** Сколько частей будет оплачено. 0 — текст пустой. */
  parts: number;
  /** Сколько единиц влезает в одну часть при этой кодировке. */
  singleLimit: number;
}

export function smsLength(text: string): SmsLength {
  const chars = [...text];
  let gsmUnits = 0;
  let gsm = true;
  for (const ch of chars) {
    if (GSM7_BASIC.has(ch)) gsmUnits += 1;
    else if (GSM7_EXT.has(ch)) gsmUnits += 2;
    else {
      gsm = false;
      break;
    }
  }
  if (gsm) {
    const parts = gsmUnits === 0 ? 0 : gsmUnits <= SMS_GSM7_SINGLE ? 1 : Math.ceil(gsmUnits / SMS_GSM7_MULTI);
    return { encoding: "GSM7", units: gsmUnits, chars: chars.length, parts, singleLimit: SMS_GSM7_SINGLE };
  }
  const units = text.length; // UTF-16: эмодзи считается за две единицы, как у провайдера
  const parts = units === 0 ? 0 : units <= SMS_UCS2_SINGLE ? 1 : Math.ceil(units / SMS_UCS2_MULTI);
  return { encoding: "UCS2", units, chars: chars.length, parts, singleLimit: SMS_UCS2_SINGLE };
}

/** Влезает ли текст в одну часть. */
export function smsFitsOnePart(text: string): boolean {
  return smsLength(text).parts <= 1;
}

/**
 * Из вариантов текста, от полного к краткому, первый, что влезает в одну часть. Ни один не влез — самый короткий
 * по числу единиц (его и отправляем: потеря смысла хуже лишней части).
 */
export function pickOnePartText(variants: readonly string[]): string {
  const clean = variants.filter((v) => v.trim().length > 0);
  if (clean.length === 0) return "";
  const fit = clean.find((v) => smsFitsOnePart(v));
  if (fit !== undefined) return fit;
  return [...clean].sort((a, b) => smsLength(a).units - smsLength(b).units)[0]!;
}
