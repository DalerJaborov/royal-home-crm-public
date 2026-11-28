import { prisma, type TxClient } from "../db.js";
import { automationSwitchOn } from "./automationSwitches.js";
import { enqueueDirectorAlert } from "./directorAlertQueue.js";
import { logSystemError } from "./systemError.js";
import { DIRECTOR_STEP_LABELS, directorRuleHealth, isDirectorRuleStepKey, type DirectorRuleHealth } from "./botDirectorRules.js";

/**
 * СИГНАЛ «ПОПРАВКА ДИРЕКТОРА ПЕРЕСТАЛА ДЕЙСТВОВАТЬ» (ревью #525, п.6; 29.11.2026, docs/bot-director-control.md).
 *
 * Вшитую фразу шага поменяли в коде, а поправка в базе под неё больше не подходит: бот молча говорит вшитой фразой
 * (`loadActiveDirectorRules` такую поправку пропускает), и директор об этом не узнаёт. Или поправка действует, но её
 * контрольные примеры звучат иначе, чем директор видел при включении. Здесь — раз в полчаса (cron.ts) проверить все
 * действующие поправки той же функцией, что и экран (`directorRuleHealth`), и сказать директору и администратору одним
 * уведомлением штатной очередью руководству (колокольчик сразу, звонок телефона в часы алармов): какая поправка, почему,
 * что сделать.
 *
 * ОДИН РАЗ НА ПОПРАВКУ И ВЕРСИЮ ФРАЗЫ: отпечаток состояния (`signalKey`) записывается в строку поправки в той же
 * транзакции, что и уведомление, условной записью «если ещё не этот отпечаток» — два процесса не пошлют дважды, а
 * несработавшая очередь откатывает отметку (следующий тик попробует снова). Поправка снова здорова — отметка снимается,
 * и новая поломка будет сказана заново. Только сотрудникам, клиентам ничего не отправляется.
 *
 * Рубильники: `botDirectorRuleBrokenAlertEnabled` (выключен — ничего не делаем) и `botDirectorRulesEnabled` (поправки
 * выключены целиком — ни одна не действует, говорить не о чем).
 */

const SETTINGS_URL = "/settings?tab=bot&task=answers";
const ROW_LIMIT = 200;

export interface DirectorRuleHealthTickResult {
  action: "off" | "rules-off" | "checked";
  checked: number;
  signaled: number;
  cleared: number;
}

/** Текст уведомления — отдельно, чтобы тест видел слова целиком. */
export function directorRuleHealthAlertText(rule: { number: number; stepKey: string }, health: DirectorRuleHealth): { title: string; body: string } {
  const label = isDirectorRuleStepKey(rule.stepKey) ? DIRECTOR_STEP_LABELS[rule.stepKey] : "шаг, которого больше нет";
  const why = health.problems.slice(0, 2).join(" ");
  if (health.state === "broken") {
    return {
      title: `Поправка бота №${rule.number} не действует`,
      body: `Поправка №${rule.number} («${label}») перестала действовать после обновления бота: ${why} Сейчас бот говорит здесь ` +
        `своей обычной фразой. Что сделать: перепишите поправку (Шабнам: «перепиши поправку №${rule.number}») или выключите её ` +
        `и верните прежнюю (Шабнам: «откати поправку №${rule.number}»).`,
    };
  }
  return {
    title: `Поправка бота №${rule.number} звучит иначе`,
    body: `Поправка №${rule.number} («${label}») действует, но после обновления бота звучит не так, как вы видели при включении: ${why}. ` +
      `Если так и надо, ничего делать не нужно. Иначе перепишите поправку (Шабнам: «перепиши поправку №${rule.number}») или откатите её.`,
  };
}

/**
 * Один проход. Ничего не бросает наружу из-за одной поправки: её сбой — в журнал, остальные проверяются дальше.
 * `switches` — откуда читать рубильники (тест читает их в своей транзакции с откатом, не трогая общую строку настроек).
 */
export async function runDirectorRuleHealthTick(switches: Pick<TxClient, "settings"> = prisma): Promise<DirectorRuleHealthTickResult> {
  if (!(await automationSwitchOn("botDirectorRuleBrokenAlertEnabled", switches))) return { action: "off", checked: 0, signaled: 0, cleared: 0 };
  if (!(await automationSwitchOn("botDirectorRulesEnabled", switches))) return { action: "rules-off", checked: 0, signaled: 0, cleared: 0 };
  const rows = await prisma.botDirectorRule.findMany({ where: { status: "ACTIVE" }, orderBy: { number: "asc" }, take: ROW_LIMIT,
    select: { id: true, number: true, stepKey: true, mode: true, textRu: true, textTg: true, controls: true, brokenSignalKey: true } });
  return { action: "checked", checked: rows.length, ...(await processDirectorRuleHealthRows(rows)) };
}

export interface DirectorRuleHealthRow {
  id: string; number: number; stepKey: string; mode: string; textRu: string | null; textTg: string | null; controls: unknown;
  brokenSignalKey: string | null;
}

/** Разбор строк без рубильников и выборки — его зовёт тик; отдельно, чтобы тест не зависел от чужих поправок в базе. */
export async function processDirectorRuleHealthRows(rows: readonly DirectorRuleHealthRow[]): Promise<{ signaled: number; cleared: number }> {
  let signaled = 0;
  const healed: string[] = [];
  for (const row of rows) {
    const health = directorRuleHealth(row);
    if (!health.signalKey) {
      if (row.brokenSignalKey) healed.push(row.id);
      continue;
    }
    if (row.brokenSignalKey === health.signalKey) continue;
    try {
      if (await signalOnce(row, health)) signaled++;
    } catch (error) {
      void logSystemError("ai", `Сигнал о поправке директора №${row.number} не поставлен: ${error instanceof Error ? error.message : String(error)}`.slice(0, 500),
        { dedupKey: `director-rule-health-signal:${row.id}` });
    }
  }
  let cleared = 0;
  if (healed.length) {
    cleared = (await prisma.botDirectorRule.updateMany({ where: { id: { in: healed }, brokenSignalKey: { not: null } }, data: { brokenSignalKey: null } })).count;
  }
  return { signaled, cleared };
}

/** Отметка и уведомление — одной транзакцией; отметку ставит только первый, кто её не видел. */
async function signalOnce(row: { id: string; number: number; stepKey: string }, health: DirectorRuleHealth): Promise<boolean> {
  const key = health.signalKey!;
  return prisma.$transaction(async (tx) => {
    const claimed = await tx.botDirectorRule.updateMany({
      where: { id: row.id, status: "ACTIVE", OR: [{ brokenSignalKey: null }, { brokenSignalKey: { not: key } }] },
      data: { brokenSignalKey: key },
    });
    if (!claimed.count) return false;
    const queued = await enqueueDirectorAlert({ ...directorRuleHealthAlertText(row, health), url: SETTINGS_URL, kind: "oversight",
      level: "APPROVAL", tag: `director-rule-health-${row.id}`, recipientRoles: ["DIRECTOR", "ADMIN"] }, tx);
    if (!queued) throw new Error("очередь уведомлений руководству недоступна");
    return true;
  });
}
