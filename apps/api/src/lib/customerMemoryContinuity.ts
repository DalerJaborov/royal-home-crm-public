import type { CustomerFence } from "@royal-home/shared";
import { prisma, type TxClient } from "../db.js";
import { automationSwitchOn } from "./automationSwitches.js";

/**
 * ОДНА ДВЕРЬ «ПАМЯТЬ ПЕРЕЖИВАЕТ РЕВИЗИЮ ПРИВЯЗКИ» (поток V, 24.12.2026).
 *
 * Триггеры базы поднимают `bindingRevision` (и `ownershipEpoch`) обращения, когда клиенту назначили другого агента,
 * завели заявку (карточка привязалась к чату), карточку убрали в Корзину или вернули, сотрудник привязал чат к карточке.
 * Прошлые реплики сверялись с текущей ревизией на равенство — бот терял переписку и переспрашивал.
 *
 * Здесь — только ТЕКСТ прошлого (слова клиента, доставленные ответы бота, показанные варианты, на какой вопрос бота
 * отвечает клиент): то же обращение, чат, канал, аккаунт и собеседник (проверяет вызывающий), ревизии не уменьшились и
 * не было «разрыва памяти» (таблица CustomerMemoryBreak, пишут триггеры миграции 20261225043000): сменился сам
 * собеседник, канал, аккаунт или тема, либо карточку удалили насовсем. Замена карточки, слияние карточек и досье,
 * Корзина — НЕ разрыв: читатели берут только реплики этого чата с этим собеседником, чужие слова туда не попадают.
 * Досье и карточка (по clientId / contactProfileId) через эту дверь не читаются вовсе. Права на действия, согласия, отправку и исполнение прошлых входов сюда НЕ ходят: они
 * по-прежнему требуют точного равенства ревизий (customerExactFenceMatches и сверки самих дверей действий).
 *
 * Рубильник `botMemoryAcrossCardChangesEnabled` (ВКЛ): выключен — прежнее равенство. Сбой чтения не глушится.
 * Сторож: tests/customer-memory-continuity-guard.test.ts — читатели памяти не сверяют эти ревизии на равенство сами,
 * а импортировать эту дверь и customerMemoryFenceMatches могут только читатели памяти из явного списка.
 */
export type CustomerMemoryFloor = Readonly<{ inquiryId: string; continuity: boolean; floorBindingRevision: string }>;

/** Порог памяти обращения: последняя ревизия привязки, на которой сменился собеседник или карточку удалили насовсем (или "0"). */
export async function readCustomerMemoryFloor(inquiryId: string, db: TxClient | typeof prisma = prisma): Promise<CustomerMemoryFloor> {
  // Без перехвата ошибок: внутри транзакции сбой чтения всё равно портит её целиком, а «молча как раньше» было бы
  // ложью. Сбой базы роняет ход, и он повторяется штатно, как при любом другом сбое чтения в этом же ходе.
  if (!(await automationSwitchOn("botMemoryAcrossCardChangesEnabled", db))) return { inquiryId, continuity: false, floorBindingRevision: "0" };
  const [row] = await db.$queryRaw<Array<{ floor: string | null }>>`SELECT MAX("bindingRevision")::text AS "floor"
    FROM "CustomerMemoryBreak" WHERE "inquiryId"=${inquiryId}`;
  return { inquiryId, continuity: true, floorBindingRevision: row?.floor ?? "0" };
}

/** Только отношение двух ревизий: прошлая реплика (old) против текущего обращения. Не право и не согласие. */
export function customerMemoryRevisionsContinue(old: Pick<CustomerFence, "inquiryId" | "bindingRevision" | "ownershipEpoch">,
  current: Pick<CustomerFence, "inquiryId" | "bindingRevision" | "ownershipEpoch">, floor: CustomerMemoryFloor): boolean {
  if (old.inquiryId !== current.inquiryId || floor.inquiryId !== current.inquiryId) return false;
  if (!floor.continuity) return old.bindingRevision === current.bindingRevision && old.ownershipEpoch === current.ownershipEpoch;
  try {
    const binding = BigInt(old.bindingRevision);
    return binding <= BigInt(current.bindingRevision) && BigInt(old.ownershipEpoch) <= BigInt(current.ownershipEpoch) &&
      binding >= BigInt(floor.floorBindingRevision);
  } catch { return false; }
}
