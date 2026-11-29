import { useAccessRevocation } from "../hooks/useAgents";

/**
 * «Доступы погашены» — итог увольнения (владелец 29.11.2026: «у него все доступы сразу отключаются ко всем
 * группам, включая Академию»). Строка на каждое место доступа: погашено, не вышло (повтор идёт сам, директору
 * придёт сообщение) или сделать руками (станция, всё вне CRM). Одна разметка для ПК и телефона.
 */
const DOT: Record<string, string> = { done: "ok", failed: "crit", manual: "warn", skipped: "", pending: "" };
const WORD: Record<string, string> = { done: "погашено", failed: "не вышло, повторю сам", manual: "руками", skipped: "нечего гасить", pending: "ждёт" };

export function AccessRevocationReport({ agentId }: { agentId: string }) {
  const { data, isError } = useAccessRevocation(agentId);
  if (isError && !data) {
    return (
      <div className="card" style={{ marginTop: 12 }} role="alert">
        <div className="sec-t">
          <h3>Доступы уволенного</h3>
        </div>
        <p className="quiet">Не удалось загрузить итог отключения. Откройте карточку заново через минуту.</p>
      </div>
    );
  }
  if (!data || data.status === "cancelled") return null;
  return (
    <div className="card" style={{ marginTop: 12 }}>
      <div className="sec-t">
        <h3>Доступы уволенного</h3>
      </div>
      <div className="list">
        {data.steps.map((s) => (
          <div key={s.step} className="row">
            <span className={`dot ${DOT[s.status] ?? ""}`} aria-hidden="true" />
            <div className="t">
              <b>{s.label}</b>
              <span>
                {WORD[s.status] ?? s.status}
                {s.detail ? `: ${s.detail}` : ""}
              </span>
            </div>
          </div>
        ))}
      </div>
    </div>
  );
}
