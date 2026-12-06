/**
 * ИЗВЕСТНЫЕ НОМЕРА СОБСТВЕННИКОВ ДЛЯ МАСКИ (30.11.2026).
 *
 * Маска номеров (lib/phoneTextMask.ts) узнаёт номер по виду; вторая сетка — номера, которые уже известны из
 * карточек (`Property.ownerContact`). Список всех таких номеров держится в памяти процесса и проверяется в
 * КАЖДОЙ маске (группа Telegram, ответы бота, подписи, сайт) — без протаскивания контакта в сорок вызовов.
 *
 * Номера сотрудников и агентства из списка исключены: иначе концовка подписи и контакты агентов закрывались бы.
 * Обновление — при старте и раз в REFRESH_MS; новая карточка добавляется сразу (addKnownOwnerPhone в записи).
 * Отказ базы — список остаётся прежним, маска работает детектором (не хуже, чем было).
 */
import { prisma } from "../db.js";
import { setKnownOwnerPhones } from "./phoneTextMask.js";
import { PUBLIC_AGENCY_CONTACT } from "./publicAgencyContact.js";
import { logSystemError } from "./systemError.js";
import { describeError } from "./describeError.js";

const REFRESH_MS = 5 * 60_000;
const RETIRED_AGENCY_PHONE = "+992777776001";

export async function refreshKnownOwnerPhones(): Promise<number> {
  const [properties, agents] = await Promise.all([
    prisma.property.findMany({ where: { ownerContact: { not: null } }, select: { ownerContact: true } }),
    prisma.agent.findMany({ select: { phone: true } }),
  ]);
  return setKnownOwnerPhones(
    properties.map((p) => p.ownerContact),
    [PUBLIC_AGENCY_CONTACT.phone, RETIRED_AGENCY_PHONE, ...agents.map((a) => a.phone ?? "")],
  );
}

let timer: NodeJS.Timeout | null = null;

export function startKnownOwnerPhones(): void {
  if (timer) return;
  const run = () =>
    refreshKnownOwnerPhones().catch((err) => {
      void logSystemError("api",`Список номеров собственников для маски не обновился: ${describeError(err)}`, {
        dedupKey: "known-owner-phones-refresh",
      });
    });
  void run();
  timer = setInterval(run, REFRESH_MS);
  timer.unref();
}
