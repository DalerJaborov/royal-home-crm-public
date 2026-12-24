import {
  normalizeRedialPressOneMode,
  REDIAL_PRESS_ONE_LABELS,
  REDIAL_PRESS_ONE_MODES,
  REDIAL_PRESS_ONE_PILOT_MAX,
  type RedialPressOneMode,
} from "@royal-home/shared";
import { useAgents } from "../../hooks/useAgents";
import { useSettings, useUpdateSettings } from "../../hooks/useSettings";

/**
 * «НАЖМИТЕ ОДИН» АГЕНТУ В АВТОДОЗВОНЕ (24.12.2026, apps/api/src/lib/telephony/redialPressOne.ts).
 * Три положения вместо тумблера (выключено / проба / у всех), для пробы — галочки сотрудников. Один экран для ПК и
 * телефона: у настроек нет отдельной мобильной копии. Режимы и подписи — packages/shared/src/redialPressOne.ts.
 */
export function RedialPressOneSetting() {
  const { data: settings } = useSettings();
  const updateSettings = useUpdateSettings();
  const mode = normalizeRedialPressOneMode(settings?.outboundRedialPressOne);
  const picked = settings?.outboundRedialPressOneAgentIds ?? [];
  const { data: agents } = useAgents({ enabled: mode === "pilot" });
  const callers = (agents ?? []).filter((a) => !!a.sipExtension && !a.isTrainee);
  const title = "Агент подтверждает автодозвон кнопкой 1";

  const toggleAgent = (id: string) => {
    const next = picked.includes(id) ? picked.filter((x) => x !== id) : [...picked, id];
    if (next.length > REDIAL_PRESS_ONE_PILOT_MAX) return;
    updateSettings.mutate({ outboundRedialPressOneAgentIds: next });
  };

  return (
    <div className="row" style={{ flexWrap: "wrap", gap: 8 }}>
      <span className="stack" style={{ flex: "1 1 240px" }}>
        <span>{title}</span>
        <span className="note">
          {REDIAL_PRESS_ONE_LABELS[mode].hint} Не нажал, сбросил или ответил автоответчик: клиенту не звоним, через десять
          минут попробуем снова. Пока на станции не установлен этот порядок, звонит как раньше.
        </span>
      </span>
      <div className="seg" role="group" aria-label={title}>
        {REDIAL_PRESS_ONE_MODES.map((value: RedialPressOneMode) => (
          <button
            key={value}
            type="button"
            aria-pressed={mode === value}
            aria-selected={mode === value}
            onClick={() => mode !== value && updateSettings.mutate({ outboundRedialPressOne: value })}
          >
            {REDIAL_PRESS_ONE_LABELS[value].title}
          </button>
        ))}
      </div>
      {mode === "pilot" && (
        <div className="stack" style={{ flex: "1 1 100%", gap: 4 }} role="group" aria-label="Кто в пробе">
          <span className="note">Кто в пробе{picked.length === 0 ? ": пока никого, отметьте сотрудников" : ""}</span>
          {callers.map((a) => (
            <label key={a.id} className="row" style={{ gap: 8 }}>
              <input type="checkbox" checked={picked.includes(a.id)} onChange={() => toggleAgent(a.id)} />
              <span>{a.fullName}</span>
            </label>
          ))}
        </div>
      )}
    </div>
  );
}
