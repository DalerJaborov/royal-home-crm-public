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
 *  - updateMany «всё на стажёра» сужается до учебных карточек;
 *  - createMany/createManyAndReturn: карточки реальные, на стажёра не ложатся (ревью 29.11);
 *  - номера учебной карточки (phone, whatsappPhone, extraPhones) живыми не бывают, `isTraining` правкой
 *    не меняется; вложенная запись `agent.update({ clients })` стажёру вырезается.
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
import { openScope, openTx } from "../transactionScope.js";
import { TraineeRealClientError } from "./errors.js";

type Reader = {
  agent: { findMany(args: unknown): Promise<Array<{ id: string }>> };
  client: { findFirst(args: unknown): Promise<{ id: string } | null>; findUnique(args: unknown): Promise<{ isTraining: boolean } | null> };
  settings: { findUnique(args: unknown): Promise<{ traineeReadFilterEnabled: boolean } | null> };
  errorLog: { create(args: unknown): Promise<unknown> };
};

type Hook = { args: Record<string, unknown>; query: (args: unknown) => Promise<unknown> };

// 5 секунд, а не дольше: сброс по событию работает только в процессе, где сменили флаг (API), а воркер и
// второй процесс видят выпуск, назначение стажёром и рубильник фильтра не позже чем через 5 секунд (ревью 29.11),
// а внутри уже открытой транзакции — не позже чем через 10 (26.12: второе соединение там запирало пул).
const CACHE_MS = 5_000;
type ScopeState = { at: number; trainees: Set<string>; hasTraining: boolean; readFilter: boolean };
let cache: ScopeState | null = null;
let loading: Promise<ScopeState> | null = null;
/** Прочитанное самой транзакцией: в общий кеш не идёт — она может видеть старый снимок или откатиться. */
let ownStates = new WeakMap<object, ScopeState>();

/** Сбросить кэш: после выпуска, назначения стажёром, первой учебной карточки, смены рубильника (и в тестах). */
export function invalidateTrainingScopeCache(): void {
  cache = null;
  loading = null;
  ownStates = new WeakMap();
}

async function load(db: Reader): Promise<ScopeState> {
  const at = Date.now();
  // По очереди, одним соединением: три сразу забирали бы треть пула ради трёх коротких чтений.
  const rows = await db.agent.findMany({ where: { isTrainee: true }, select: { id: true } });
  const one = await db.client.findFirst({ where: { isTraining: true }, select: { id: true } });
  const settings = await db.settings.findUnique({ where: { id: "singleton" }, select: { traineeReadFilterEnabled: true } });
  return {
    at,
    trainees: new Set(rows.map((r) => r.id)),
    hasTraining: !!one || cache?.hasTraining === true,
    // Рубильник «Прятать учебные карточки из отчётов» (Настройки) гасит только фильтр чтения при проблеме.
    // Запрет живых клиентов стажёру им не выключается: это защита, а не удобство.
    readFilter: settings?.traineeReadFilterEnabled !== false,
  };
}

function refresh(base: Reader): Promise<ScopeState> {
  if (loading) return loading;
  const mine: Promise<ScopeState> = load(base).then(
    (next) => {
      // Кеш сбросили, пока шло чтение, — прочитанное до сброса в него не возвращаем.
      if (loading === mine) { cache = next; loading = null; }
      return next;
    },
    (err: unknown) => {
      if (loading === mine) loading = null;
      throw err;
    },
  );
  loading = mine;
  return mine;
}

/**
 * ИЗ ОТКРЫТОЙ ТРАНЗАКЦИИ ВТОРОЕ СОЕДИНЕНИЕ НЕ БЕРЁМ (26.12.2026). Она держит замки, и пока ждёт свободного соединения,
 * все остальные ждут её: пул встаёт целиком. Поэтому чуть устаревший кеш (не больше чем ещё на один срок) отдаём сразу и
 * обновляем в фоне, а более старый и отсутствующий — нет: у простоявшего процесса он мог бы не знать нового стажёра,
 * поэтому читаем соединением самой транзакции.
 */
