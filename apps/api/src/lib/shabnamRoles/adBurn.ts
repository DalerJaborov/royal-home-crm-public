import { sendStaffNotice } from "../../telegram/staffNotice.js";
import { escapeHtml } from "../../telegram/assistantReply.js";
import { automationSwitchOn } from "../automationSwitches.js";
import { dushanbeWallClock } from "../dushanbeTime.js";
import { logSystemError } from "../systemError.js";
import { plainHumanText } from "./plainText.js";
import { subscribersOf } from "./subscriptions.js";

/**
 * «РЕКЛАМА ТРАТИТ, А ЗАЯВОК НЕТ» ГОЛОСОМ ШАБНАМ (28.11.2026, бриф A2 п.6). Правила не дублируются: сигналы
 * считает прежняя проверка lib/ads/adAlerts.ts (цена обращения выросла вдвое, деньги без отдачи), а сюда приходят
 * готовые тексты — Шабнам пересказывает их в личку тем, кто подписан («реклама тратит без заявок»: директор и
 * маркетолог по умолчанию). Прежний аларм в колокольчик остаётся. Не чаще раза в неделю на человека.
 */
export async function mirrorAdAlertsToShabnam(alerts: Array<{ title: string; body: string }>, now = new Date()): Promise<number> {
  try {
    if (alerts.length === 0 || !(await automationSwitchOn("shabnamAdBurnEnabled"))) return 0;
    // Раз в неделю на человека (как в подписи рубильника): неделя с понедельника по Душанбе.
    const week = Math.floor((dushanbeWallClock(now).getTime() / 86_400_000 + 3) / 7);
    const text = plainHumanText([
      "📣 Посмотрела рекламу за неделю, есть что поправить.",
      ...alerts.map((a) => `👀 <b>${escapeHtml(a.title)}</b>\n${escapeHtml(a.body)}`),
      "Могу показать по объектам: спросите «как работает реклама».",
    ].join("\n\n"));
    let sent = 0;
    for (const r of await subscribersOf("ad_burn")) {
      const status = await sendStaffNotice({ agentId: r.id, kind: "shabnam_ad_burn", html: text, dedupKey: `shabnam-ad-burn:w${week}:${r.id}`, subject: "Реклама без отдачи" });
      if (status === "sent") sent++;
    }
    return sent;
  } catch (err) {
    void logSystemError("ads", `Шабнам не пересказала сигналы рекламы: ${String(err)}`, { dedupKey: "shabnam-ad-burn" });
    return 0;
  }
}
