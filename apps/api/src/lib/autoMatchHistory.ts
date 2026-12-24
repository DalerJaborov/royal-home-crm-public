/**
 * АВТОПОДБОР В ИСТОРИИ КЛИЕНТА — ОДНА ДВЕРЬ (поток Q, 25.12.2026).
 *
 * ФАКТ (замер прода за месяц): большая часть записей хронологии была строками «Автоподбор:
 * появился подходящий объект №…» — десятки на клиента, у некоторых больше сотни.
 * Звонки и разговоры тонули, а каждый читатель истории (карточка, лента, ИИ-сводка,
 * помощник, бот) тратил на эти строки свой предел выборки (take).
 *
 * ТЕПЕРЬ:
 *  - дедуп «этот объект этому клиенту уже предлагали, по такой цене» — таблица
 *    AutoMatchNotice (одна строка на пару), а не строка хронологии на каждый объект;
 *  - в хронологии — ОДНА строка на клиента в день по Душанбе (autoMatchDay), которая
 *    обновляется в течение дня: «Автоподбор: за день подошло 14 объектов: №12, №40, №55
 *    и ещё 11; подешевели 2 объекта: №7, №9». Номера — ссылками (autoMatchItems);
 *  - старые построчные записи не удаляются и не меняются: миграция 20261225070000
 *    завела по суточной строке на каждый их день, а читатели прячут сами старые строки
 *    условием отсюда (foldAutoMatchHistory). Старая строка С ЗАДАЧЕЙ (отложенный
 *    клиент, «Позвонить…») не прячется — задача видна, как и была.
 *
 * ПОРЯДОК: обновление суточной строки НЕ двигает её createdAt. Строка стоит там, где
 * подошёл первый объект дня, и не всплывает над звонками при каждом новом совпадении
 * (подбор идёт весь день и ночным проходом — «всплывающая» строка снова закрыла бы
 * разговоры, ради которых всё и делалось). Второе: «Показать более ранние» идёт
 * курсором (createdAt, id) — стоящая на месте строка не прыгает между страницами.
 *
 * ДВЕ ФОРМЫ ЧТЕНИЯ:
 *  - foldAutoMatchHistory(where) — списки истории (карточка, лента, ИИ, помощник, бот,
 *    Корзина): старые построчные записи без задачи прячутся, суточные видны;
 *  - withoutAutoMatch(where) — «последний контакт», «была ли активность», «последняя
 *    запись назначила задачу»: автоподбор не контакт и не работа агента, прячутся все
 *    его строки (старые и суточные).
 * Сторож: tests/auto-match-history-door.test.ts — новое прямое чтение истории с
 * пределом выборки без одной из этих функций (или явной пометки с причиной) краснит.
 */
import { Prisma } from "../generated/prisma/client.js";
import type { TxClient } from "../db.js";
import { dushanbeDateString } from "./dushanbeTime.js";
import { logTimeline } from "./timeline.js";

/** Префикс текста строк автоподбора (старых и суточных). */
export const AUTO_MATCH_MARKER = "Автоподбор:";

/** Объект в суточной строке. drop — подешевел (повтор по снижению цены). Названия объекта
 *  здесь нет намеренно: снимок текста объекта мимо маски номеров (audit:property-text-mask). */
export interface AutoMatchItem {
  id: string | null;
  shortId: number;
  drop: boolean;
  /** «≈ 300 м от ЦУМа» — когда объект прошёл по желаемому месту клиента. */
  near?: string | null;
}

/** Старая построчная запись автоподбора (до 25.12.2026), не несущая задачи. */
export function legacyAutoMatchRowWhere(): Prisma.InteractionWhereInput {
  return {
    type: "SYSTEM",
    autoMatchDay: null,
    nextAction: null,
    OR: [{ matchNotifiedPriceTjs: { not: null } }, { notes: { startsWith: AUTO_MATCH_MARKER } }],
  };
}

/** Любая строка автоподбора: старая построчная или суточная. */
export function autoMatchRowWhere(): Prisma.InteractionWhereInput {
  return {
    type: "SYSTEM",
    OR: [{ autoMatchDay: { not: null } }, { matchNotifiedPriceTjs: { not: null } }, { notes: { startsWith: AUTO_MATCH_MARKER } }],
  };
}

/** Списки истории: старые построчные записи свёрнуты в суточную строку. */
export function foldAutoMatchHistory(where: Prisma.InteractionWhereInput = {}): Prisma.InteractionWhereInput {
  return { AND: [where, { NOT: legacyAutoMatchRowWhere() }] };
}