async function state(base: Reader): Promise<ScopeState> {
  const age = cache ? Date.now() - cache.at : Infinity;
  if (cache && age < CACHE_MS) return cache;
  const scope = openScope();
  if (!scope) return refresh(base);
  void refresh(base).catch(() => undefined);
  if (cache && age < 2 * CACHE_MS) return cache;
  const known = ownStates.get(scope);
  if (known && Date.now() - known.at < CACHE_MS) return known;
  try {
    const own = await load(scope.tx as Reader);
    ownStates.set(scope, own);
    return own;
  } catch (err) {
    // Дело, запущенное из транзакции и пережившее её: читает обычным путём, как и остальные перехваты (transactionScope.ts).
    if (scope.open) throw err;
    return refresh(base);
  }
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

// Только connect/connectOrCreate переводят запись в форму полей-ссылок. Вложенное `create` у списков
// (desiredPlaces: { create }) допустимо и рядом с голыми id (desiredDistrictId): считать его нельзя (ревью 29.11, 500).
function usesRelationForm(data: Record<string, unknown>): boolean {
  return Object.values(data).some(
    (v) => !!v && typeof v === "object" && !Array.isArray(v) && !(v instanceof Date) && ("connect" in v || "connectOrCreate" in v),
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

const PHONE_FIELDS = ["phone", "whatsappPhone", "extraPhones"] as const;

function touchesPhones(data: Record<string, unknown> | undefined): boolean {
  return !!data && PHONE_FIELDS.some((f) => f in data);
}

/**
 * На учебной карточке не бывает живого номера ни в одном из трёх полей: основной заменяется на
 * ненабираемый, WhatsApp стирается, запасные очищаются. Иначе поиск по номеру (lib/clientPhones.ts,
 * lib/whatsappPhone.ts ищут по всем трём) приклеил бы звонок или переписку живого человека к учебной
 * карточке, которую директор не видит.
 */
export function scrubTrainingPhones(data: Record<string, unknown>, isCreate: boolean): void {
  if (isCreate || "phone" in data) {
    const raw = data.phone;
    const value = raw && typeof raw === "object" && "set" in (raw as object) ? (raw as { set: unknown }).set : raw;
    if (isCreate || typeof value === "string") {
      if (!(typeof value === "string" && isTrainingPhone(value))) data.phone = trainingPhone();
    }
  }
  if ("whatsappPhone" in data) data.whatsappPhone = null;
  if ("extraPhones" in data) data.extraPhones = [];
}

/** Живой номер в записи: основной не +000, WhatsApp задан, запасные не пусты. */
export function hasLivePhone(data: Record<string, unknown>): boolean {
  const unwrap = (raw: unknown) => (raw && typeof raw === "object" && !Array.isArray(raw) && "set" in (raw as object) ? (raw as { set: unknown }).set : raw);
  const phone = unwrap(data.phone);
  if (typeof phone === "string" && !isTrainingPhone(phone)) return true;
  const wa = unwrap(data.whatsappPhone);
  if (typeof wa === "string" && wa.trim()) return true;
  const extra = unwrap(data.extraPhones);
  return Array.isArray(extra) && extra.some((x) => typeof x === "string" && x.trim());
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
      if (!s.hasTraining || !s.readFilter) return query(args);
      const actor = currentActorId();
      if (actor && s.trainees.has(actor)) return query(args);
      return query(withReadFilter(args, extra));
    };
  };

  /** Создание: от стажёра — учебная, его, без живых номеров; от остальных — реальную на стажёра не пишем. */
  const guardCreate = (data: Record<string, unknown>, s: ScopeState, path: string): boolean => {
    const actor = currentActorId();
    if (actor && s.trainees.has(actor)) {
      // Живой номер от стажёра — настоящий клиент: отказ с текстом, а не тихая подмена номера.
      if (hasLivePhone(data) || typeof data.phone !== "string") throw new TraineeRealClientError();
      data.isTraining = true;
      // Prisma не даёт смешивать в одной записи поля-ссылки (`createdBy: { connect }`) и голые id.
      const relationForm = "assignedAgent" in data || usesRelationForm(data);
      dropAssignment(data);
      if (relationForm) data.assignedAgent = { connect: { id: actor } };
      else data.assignedAgentId = actor;
      scrubTrainingPhones(data, true);
      return true;
    }
    // Учебной карточку делает только то, что её заводит стажёр: иначе отметкой можно было бы спрятать
    // живого клиента из отчётов.
    delete data.isTraining;
    const target = assignedAgentOf(data);
    if (target && s.trainees.has(target)) {
      dropAssignment(data);
      logRefused(base, target, path);
    }
    return false;
  };

  /**
   * Пакетное создание (импорт, продавец при заведении объекта): карточки реальные, на стажёра не ложатся.
   * Если пакет заводит сам стажёр, карточки остаются реальными с живыми номерами, но без агента: потерять
   * номер настоящего продавца хуже, чем оставить его карточку очереди.
   */
  const guardCreateMany = (rows: Record<string, unknown>[], s: ScopeState, path: string): void => {
    const actor = currentActorId();
    const actorIsTrainee = !!actor && s.trainees.has(actor);
    for (const row of rows) {
      if (row.isTraining === true) row.isTraining = false;
      const target = assignedAgentOf(row);
      if (target && s.trainees.has(target)) {
        dropAssignment(row);
        logRefused(base, target, path);
      } else if (actorIsTrainee && target === actor) {
        dropAssignment(row);
      }
    }
  };

  /** Обновление одной карточки: агент и номера сверяются с тем, учебная ли она. `isTraining` не меняется никогда. */
  const guardUpdate = async (where: unknown, data: Record<string, unknown>, s: ScopeState, path: string): Promise<void> => {
    delete data.isTraining;
    const target = assignedAgentOf(data);
    const phones = touchesPhones(data);
    const toTrainee = !!target && s.trainees.has(target);
    if (!toTrainee && !(s.hasTraining && (target || phones))) return;
    const row = await openTx(base).client.findUnique({ where, select: { isTraining: true } });
    if (!row) return;
    if (row.isTraining) {
      // Живой номер на учебную карточку не ставится и не стирается молча: отказ с текстом.
      if (phones && hasLivePhone(data)) throw new TraineeRealClientError();
      if (phones) scrubTrainingPhones(data, false);
      // Учебная карточка реальному агенту не уходит: ни очередь, ни ручная передача.
      if (target && !toTrainee) dropAssignment(data);
    } else if (toTrainee) {
      dropAssignment(data);
      logRefused(base, target!, path);
    }
  };

  const clientWrites = {
    async create({ args, query }: Hook) {
      const data = (args.data ?? {}) as Record<string, unknown>;
      const s = await state(base);
      const training = guardCreate(data, s, "создание карточки");
      args.data = data;
      const result = await query(args);
      if (training && !s.hasTraining) invalidateTrainingScopeCache();
      return result;
    },
    async createMany({ args, query }: Hook) {
      const rows = (Array.isArray(args.data) ? args.data : [args.data]) as Record<string, unknown>[];
      guardCreateMany(rows, await state(base), "пакетное создание карточек");
      return query(args);
    },
    async createManyAndReturn({ args, query }: Hook) {
      const rows = (Array.isArray(args.data) ? args.data : [args.data]) as Record<string, unknown>[];
      guardCreateMany(rows, await state(base), "пакетное создание карточек");
      return query(args);
    },
    async update({ args, query }: Hook) {
      const data = args.data as Record<string, unknown> | undefined;
      if (data) await guardUpdate(args.where, data, await state(base), "смена агента карточки");
      return query(args);
    },
    async updateMany({ args, query }: Hook) {
      const data = args.data as Record<string, unknown> | undefined;
      if (!data) return query(args);
      delete data.isTraining;
      const target = assignedAgentOf(data);
      const s = await state(base);
      if (target && s.trainees.has(target)) return query(withReadFilter(args, { isTraining: true }));
      // Пакетом учебным карточкам не меняют номера и не отдают их реальному агенту.
      if (s.hasTraining && (target || touchesPhones(data))) return query(withReadFilter(args, { isTraining: false }));
      return query(args);
    },
    async upsert({ args, query }: Hook) {
      const s = await state(base);
      const create = args.create as Record<string, unknown> | undefined;
      const update = args.update as Record<string, unknown> | undefined;
      if (create) guardCreate(create, s, "upsert, создание");
      if (update) await guardUpdate(args.where, update, s, "upsert, обновление");
      return query(args);
    },
  };

  /**
   * Вложенная запись через сотрудника: `agent.update({ data: { clients: { connect } } })` назначила бы
   * реальных клиентов стажёру мимо двери карточки. Такая запись стажёру вырезается.
   */
  const agentWrites = {
    async update({ args, query }: Hook) {
      const data = args.data as Record<string, unknown> | undefined;
      const where = args.where as { id?: unknown } | undefined;
      if (data && "clients" in data && typeof where?.id === "string") {
        const s = await state(base);
        if (s.trainees.has(where.id)) {
          delete data.clients;
          logRefused(base, where.id, "вложенная запись clients у сотрудника");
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
    agent: agentWrites,
    interaction: { findMany: relReads, findFirst: relReads, count: relReads, aggregate: relReads, groupBy: relReads },
    deal: { findMany: relReads, findFirst: relReads, count: relReads, aggregate: relReads, groupBy: relReads },
  };
}
