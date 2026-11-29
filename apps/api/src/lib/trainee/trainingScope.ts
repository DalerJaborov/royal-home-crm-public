/**
 * УЧЕБНЫЕ КЛИЕНТЫ И СТАЖЁР — В ОДНОЙ ДВЕРИ БАЗЫ (режим «Стажёр», 29.11.2026,
 * docs/trainee-mode-design-2026-11-29.md, п. 3 и 4).
 *
 * Почему здесь, а не в каждом месте. Мест, которые назначают клиента агенту, около тридцати,
 * а мест, которые считают клиентов в отчётах, баллах, итоге дня и рекламе, около девяноста.
 * Поправить все руками значит гарантированно пропустить следующее. Тот же приём уже стоит в
 * db.ts для журнала переходов, бюджета и заметок.
 *
 * ЗАПИСЬ (сеть на любой путь назначения, включая будущие):
 *  - карточку создаёт сам стажёр: она становится учебной (`isTraining = true`), закрепляется за
 *    ним, а телефон заменяется на ненабираемый `+000…`. Набранный стажёром номер может быть
 *    номером живого человека: с учебной карточки ему никто не позвонит и не напишет, и живая
 *    заявка с этим номером не склеится с учебной (телефон у клиента уникальный);
 *  - реальную карточку пытаются записать на стажёра (create/update/upsert любым путём):
 *    назначение не записывается, в журнал ошибок уходит строка с путём. Лид не теряется;
 *  - updateMany «всё на стажёра» сужается до учебных карточек.
 *
 * ЧТЕНИЕ (фильтр по умолчанию): `client`, `interaction`, `deal` — выборки и счётчики не видят
 * учебных карточек, если:
 *  - учебные карточки вообще есть (пока их нет, дверь ничего не меняет: прод как был);
 *  - действует не стажёр (стажёр видит своё как раньше, его права и так ограничены своими);
 *  - запрос сам не говорит про `isTraining` и не адресован одной карточке (`id` / `clientId`
 *    строкой): открыть карточку по ссылке можно всегда, `findUnique` не трогаем вовсе.
 * Вложенные выборки (`include`, `_count`) дверь не проходят, это остаточный риск из дизайна.
 */
import { currentActorId } from "../requestActor.js";

type Reader = {
  agent: { findMany(args: unknown): Promise<Array<{ id: string }>> };
  client: { findFirst(args: unknown): Promise<{ id: string } | null>; findUnique(args: unknown): Promise<{ isTraining: boolean } | null> };
  errorLog: { create(args: unknown): Promise<unknown> };
};

type Hook = { args: Record<string, unknown>; query: (args: unknown) => Promise<unknown> };

const CACHE_MS = 30_000;
type ScopeState = { at: number; trainees: Set<string>; hasTraining: boolean };
let cache: ScopeState | null = null;
let loading: Promise<ScopeState> | null = null;

/** Сбросить кэш: после выпуска, назначения стажёром, первой учебной карточки (и в тестах). */
export function invalidateTrainingScopeCache(): void {
  cache = null;
  loading = null;
}

async function state(base: Reader): Promise<ScopeState> {
  if (cache && Date.now() - cache.at < CACHE_MS) return cache;
  if (!loading) {
    loading = (async () => {
      const [rows, one] = await Promise.all([
        base.agent.findMany({ where: { isTrainee: true }, select: { id: true } }),
        base.client.findFirst({ where: { isTraining: true }, select: { id: true } }),
      ]);
      const next: ScopeState = { at: Date.now(), trainees: new Set(rows.map((r) => r.id)), hasTraining: !!one || cache?.hasTraining === true };
      cache = next;
      return next;
    })().finally(() => {
      loading = null;
    });
  }
  return loading;
}

/** Ненабираемый номер учебной карточки: «+000» и девять цифр. Ни одна проверка номера его не пропустит. */
export function trainingPhone(): string {
  const n = Math.floor(Math.random() * 1e9).toString().padStart(9, "0");
  return `+000${n}`;
}

export function isTrainingPhone(phone: string | null | undefined): boolean {
  return typeof phone === "string" && phone.startsWith("+000");
}

/** Есть ли где-то в where ключ `isTraining` (запрос сам решает про учебные). */
export function mentionsTraining(node: unknown, depth = 0): boolean {
  if (!node || typeof node !== "object" || depth > 6) return false;
  if (Array.isArray(node)) return node.some((x) => mentionsTraining(x, depth + 1));
  if (node instanceof Date) return false;
  for (const [k, v] of Object.entries(node as Record<string, unknown>)) {
    if (k === "isTraining") return true;
    if (mentionsTraining(v, depth + 1)) return true;
  }
  return false;
}

function addressedTo(where: Record<string, unknown> | undefined, key: string): boolean {
  return !!where && typeof where[key] === "string";
}

/** Куда в data пишут агента: прямое поле или connect. null — не пишут; "" — снимают. */
function assignedAgentOf(data: Record<string, unknown> | undefined): string | null {
  if (!data) return null;
  const raw = data.assignedAgentId;
  if (typeof raw === "string") return raw;
  if (raw && typeof raw === "object" && typeof (raw as { set?: unknown }).set === "string") return (raw as { set: string }).set;
  const rel = data.assignedAgent as { connect?: { id?: unknown } } | undefined;
  if (rel && typeof rel === "object" && typeof rel.connect?.id === "string") return rel.connect.id;
  return null;
}