/** «Последний контакт» и признаки активности: строки автоподбора не считаются вовсе. */
export function withoutAutoMatch(where: Prisma.InteractionWhereInput = {}): Prisma.InteractionWhereInput {
  return { AND: [where, { NOT: autoMatchRowWhere() }] };
}

/**
 * Читатели ЗАДАЧ по «последней записи» (просрочки и т. п.): строка автоподбора без задачи
 * не считается, а с задачей («Позвонить — появился подходящий объект», отложенный клиент)
 * видна как любая задача — иначе просроченный звонок прятался бы вместе с шумом.
 */
export function withoutTasklessAutoMatch(where: Prisma.InteractionWhereInput = {}): Prisma.InteractionWhereInput {
  return { AND: [where, { NOT: { AND: [autoMatchRowWhere(), { nextAction: null }] } }] };
}

/** То же, что withoutAutoMatch, для сырого SQL: `AND ${withoutAutoMatchSql("i")}`. */
export function withoutAutoMatchSql(alias: string): Prisma.Sql {
  if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(alias)) throw new Error(`withoutAutoMatchSql: недопустимый псевдоним ${alias}`);
  const a = Prisma.raw(`"${alias}"`);
  return Prisma.sql`NOT (${a}."type"::text = 'SYSTEM' AND (${a}."autoMatchDay" IS NOT NULL OR ${a}."matchNotifiedPriceTjs" IS NOT NULL OR ${a}."notes" LIKE ${AUTO_MATCH_MARKER + "%"}))`;
}

/** День по Душанбе как значение колонки DATE (полночь UTC той же даты). */
export function autoMatchDayOf(at: Date): Date {
  return new Date(`${dushanbeDateString(at)}T00:00:00.000Z`);
}

function isOneForm(n: number): boolean {
  return n % 10 === 1 && n % 100 !== 11;
}

function objectsWord(n: number): string {
  if (isOneForm(n)) return "объект";
  if (n % 10 >= 2 && n % 10 <= 4 && (n % 100 < 10 || n % 100 >= 20)) return "объекта";
  return "объектов";
}

function numberList(items: AutoMatchItem[]): string {
  // Ориентир клиента — в скобках (блок E0 гео-плана: «объект рядом с ЦУМом» агенту важнее номера).
  const head = items.slice(0, 3).map((i) => (i.near ? `№${i.shortId} (${i.near})` : `№${i.shortId}`)).join(", ");
  return items.length > 3 ? `${head} и ещё ${items.length - 3}` : head;
}

/**
 * Текст суточной строки. Тот же текст строит миграция 20261225070000 для прошлых дней —
 * меняете здесь, меняйте и там (тест сверяет).
 */
export function autoMatchDigestNotes(items: AutoMatchItem[]): string {
  const fresh = items.filter((i) => !i.drop);
  const drops = items.filter((i) => i.drop);
  const parts: string[] = [];
  if (fresh.length > 0) {
    parts.push(`за день ${isOneForm(fresh.length) ? "подошёл" : "подошло"} ${fresh.length} ${objectsWord(fresh.length)}: ${numberList(fresh)}`);
  }
  if (drops.length > 0) {
    parts.push(`${fresh.length > 0 ? "" : "за день "}${isOneForm(drops.length) ? "подешевел" : "подешевели"} ${drops.length} ${objectsWord(drops.length)}: ${numberList(drops)}`);
  }
  return `${AUTO_MATCH_MARKER} ${parts.join("; ")}`;
}

/** Разбор autoMatchItems из базы: чужой формат не роняет чтение, а даёт пустой список. */
export function parseAutoMatchItems(value: unknown): AutoMatchItem[] {
  if (!Array.isArray(value)) return [];
  const out: AutoMatchItem[] = [];
  for (const raw of value) {
    if (!raw || typeof raw !== "object") continue;
    const r = raw as Record<string, unknown>;
    const shortId = typeof r.shortId === "number" ? r.shortId : Number(r.shortId);
    if (!Number.isInteger(shortId) || shortId <= 0) continue;
    out.push({
      id: typeof r.id === "string" ? r.id : null,
      shortId,
      drop: r.drop === true,
      ...(typeof r.near === "string" && r.near ? { near: r.near } : {}),
    });
  }
  return out;
}

/** Добавить объект в список дня: новый — в конец; уже есть и подешевел — отметка drop. */
export function mergeAutoMatchItem(items: AutoMatchItem[], next: AutoMatchItem): AutoMatchItem[] {
  const idx = items.findIndex((i) => (next.id ? i.id === next.id : i.shortId === next.shortId));
  if (idx < 0) return [...items, next];
  const copy = items.slice();
  copy[idx] = { ...copy[idx], drop: copy[idx].drop || next.drop, ...(next.near ? { near: next.near } : {}) };
  return copy;
}

