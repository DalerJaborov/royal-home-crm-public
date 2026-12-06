import { prisma } from "../db.js";
import { staffNameKeys } from "../ai/staffNameGuard.js";
import { automationSwitchOn } from "./automationSwitches.js";

/**
 * Имена действующих сотрудников для сторожа «имя сотрудника — не имя клиента» (ai/staffNameGuard.ts). Рубильник
 * `cardFillStaffNameGuardEnabled` выключен — пустой набор, то есть поведение до 06.12.2026. Сбой чтения — тоже пустой
 * набор: автозаполнение не должно падать из-за сторожа, а промах сторожа не хуже прежнего поведения.
 */
export async function activeStaffNameKeys(): Promise<Set<string>> {
  try {
    if (!await automationSwitchOn("cardFillStaffNameGuardEnabled")) return new Set();
    const staff = await prisma.agent.findMany({ where: { isActive: true }, select: { fullName: true }, take: 500 });
    return staffNameKeys(staff.map(s => s.fullName));
  } catch (err) {
    console.error("[staff-name-guard] имена сотрудников не прочитаны:", err instanceof Error ? err.message : err);
    return new Set();
  }
}