function usesRelationForm(data: Record<string, unknown>): boolean {
  return Object.values(data).some(
    (v) => !!v && typeof v === "object" && !Array.isArray(v) && !(v instanceof Date) && ("connect" in v || "connectOrCreate" in v || "create" in v),
  );
}

function dropAssignment(data: Record<string, unknown>): void {
  delete data.assignedAgentId;
  delete data.assignedAgent;
}

function logRefused(base: Reader, agentId: string, path: string): void {
  void base.errorLog
    .create({
      data: {
        source: "trainee",
        message: `Реального клиента пытались записать на стажёра ${agentId} (${path}). Назначение не записано, заявка осталась в общей очереди или у прежнего агента.`,
      },
    })
    .catch((err) => console.error("[trainee-scope] запись в журнал:", err instanceof Error ? err.message : err));
}

function withReadFilter(args: Record<string, unknown>, extra: Record<string, unknown>): Record<string, unknown> {
  const where = args.where as Record<string, unknown> | undefined;
  return { ...args, where: where ? { AND: [where, extra] } : extra };
}

export function makeTrainingScope(base: Reader) {
  const readGuard = (relation: "self" | "client") => {
    const extra = relation === "self" ? { isTraining: false } : { NOT: { client: { isTraining: true } } };
    return async ({ args, query }: Hook) => {
      const where = args.where as Record<string, unknown> | undefined;
      if (mentionsTraining(where) || addressedTo(where, "id") || (relation === "client" && addressedTo(where, "clientId"))) {
        return query(args);
      }
      const s = await state(base);
      if (!s.hasTraining) return query(args);
      const actor = currentActorId();
      if (actor && s.trainees.has(actor)) return query(args);
      return query(withReadFilter(args, extra));
    };
  };

  const clientWrites = {
    async create({ args, query }: Hook) {
      const data = (args.data ?? {}) as Record<string, unknown>;
      const s = await state(base);
      const actor = currentActorId();
      if (actor && s.trainees.has(actor)) {
        // Карточку заводит стажёр: учебная, его, с ненабираемым номером.
        data.isTraining = true;
        // Prisma не даёт смешивать в одной записи поля-ссылки (`createdBy: { connect }`) и голые id.
        const relationForm = "assignedAgent" in data || usesRelationForm(data);
        dropAssignment(data);
        if (relationForm) data.assignedAgent = { connect: { id: actor } };
        else data.assignedAgentId = actor;
        if (typeof data.phone === "string" && !isTrainingPhone(data.phone)) data.phone = trainingPhone();
        args.data = data;
        const result = await query(args);
        if (!s.hasTraining) invalidateTrainingScopeCache();
        return result;
      }
      const target = assignedAgentOf(data);
      if (target && s.trainees.has(target) && data.isTraining !== true) {
        dropAssignment(data);
        logRefused(base, target, "создание карточки");
      }
      return query(args);
    },
    async update({ args, query }: Hook) {
      const data = args.data as Record<string, unknown> | undefined;
      const target = assignedAgentOf(data);
      if (target && data) {
        const s = await state(base);
        if (s.trainees.has(target)) {
          const row = await base.client.findUnique({ where: args.where, select: { isTraining: true } });
          if (row && !row.isTraining) {
            dropAssignment(data);
            logRefused(base, target, "смена агента карточки");
          }
        } else if (s.hasTraining) {
          // Учебная карточка реальному агенту не уходит: ни очередь, ни ручная передача.
          const row = await base.client.findUnique({ where: args.where, select: { isTraining: true } });
          if (row?.isTraining) dropAssignment(data);
        }
      }
      return query(args);
    },
    async updateMany({ args, query }: Hook) {
      const target = assignedAgentOf(args.data as Record<string, unknown> | undefined);
      if (target) {
        const s = await state(base);
        if (s.trainees.has(target)) return query(withReadFilter(args, { isTraining: true }));
      }
      return query(args);
    },
    async upsert({ args, query }: Hook) {
      const s = await state(base);
      const create = args.create as Record<string, unknown> | undefined;
      const update = args.update as Record<string, unknown> | undefined;
      const c = assignedAgentOf(create);
      if (c && create && s.trainees.has(c) && create.isTraining !== true) {
        dropAssignment(create);
        logRefused(base, c, "upsert, создание");
      }
      const u = assignedAgentOf(update);
      if (u && update && s.trainees.has(u)) {
        const row = await base.client.findUnique({ where: args.where, select: { isTraining: true } });
        if (!row?.isTraining) {
          dropAssignment(update);
          logRefused(base, u, "upsert, обновление");
        }
      }
      return query(args);
    },
  };

  const clientReads = readGuard("self");
  const relReads = readGuard("client");
  return {
    client: {
      ...clientWrites,
      findMany: clientReads,
      findFirst: clientReads,
      findFirstOrThrow: clientReads,
      count: clientReads,
      aggregate: clientReads,
      groupBy: clientReads,
    },
    interaction: { findMany: relReads, findFirst: relReads, count: relReads, aggregate: relReads, groupBy: relReads },
    deal: { findMany: relReads, findFirst: relReads, count: relReads, aggregate: relReads, groupBy: relReads },
  };
}
