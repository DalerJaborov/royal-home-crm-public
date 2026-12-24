/**
 * Длина СМС в частях: правило одно на API и экран, лежит в packages/shared/src/smsLength.ts
 * (кириллица и «ҷ ӯ №» — 70 знаков на часть, дальше по 67; латиница — 160/153). Здесь только дверь для API.
 */
export { smsLength, smsFitsOnePart, pickOnePartText, SMS_UCS2_SINGLE, SMS_UCS2_MULTI, SMS_GSM7_SINGLE, SMS_GSM7_MULTI, type SmsLength } from "@royal-home/shared";
