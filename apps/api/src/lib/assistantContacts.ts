import { maskPhonesForUnprivileged } from "./phoneTextMask.js";

/**
 * Контакты (номер, ник, ссылка t.me / wa.me) в тексте для помощника — тот же широкий разбор, что у
 * единой маски (lib/phoneTextMask.ts, 30.11.2026): любые разделители, перенос строки, полумаска «9312••567»,
 * два номера вплотную; видны не больше трёх последних цифр (раньше маска «кроме середины» — 7 из 9).
 */
export function maskAssistantContacts(text: string): string {
  return maskPhonesForUnprivileged(text);
}
