import { useMemo } from "react";
import { useAuthStore } from "../../../store/auth";
import { useUiPrefs } from "../../../store/uiPrefs";

/*
 * Личная раскладка главной (Профиль → Оформление) — отдельным модулем, чтобы её могли
 * читать и сами блоки, не замыкая импорт на реестр (реестр импортирует блоки).
 */
type StoredLayout = { order?: string[]; hidden?: string[] };

/**
 * Блоки, которые есть в списке роли, но ПО УМОЛЧАНИЮ ВЫКЛЮЧЕНЫ (волна D, 06.12.2026):
 * у агента «Весь прежний экран» (старый экран целиком дублирует новые блоки), у директора
 * «Быстрые действия» (дублируют «+» в шапке). Включаются в Профиль → Оформление.
 *
 * Правило одно: пока у человека НЕТ сохранённой раскладки роли — эти блоки выключены; есть
 * сохранённая — решает она (выключенное в ней лежит в `hidden`). Так прежний личный выбор не
 * перетирается: кто уже настраивал главную, видит ровно то, что видел.
 */
export const HOME_OPT_IN: Readonly<Record<string, readonly string[]>> = {
  AGENT: ["full"],
  DIRECTOR: ["quick"],
  ADMIN: ["quick"],
};

/**
 * Личная раскладка главной роли (Профиль → Оформление). Только своя: раскладка,
 * оставшаяся на общем устройстве от прежнего входа, не применяется.
 */
export function useHomeLayoutPrefs(role: string): { order?: readonly string[]; hidden: ReadonlySet<string> } {
  const actorId = useAuthStore((s) => s.agent?.id ?? null);
  const owner = useUiPrefs((s) => s.homeBlocksOwnerId);
  const layout = useUiPrefs((s) => (s.homeBlocks as Record<string, StoredLayout | undefined>)[role]);
  const own = owner !== null && owner === actorId ? layout : undefined;
  const hidden = useMemo(() => new Set(own ? own.hidden ?? [] : HOME_OPT_IN[role] ?? []), [own, role]);
  return { order: own?.order, hidden };
}

