import { AsyncLocalStorage } from "node:async_hooks";

/**
 * КТО СЕЙЧАС ДЕЙСТВУЕТ — id сотрудника текущего HTTP-запроса, доступный из любой
 * глубины кода без протаскивания через параметры (26.08.2026, ревью, пункт 4).
 *
 * Появился ради журнала переходов (lib/stageEvents.ts + перехват в db.ts):
 * статус меняют десятки мест, и передавать agentId в каждое — значит переписать
 * половину сигнатур. AsyncLocalStorage переживает await: контекст, запущенный в
 * requireAuth, виден во всех обработчиках этого же запроса.
 *
 * Вне HTTP-запроса (cron, вебхук без входа, бот) контекста нет — getState()
 * отдаёт undefined, и журнал честно пишет agentId=null: «перевела сама CRM».
 */
const actorStorage = new AsyncLocalStorage<{ agentId: string; sessionId?: string }>();

/**
 * Выполнить продолжение запроса от имени сотрудника (зовётся из requireAuth, двери инструментов Шабнам).
 *
 * ОСТОРОЖНО (29.11.2026): запрос Prisma ленивый и выполняется на `.then`. `runAsActor(id, () => prisma.x.y())`
 * вернёт промис, который выполнится уже ВНЕ контекста, и дверь db.ts не увидит сотрудника. Писать только
 * `runAsActor(id, async () => await prisma.x.y())`.
 */
export function runAsActor<T>(agentId: string, fn: () => T, sessionId?: string): T {
  // Без явного сеанса — сеанс внешнего контекста, если это тот же сотрудник (24.12.2026): двери
  // действий Шабнам заново ставят «кто действует» внутри запроса и иначе затирали сеанс, а с ним
  // окно подтверждения личности (lib/stepUp.ts). Чужой сеанс не наследуется.
  const outer = actorStorage.getStore();
  const sid = sessionId ?? (outer?.agentId === agentId ? outer.sessionId : undefined);
  return actorStorage.run(sid ? { agentId, sessionId: sid } : { agentId }, fn);
}

/** Выполнить от имени самой CRM — даже внутри чужого запроса (автоодобрение при
 *  загрузке видео агентом, 25.09.2026: журнал переходов не должен записать
 *  перевод в монтаж на агента, который просто загрузил ролик). */
export function runAsSystem<T>(fn: () => T): T {
  return actorStorage.exit(fn);
}

/**
 * Сеанс устройства текущего запроса (sid из токена доступа, 23.12.2026) — только если запрос идёт от
 * этого же сотрудника. По нему окно подтверждения личности (lib/stepUp.ts) действует на одном устройстве.
 * Вне запроса и для служебных токенов без sid — undefined.
 */
export function currentSessionIdFor(agentId: string): string | undefined {
  const store = actorStorage.getStore();
  return store?.agentId === agentId ? store.sessionId : undefined;
}

/** id сотрудника текущего запроса; null — действие системы (cron, вебхук, бот). */
export function currentActorId(): string | null {
  return actorStorage.getStore()?.agentId ?? null;
}
