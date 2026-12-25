/**
 * ТАБЛИЦА «ЧЕЙ КАКОЙ НОМЕР» (ревью #653, третий круг): одна на все три пути — первичный приём, правка сообщения, сторож.
 * {X} — свой номер клиента, {F} — номер знакомого, {Y} — ещё один номер без метки (тоже свой). Синтетика, без живых данных.
 */
export type PhoneRolesCase = { text: string; own: Array<"X" | "Y">; other: Array<"F"> };

export const PHONE_ROLES_TABLE: readonly PhoneRolesCase[] = [
  // Русский: «мой» до, метка знакомого до, оба порядка.
  { text: "Хочу купить квартиру. Мой номер {X}, а это номер брата {F}", own: ["X"], other: ["F"] },
  { text: "Хочу купить квартиру. Номер брата {F}, мой номер {X}", own: ["X"], other: ["F"] },
  // Без «мой»: номер без метки рядом с чужим — свой.
  { text: "Хочу купить квартиру. {X}, а это номер брата {F}", own: ["X"], other: ["F"] },
  { text: "Номер мамы {F}, мой {X}", own: ["X"], other: ["F"] },
  { text: "Это брата {F}, а мой {X}", own: ["X"], other: ["F"] },
  // Метка после номера.
  { text: "{X} мой, {F} брата", own: ["X"], other: ["F"] },
  { text: "{F} брата, {X} мой", own: ["X"], other: ["F"] },
  // Три номера: свой, брата, ещё один без метки.
  { text: "Мой номер {X}, номер брата {F}, ещё {Y}", own: ["X", "Y"], other: ["F"] },
  // Таджикский.
  { text: "Мехоҳам хона харам. Рақами ман {X}, рақами бародарам {F}", own: ["X"], other: ["F"] },
  { text: "Рақами бародарам {F}, рақами ман {X}", own: ["X"], other: ["F"] },
  { text: "{X}, ин рақами бародарам {F}", own: ["X"], other: ["F"] },
  { text: "Рақами модарам {F}, худам {X}", own: ["X"], other: ["F"] },
  { text: "{X} худам, {F} бародарам", own: ["X"], other: ["F"] },
  { text: "Рақами ман {X}, рақами бародарам {F}, боз {Y}", own: ["X", "Y"], other: ["F"] },
];

/** Два номера без меток — не делим: решает обычное правило хода. */
export const PHONE_ROLES_UNLABELED = ["{X}, {Y}", "{X} ва {Y}"] as const;

export function fillPhoneRoles(text: string, phones: { X: string; F: string; Y: string }): string {
  return text.replace("{X}", phones.X).replace("{F}", phones.F).replace("{Y}", phones.Y);
}