/**
 * Цена последнего уведомления по каждому клиенту для объекта. Нет ключа — не уведомляли;
 * значение null — уведомляли, цена не сохранена (падение недоказуемо).
 *
 * Запасной путь по старым строкам хронологии — только для пар, которых нет в таблице:
 * строка, записанная старым кодом в окне выката (после миграции, до перезапуска), иначе
 * дала бы повтор. Найденная так пара тут же переносится в таблицу.
 */
export interface LastAutoMatchNotices {
  /** Цена последнего уведомления пары (null — старая строка без цены). */
  last: Map<string, number | null>;
  /** Пары, найденные только по старым строкам: дописать в таблицу ПОД замком клиента. */
  legacy: Map<string, { priceTjs: number | null; at: Date }>;
}

/**
 * Дедуп: последняя цена уведомления по каждому клиенту для объекта. Только ЧИТАЕТ:
 * любая запись, касающаяся строки клиента (внешний ключ AutoMatchNotice→Client берёт
 * FOR KEY SHARE), идёт позже и только под замком клиента (lockAutoMatchClient), иначе две
 * партии с общим клиентом сцепляются с FOR UPDATE задачи отложенному (40P01, тест).
 */
export async function loadLastAutoMatchNotices(tx: TxClient, propertyId: string, clientIds: string[]): Promise<LastAutoMatchNotices> {
  const last = new Map<string, number | null>();
  const legacyPairs = new Map<string, { priceTjs: number | null; at: Date }>();
  if (clientIds.length === 0) return { last, legacy: legacyPairs };
  const notices = await tx.autoMatchNotice.findMany({
    where: { propertyId, clientId: { in: clientIds } },
    select: { clientId: true, priceTjs: true },
  });
  for (const n of notices) last.set(n.clientId, n.priceTjs != null ? Number(n.priceTjs) : null);
  const missing = clientIds.filter((id) => !last.has(id));
  if (missing.length === 0) return { last, legacy: legacyPairs };
  // auto-match-history: запасной путь дедупа по старым строкам, а не чтение истории.
  const legacy = await tx.interaction.findMany({
    where: {
      propertyId,
      clientId: { in: missing },
      type: "SYSTEM",
      autoMatchDay: null,
      OR: [{ matchNotifiedPriceTjs: { not: null } }, { notes: { startsWith: AUTO_MATCH_MARKER } }],
    },
    select: { clientId: true, matchNotifiedPriceTjs: true, createdAt: true },
    orderBy: [{ createdAt: "desc" }, { id: "desc" }],
  });
  for (const row of legacy) {
    if (last.has(row.clientId)) continue;
    const price = row.matchNotifiedPriceTjs != null ? Number(row.matchNotifiedPriceTjs) : null;
    last.set(row.clientId, price);
    legacyPairs.set(row.clientId, { priceTjs: price, at: row.createdAt });
  }
  return { last, legacy: legacyPairs };
}

/** Перенести пару, найденную по старой строке, в таблицу (вызывать под замком клиента). */
export async function healAutoMatchNotice(tx: TxClient, clientId: string, propertyId: string, priceTjs: number | null, at: Date): Promise<void> {
  await tx.autoMatchNotice.upsert({
    where: { clientId_propertyId: { clientId, propertyId } },
    create: { clientId, propertyId, priceTjs, notifiedAt: at },
    update: {},
  });
}

/**
 * Замок клиента автоподбора. ДВУХКЛЮЧЕВОЙ (класс, клиент): у двухключевых замков своё
 * пространство в pg_locks, поэтому хэш клиента не может совпасть ни с замком объекта, ни
 * с одноключевыми замками других функций (hashtext(...) по всему коду).
 *
 * Замок ОБЪЕКТА намеренно остаётся прежним, одноключевым hashtext(propertyId): одно- и
 * двухключевые замки друг друга не исключают, а в минуты выката старый контейнер берёт
 * именно одноключевой. С прежним ключом новый и старый код на один объект по-прежнему
 * идут по очереди, и новый видит старую построчную запись (запасной путь дедупа).
 *
 * Порядок у всех вызывающих один: замок объекта, затем клиенты строго по возрастанию id,
 * и ни одной записи, трогающей строку клиента, до его замка.
 */
