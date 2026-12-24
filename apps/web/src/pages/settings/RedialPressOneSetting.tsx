import {
  normalizeRedialPressOneMode,
  REDIAL_PRESS_ONE_LABELS,
  REDIAL_PRESS_ONE_MODES,
  REDIAL_PRESS_ONE_PILOT_MAX,
  type RedialPressOneMode,
} from "@royal-home/shared";
import { useQuery } from "@tanstack/react-query";
import { api } from "../../lib/api";
import { useAgents } from "../../hooks/useAgents";
import { useSettings, useUpdateSettings } from "../../hooks/useSettings";

/**
 * «НАЖМИТЕ ОДИН» АГЕНТУ В АВТОДОЗВОНЕ (24.12.2026, apps/api/src/lib/telephony/redialPressOne.ts).
 * Три положения вместо тумблера (выключено / проба / у всех), для пробы — галочки сотрудников. Один экран для ПК и
 * телефона: у настроек нет отдельной мобильной копии. Режимы и подписи — packages/shared/src/redialPressOne.ts.
 */
/** GET /settings/redial-press-one/status (apps/api/src/lib/telephony/redialPressOne.ts, pressOneStationReadiness). */
type PressOneStationReadiness = { ready: boolean; section: "present" | "missing" | "unknown" | "no_station"; promptRu: boolean; promptTg: boolean };

function readinessText(r: PressOneStationReadiness | undefined, failed: boolean): string {
  if (!r) return failed ? "Не удалось проверить станцию, обновите страницу." : "Проверяем станцию…";
  if (r.ready) return "Станция готова: агент услышит фразу и сможет нажать 1.";
  const why =
    r.section === "missing"
      ? "на станции не установлен этот порядок"
      : r.section === "no_station"
        ? "управление станцией не настроено"
        : r.section === "unknown"
          ? "станция не ответила"
          : "станция ещё не скачала фразу агенту";
  return `Станция не готова (${why}), звонки идут по-старому.`;
}

export function RedialPressOneSetting() {
  const { data: settings, isError: settingsFailed } = useSettings();
  const updateSettings = useUpdateSettings();
  const mode = normalizeRedialPressOneMode(settings?.outboundRedialPressOne);
  const picked = settings?.outboundRedialPressOneAgentIds ?? [];
  // С бывшими: уволенный из списка пробы виден с пометкой и снимается одной кнопкой.
  const { data: agents, isError: agentsFailed } = useAgents({ enabled: mode === "pilot", includeFormer: true });
  const callers = (agents ?? []).filter((a) => a.isActive && !!a.sipExtension && !a.isTrainee);
  const gone = agents ? picked.filter((id) => !callers.some((a) => a.id === id)) : [];
  const goneText = (id: string) => {
    const a = agents?.find((x) => x.id === id);
    if (!a) return "Сотрудник не найден";
    return a.isActive ? `${a.fullName}: автодозвон сейчас не звонит (нет внутреннего номера или стажёр)` : `${a.fullName}: больше не работает`;
  };
  const full = picked.length >= REDIAL_PRESS_ONE_PILOT_MAX;
  const { data: readiness, isError: readinessFailed } = useQuery({
    queryKey: ["redial-press-one-status"],
    queryFn: () => api<PressOneStationReadiness>("/settings/redial-press-one/status"),
    enabled: mode !== "off",
    staleTime: 30_000,
  });
  const title = "Агент подтверждает автодозвон кнопкой 1";

  const toggleAgent = (id: string) => {
    const next = picked.includes(id) ? picked.filter((x) => x !== id) : [...picked, id];
    if (next.length > REDIAL_PRESS_ONE_PILOT_MAX) return;
    updateSettings.mutate({ outboundRedialPressOneAgentIds: next });
  };

  // Без настроек переключатель показал бы «Выключено», хотя мы этого не знаем.
  if (settingsFailed && !settings) {
    return (
      <span className="note" role="status">
        {title}: не удалось загрузить настройку, обновите страницу.
      </span>
    );
  }

  return (
    <div className="mod" style={{ display: "block" }}>
      <div className="t">
        <b>{title}</b>
        <span style={{ whiteSpace: "normal" }}>
          {REDIAL_PRESS_ONE_LABELS[mode].hint}
          {mode !== "off" &&
            " Не нажал, сбросил или ответил автоответчик: клиенту не звоним, через десять минут попробуем снова."}
        </span>
      </div>
      <div className="hscroll" style={{ marginTop: "var(--s2)" }}>
        <div className="seg" role="group" aria-label={title}>
          {REDIAL_PRESS_ONE_MODES.map((value: RedialPressOneMode) => (
            <button
              key={value}
              type="button"
              aria-pressed={mode === value}
              onClick={() => mode !== value && updateSettings.mutate({ outboundRedialPressOne: value })}
            >
              {REDIAL_PRESS_ONE_LABELS[value].title}
            </button>
          ))}
        </div>
      </div>
      {mode !== "off" && (
        <div className="note" role="status" style={{ marginTop: "var(--s2)" }}>
          {readinessText(readiness, readinessFailed)}
        </div>
      )}
      {mode === "pilot" && (
        <div className="stack" style={{ gap: 4, marginTop: "var(--s2)" }} role="group" aria-label="Кто в пробе">
          <span className="note">Кто в пробе{picked.length === 0 ? ": пока никого, отметьте сотрудников" : ""}</span>
          {agentsFailed && !agents && <span className="note">Не удалось загрузить сотрудников, обновите страницу.</span>}
          {callers.map((a) => {
            const on = picked.includes(a.id);
            return (
              <label key={a.id} className="row" style={{ gap: 8 }}>
                <input type="checkbox" checked={on} disabled={!on && full} onChange={() => toggleAgent(a.id)} />
                <span>{a.fullName}</span>
              </label>
            );
          })}
          {gone.map((id) => (
            <span key={id} className="row" style={{ gap: 8 }}>
              <span>{goneText(id)}</span>
              <button type="button" className="pill ghost sm" onClick={() => toggleAgent(id)}>
                Убрать из пробы
              </button>
            </span>
          ))}
          {full && (
            <span className="note">
              В пробе можно не больше {REDIAL_PRESS_ONE_PILOT_MAX} сотрудников. Чтобы добавить другого, снимите галочку
              у кого-то из отмеченных или включите «{REDIAL_PRESS_ONE_LABELS.all.title}».
            </span>
          )}
        </div>
      )}
    </div>
  );
}
