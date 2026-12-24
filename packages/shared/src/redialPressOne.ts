import { z } from "zod";

/**
 * «НАЖМИТЕ ОДИН» АГЕНТУ В АВТОДОЗВОНЕ (владелец 24.12.2026: «дозвониться до агента, потом единицу нажать и
 * соединиться с клиентом, если это автоматический звонок»).
 *
 * Автодозвон «сначала агент»: станция звонит агенту, агент снимает и слышит короткую фразу «чтобы позвонить
 * клиенту, нажмите один». Нажал: станция набирает клиента. Не нажал, сбросил или трубку снял автоответчик его
 * мобильного: клиенту НЕ звоним, попытка клиента не тратится. Кнопка «Позвонить» в карточке, перезвон пропущенным и
 * входящие этим не меняются: только автодозвон агента (apps/api/src/lib/telephony/redialPressOne.ts).
 *
 * Здесь чистая часть одной двери: режимы, схема сохранения, подписи для Настроек и правило «касается ли агента».
 */
export const REDIAL_PRESS_ONE_MODES = ["off", "pilot", "all"] as const;
export type RedialPressOneMode = (typeof REDIAL_PRESS_ONE_MODES)[number];

/** По умолчанию выключено: выкат правки ничего не меняет, пока на станции нет нового пути и рубильник не включили. */
export const REDIAL_PRESS_ONE_DEFAULT: RedialPressOneMode = "off";
/** Пробный режим — не больше стольких сотрудников (защита от «включили всем через пробу»). */
export const REDIAL_PRESS_ONE_PILOT_MAX = 20;

export const redialPressOneModeSchema = z.enum(REDIAL_PRESS_ONE_MODES);
export const redialPressOneAgentIdsSchema = z.array(z.string().uuid()).max(REDIAL_PRESS_ONE_PILOT_MAX);

/** Значение из базы (строка, старая строка, мусор) — в режим; непонятное — «выключено». */
export function normalizeRedialPressOneMode(raw: unknown): RedialPressOneMode {
  return (REDIAL_PRESS_ONE_MODES as readonly unknown[]).includes(raw) ? (raw as RedialPressOneMode) : REDIAL_PRESS_ONE_DEFAULT;
}

/** Касается ли «нажмите один» этого агента: всем, только списку пробы или никому. */
export function redialPressOneApplies(mode: RedialPressOneMode, pilotAgentIds: readonly string[] | null | undefined, agentId: string): boolean {
  if (mode === "all") return true;
  if (mode === "pilot") return (pilotAgentIds ?? []).includes(agentId);
  return false;
}

/** Подписи для Настроек, бытовыми словами. */
export const REDIAL_PRESS_ONE_LABELS: Record<RedialPressOneMode, { title: string; hint: string }> = {
  off: {
    title: "Выключено",
    hint: "Агент снял трубку, станция сразу набирает клиента, как раньше.",
  },
  pilot: {
    title: "Проба",
    hint: "Только у выбранных сотрудников: сняли трубку, слышат «нажмите один», и только после этого звоним клиенту.",
  },
  all: {
    title: "У всех",
    hint: "У всех агентов: сняли трубку, слышат «нажмите один», и только после этого звоним клиенту.",
  },
};