export async function lockAutoMatchClient(tx: TxClient, clientId: string): Promise<void> {
  await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext('auto-match-client'), hashtext(${clientId}))`;
}

/** Сравнение id для единого порядка замков клиентов. */
export function compareAutoMatchClientIds(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

/** Запомнить уведомление пары (новое или повтор по снижению цены). */
export async function recordAutoMatchNotice(tx: TxClient, clientId: string, propertyId: string, priceTjs: number, at: Date): Promise<void> {
  await tx.autoMatchNotice.upsert({
    where: { clientId_propertyId: { clientId, propertyId } },
    create: { clientId, propertyId, priceTjs, notifiedAt: at },
    update: { priceTjs, notifiedAt: at },
  });
}

/**
 * Перенос дедупа при слиянии карточек (lib/clientMerge.ts): пара, которая есть у обеих,
 * остаётся одна — более свежая запись (её цена — та, что видел агент последней).
 */
export async function moveAutoMatchNoticesOnMerge(tx: TxClient, from: string, to: string): Promise<void> {
  const target = new Map(
    (await tx.autoMatchNotice.findMany({ where: { clientId: to }, select: { id: true, propertyId: true, notifiedAt: true } })).map((n) => [n.propertyId, n])
  );
  for (const n of await tx.autoMatchNotice.findMany({ where: { clientId: from }, select: { id: true, propertyId: true, notifiedAt: true } })) {
    const existing = target.get(n.propertyId);
    if (!existing) {
      await tx.autoMatchNotice.update({ where: { id: n.id }, data: { clientId: to } });
    } else if (n.notifiedAt > existing.notifiedAt) {
      await tx.autoMatchNotice.delete({ where: { id: existing.id } });
      await tx.autoMatchNotice.update({ where: { id: n.id }, data: { clientId: to } });
    } else {
      await tx.autoMatchNotice.delete({ where: { id: n.id } });
    }
  }
}

/** Суточная строка клиента за день (самая ранняя, если после слияния карточек их две). */
export async function findAutoMatchDigest(tx: TxClient, clientId: string, day: Date) {
  return tx.interaction.findFirst({
    // auto-match-history: сама суточная строка автоподбора.
    where: { clientId, type: "SYSTEM", autoMatchDay: day },
    orderBy: [{ createdAt: "asc" }, { id: "asc" }],
    select: { id: true, autoMatchItems: true, nextAction: true, completedAt: true, taskCancelledAt: true },
  });
}

/** Открытая задача старой построчной записи автоподбора за этот день по Душанбе. */
async function hasOpenLegacyAutoMatchTaskOnDay(tx: TxClient, clientId: string, day: Date): Promise<boolean> {
  const start = new Date(day.getTime() - 5 * 3600_000); // полночь по Душанбе в UTC
  const row = await tx.interaction.findFirst({
    // auto-match-history: проверка задачи старой строки, а не чтение истории.
    where: {
      clientId,
      type: "SYSTEM",
      autoMatchDay: null,
      nextAction: { not: null },
      completedAt: null,
      taskCancelledAt: null,
      createdAt: { gte: start, lt: new Date(start.getTime() + 86_400_000) },
      OR: [{ matchNotifiedPriceTjs: { not: null } }, { notes: { startsWith: AUTO_MATCH_MARKER } }],
    },
    select: { id: true },
  });
  return row != null;
}

/**
 * Объект удаляют НАВСЕГДА (routes/properties/crud.ts, внутри той же транзакции, ДО удаления
 * строки объекта — дедуп уходит каскадом, а по нему и ищем). В суточных строках у объекта
 * обнуляется id: номер остаётся, но ссылки на 404 нет. Открытая задача «Позвонить» на
 * строке, где других живых объектов не осталось, снимается, как раньше снималась задача
 * построчной записи (у неё был propertyId — общий цикл openShowings); остались живые —
 * задача переписывается на первый из них. Без N+1: строки берутся по (clientId, autoMatchDay).
 */
export async function detachPurgedPropertyFromAutoMatch(tx: TxClient, propertyId: string, now: Date): Promise<number> {
  const clientIds = (await tx.autoMatchNotice.findMany({ where: { propertyId }, select: { clientId: true } }))
    .map((n) => n.clientId)
    .sort(compareAutoMatchClientIds);
  if (clientIds.length === 0) return 0;
  // Под замками клиентов: иначе параллельная запись суточной строки, прочитавшая список
  // до нас, вернула бы id удалённого объекта обратно.
  for (const clientId of clientIds) await lockAutoMatchClient(tx, clientId);
  const rows = await tx.interaction.findMany({
    where: { clientId: { in: clientIds }, type: "SYSTEM", autoMatchDay: { not: null } },
    select: { id: true, autoMatchItems: true, nextAction: true, completedAt: true, taskCancelledAt: true },
  });
  let changed = 0;
  for (const row of rows) {
    const items = parseAutoMatchItems(row.autoMatchItems);
    const purged = items.find((i) => i.id === propertyId);
    if (!purged) continue;
    const next = items.map((i) => (i.id === propertyId ? { ...i, id: null } : i));
    const data: Prisma.InteractionUncheckedUpdateInput = { autoMatchItems: next as unknown as Prisma.InputJsonValue };
    // Задача называет объект, с которого началась; трогаем её, только если это удалённый.
    if (row.nextAction && !row.completedAt && !row.taskCancelledAt && row.nextAction.endsWith(`№${purged.shortId}`)) {
      const alive = next.find((i) => i.id != null);
      if (alive) data.nextAction = `Позвонить — появился подходящий объект №${alive.shortId}`;
      else {
        data.nextAction = null;
        data.declinedAt = now;
      }
    }
    await tx.interaction.update({ where: { id: row.id }, data });
    changed++;
  }
  return changed;
}

export interface WriteAutoMatchDigestInput {
  clientId: string;
  /** Держатель карточки — видит строку и задачу в своей работе (П-10). */
  subjectAgentId: string | null;
  item: AutoMatchItem;
  /** Задача отложенному клиенту «Позвонить — …» (не больше одной открытой в день). */
  deferredTask: { nextAction: string; nextActionDate: Date } | null;
  at: Date;
}

/**
 * Записать объект в суточную строку клиента: нет строки за этот день — создать, есть —
 * дописать объект и пересобрать текст (createdAt не трогаем, см. шапку файла).
 *
 * Вызывать ВНУТРИ транзакции автоподбора (под advisory lock объекта). Здесь берётся ещё
 * и лок клиента: два объекта, одновременно подошедших одному клиенту, иначе завели бы
 * две строки за день. Порядок локов везде один (объект, затем клиенты по возрастанию id
 * — так их перебирает lib/propertyMatchFilter.ts), поэтому взаимной блокировки нет.
 *
 * Задача отложенному клиенту живёт на самой суточной строке: заводится, только если у
 * строки ещё не было задачи. Выполненная или снятая сегодня задача второй раз за день
 * не открывается — агент уже звонил по этому поводу, пуш о новом объекте уходит как раньше.
 */
export async function writeAutoMatchDigest(tx: TxClient, input: WriteAutoMatchDigestInput): Promise<{ id: string; created: boolean }> {
  await lockAutoMatchClient(tx, input.clientId);
  const day = autoMatchDayOf(input.at);
  const digest = await findAutoMatchDigest(tx, input.clientId, day);
  // День выката: у отложенного клиента уже может висеть открытая задача старой построчной
  // записи за сегодня — второй «Позвонить» в тот же день не заводим.
  const deferredTask =
    input.deferredTask && !(await hasOpenLegacyAutoMatchTaskOnDay(tx, input.clientId, day)) ? input.deferredTask : null;
  if (!digest) {
    const items = [input.item];
    const created = await logTimeline({
      clientId: input.clientId,
      actor: { kind: "ai", source: "property-match-filter", subjectAgentId: input.subjectAgentId },
      type: "SYSTEM",
      notes: autoMatchDigestNotes(items),
      autoMatchDay: day,
      autoMatchItems: items as unknown as Prisma.InputJsonValue,
      ...(deferredTask ? { nextAction: deferredTask.nextAction, nextActionDate: deferredTask.nextActionDate } : {}),
      tx,
    });
    return { id: created.id, created: true };
  }
  const items = mergeAutoMatchItem(parseAutoMatchItems(digest.autoMatchItems), input.item);
  const data: Prisma.InteractionUncheckedUpdateInput = {
    notes: autoMatchDigestNotes(items),
    autoMatchItems: items as unknown as Prisma.InputJsonValue,
  };
  if (deferredTask && !digest.nextAction && !digest.completedAt && !digest.taskCancelledAt) {
    // Тот же замок и то же правило, что у logTimeline: работа по карточке завершена —
    // задача рождается снятой, а не висит у агента.
    const [assignment] = await tx.$queryRaw<Array<{ assignmentCompletedAt: Date | null }>>`
      SELECT "assignmentCompletedAt" FROM "Client" WHERE id = ${input.clientId} FOR UPDATE`;
    data.nextAction = deferredTask.nextAction;
    data.nextActionDate = deferredTask.nextActionDate;
    if (assignment?.assignmentCompletedAt) data.taskCancelledAt = new Date();
    if (input.subjectAgentId) data.subjectAgentId = input.subjectAgentId;
  }
  await tx.interaction.update({ where: { id: digest.id }, data });
  return { id: digest.id, created: false };
}
