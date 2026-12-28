/**
 * «Озвучка готова» тому, кто просил (28.12.2026): общие мелочи сообщения (telegram/assistantNarration.ts) и его кнопки
 * (telegram/assistantBot.ts). Отдельный модуль без зависимостей: бот и тесты подменяют assistantNarration.js целиком,
 * а кнопка «Перемонтаж» должна разбираться при любой такой подмене.
 */
/** Кнопка «Перемонтаж» под сообщением: `nrm:<версия>` (4 + 36 байт, предел callback_data Telegram — 64). */
export const NARRATION_REMAKE_CALLBACK = /^nrm:([\da-f-]{36})$/u;

/** Кому сказать «готова»: от чьего имени одобрено или чьё прошлое одобрение применила CRM. */
export const narrationRequesterId = (v: { approveAsId: string | null; approvedById: string | null }) => v.approveAsId ?? v.approvedById;
