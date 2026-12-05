import type { AssistantActionExecutor } from "../../../lib/assistantActions.js";
import type { AssistantActor } from "../actor.js";

/**
 * ТОЧКА РАСШИРЕНИЯ ИНСТРУМЕНТОВ ПОМОЩНИКА (П3, 31.10.2026,
 * docs/design/internal-assistant-architecture-2026-10-31.md §2.2).
 *
 * Новый инструмент — один файл в `ai/assistant/tools/` и одна запись в группе
 * (`readTools.ts` и т.п.), а не правка `assistant.ts`. Ядро само объявляет его
 * модели, выбирает параллельный или последовательный запуск и показывает фразу
 * статуса.
 *
 * Уровни (§2.2):
 *  - A — читает: `run`, идёт параллельно с другими чтениями, ничего не пишет;
 *  - B — малая запись (заметка, своя задача): `executor`, исполняется сразу, ответ
 *    несёт `undoUntil` — откат кнопкой «Отменить»;
 *  - C — изменение с подтверждением: `executor`, ядро только готовит действие
 *    («было → станет»), исполняет его человек кнопкой «Подтвердить».
 * Запись (B, C) НЕ объявляется модели, пока клиент не умеет показать подтверждение
 * (заголовок `X-Assistant-Confirm: 1`): иначе модель просила бы нажать кнопку,
 * которой нет.
 */
export type AssistantToolLevel = "A" | "B" | "C";

export interface AssistantToolContext {
  actor: AssistantActor;
  /**
   * Срок ответа помощницы (ход). Действие с побочным эффектом проверяет его перед
   * необратимым шагом: истёк — не делает молча то, о чём человек уже получил «не успела».
   */
  signal?: AbortSignal;
  /**
   * Вопрос сотрудника этого хода, его собственными словами (не аргументы модели). Нужен там,
   * где важно, что сказал человек, а что додумала модель (район в поиске по ориентиру).
   */
  question?: string;
  /** Только свои объекты: ставит код карточек Telegram (assistantPropertyPages), модель этого не передаёт. */
  ownedOnly?: boolean;
}

interface AssistantToolBase {
  /** Имя для Gemini: латиница, snake_case, уникально среди всех инструментов. */
  name: string;
  description: string;
  /** Пусто у функции без аргументов: пустую схему объекта Gemini отвергает с 400. */
  parameters?: Record<string, unknown>;
  /** Фраза пошагового статуса («Ищу клиентов…»). */
  statusPhrase: string;
  /**
   * Доступен ли инструмент этому актору. Недоступный модели не объявляется
   * (подсказка, не защита): защита — проверка прав внутри `run` / исполнителя.
   */
  allowed?: (actor: AssistantActor) => boolean;
}

export interface AssistantReadToolPlugin extends AssistantToolBase {
  level: "A";
  /**
   * ДЕЙСТВИЕ БЕЗ КАРТОЧКИ (ревью #506, 27.11.2026). Инструмент уровня A, который что-то
   * ДЕЛАЕТ сразу (шлёт файл, меняет режим группы), — не чтение: в ходе «только прочитать»
   * он не объявляется и не исполняется, идёт по одному, а не параллельно с чтениями, и
   * тратит бюджет записей хода. `own` — касается только самого человека (свой файл себе),
   * открыто и режиму просмотра (акционеру); `shared` — меняет общее, режиму просмотра закрыто.
   */
  sideEffect?: "own" | "shared";
  /** Аргументы приходят «как есть» от модели — разбирать zod-схемой на входе. */
  run: (args: Record<string, unknown>, ctx: AssistantToolContext) => Promise<unknown>;
}

export interface AssistantWriteToolPlugin extends AssistantToolBase {
  level: "B" | "C";
  /**
   * Исполнитель действия. Его `tool` обязан совпадать с `name` плагина — по нему
   * брокер (lib/assistantActions.ts) находит исполнителя на подтверждении и откате.
   */
  executor: AssistantActionExecutor<never>;
  /**
   * Добавить к аргументам модели то, что знает только ядро: ключ хода (`tg:<чат>:<сообщение>`) и
   * слова человека. Модельные значения этих полей обязан отбросить сам плагин.
   */
  bindContext?: (args: Record<string, unknown>, ctx: { question?: string; turnKey?: string }) => Record<string, unknown>;
}

export type AssistantToolPlugin = AssistantReadToolPlugin | AssistantWriteToolPlugin;
