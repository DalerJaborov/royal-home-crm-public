/**
 * ДОЗВОН ДО НОВОГО КЛИЕНТА ОБЯЗАТЕЛЕН (24.12.2026). Общие для API и экранов числа и подписи; само правило —
 * apps/api/src/lib/mustReach.ts (одна дверь: открыть, перенести, закрыть с причиной).
 *
 * Владелец 24.12.2026: «Агент должен в тот же день, если это рабочий день, ответить. Если это вечер и так далее,
 * можно на следующий день, но обязательно надо дозвониться»; «чтобы открытых клиентов не было… мусорные клиенты
 * … можно было отправлять их в корзину»; «старые не нужны, это только для новых».
 */

/** Чем закрыта задача «Дозвониться». Других путей закрыть её нет (CHECK в базе). */
export const MUST_REACH_CLOSE_REASONS = [
  "talked",
  "chat_reply",
  "showing",
  "refused",
  "trash",
  "personal_phone",
  "work_done",
  "client_gone",
  /** Рубильник выключили: задача стала обычной «перезвонить» и закрывается прежними путями. */
  "switched_off",
] as const;
export type MustReachCloseReason = (typeof MUST_REACH_CLOSE_REASONS)[number];

export const MUST_REACH_CLOSE_REASON_LABELS: Record<MustReachCloseReason, string> = {
  talked: "Поговорили по телефону",
  chat_reply: "Клиент ответил сотруднику в переписке",
  showing: "Назначен или проведён показ",
  refused: "Клиент отказался",
  trash: "Карточка в Корзине",
  personal_phone: "Сотрудник отметил задачу выполненной",
  work_done: "Работа по клиенту завершена",
  client_gone: "Карточки больше нет",
  switched_off: "Правило выключено",
};

/** Через столько рабочих дней без разговора задача становится предложением закрыть карточку. */
export const MUST_REACH_PROPOSE_AFTER_DAYS = 3;

/** open — надо дозвониться; proposed — 3 рабочих дня без ответа, решите судьбу карточки; closed — закрыта. */
export type MustReachStatus = "open" | "proposed" | "closed";

/** Что видит карточка клиента (GET /clients/:id/must-reach). */
export interface MustReachCardView {
  status: MustReachStatus;
  cause: "new_lead" | "returning";
  /** Конец рабочего дня, к которому надо дозвониться (ISO). */
  deadlineAt: string;
  missedDays: number;
  /** Предложенная причина для Корзины (решает человек). Только при `proposed`. */
  suggestedTrashReason: "NO_CONTACT_EVER" | null;
}

/** Строка счётчика первой недели: задач на агента в день и чем закрыты. */
export interface MustReachStatsRow {
  /** День по Душанбе, ГГГГ-ММ-ДД (когда задача открыта). */
  day: string;
  agentId: string | null;
  agentName: string | null;
  opened: number;
  stillOpen: number;
  proposed: number;
  closed: Partial<Record<MustReachCloseReason, number>>;
}
