/**
 * ОТМЕТИТЬ ЗАЩИЩЁННУЮ УЧЁТКУ ВЛАДЕЛЬЦА (разовый, 29.11.2026).
 *
 * `Agent.isOwner` закрывает учётку от чужой руки (lib/staffAdmin.ts::forbiddenProtectedTarget):
 * её не отключить, не удалить, не лишить прав, не сменить телефон-логин и не сбросить 2FA —
 * ни директору в CRM, ни через Шабнам. Через форму и API флаг не ставится намеренно: иначе
 * директор мог бы снять его и дальше делать что угодно. Поэтому — только этот скрипт на сервере.
 *
 * ЗАПУСК (из apps/api, там же .env с DATABASE_URL):
 *     npx tsx scripts/mark-owner-account.ts --phone +992XXXXXXXXX            — показать, кого отметит
 *     npx tsx scripts/mark-owner-account.ts --phone +992XXXXXXXXX --apply    — отметить
 *     npx tsx scripts/mark-owner-account.ts --phone +992XXXXXXXXX --unset --apply — снять отметку
 *     npx tsx scripts/mark-owner-account.ts --list                            — кто отмечен сейчас
 *
 * На проде — только с отдельным «да» владельца на эту операцию. Номер в выводе маскируется.
 */
import { staffPhoneLookupForms } from "@royal-home/shared";
import { prisma } from "../src/db.js";

const args = process.argv.slice(2);
const flag = (name: string) => args.includes(name);
const value = (name: string) => {
  const i = args.indexOf(name);
  return i >= 0 ? args[i + 1] : undefined;
};
const mask = (phone: string) => (phone.length > 4 ? `${phone.slice(0, 4)}•••••${phone.slice(-4)}` : "•••");

async function main() {
  if (flag("--list")) {
    const owners = await prisma.agent.findMany({ where: { isOwner: true }, select: { id: true, fullName: true, phone: true, role: true, isActive: true } });
    if (owners.length === 0) console.log("Защищённых учёток нет.");
    for (const o of owners) console.log(`• ${o.fullName} (${o.role}, ${o.isActive ? "активна" : "отключена"}) ${mask(o.phone)} id=${o.id}`);
    return;
  }
  const phone = value("--phone");
  if (!phone) {
    console.error("Укажите --phone +992XXXXXXXXX (или --list).");
    process.exitCode = 2;
    return;
  }
  const agent = await prisma.agent.findFirst({
    where: { phone: { in: staffPhoneLookupForms(phone) } },
    select: { id: true, fullName: true, phone: true, role: true, isActive: true, isOwner: true },
  });
  if (!agent) {
    console.error("Сотрудник с таким телефоном не найден.");
    process.exitCode = 1;
    return;
  }
  const next = !flag("--unset");
  console.log(`${agent.fullName} (${agent.role}) ${mask(agent.phone)}: isOwner ${agent.isOwner} → ${next}`);
  if (agent.isOwner === next) {
    console.log("Менять нечего.");
    return;
  }
  if (!flag("--apply")) {
    console.log("Пробный прогон. Добавьте --apply, чтобы записать.");
    return;
  }
  await prisma.agent.update({ where: { id: agent.id }, data: { isOwner: next } });
  await prisma.auditLog.create({
    data: {
      action: next ? "AGENT_OWNER_MARKED" : "AGENT_OWNER_UNMARKED",
      entityType: "Agent",
      entityId: agent.id,
      agentName: "server-script",
      meta: { script: "mark-owner-account.ts" },
    },
  });
  console.log("Записано.");
}

main()
  .catch((err) => {
    console.error(err);
    process.exitCode = 1;
  })
  .finally(() => prisma.$disconnect());
