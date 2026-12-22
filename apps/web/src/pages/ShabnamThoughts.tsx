import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useState } from "react";
import { api } from "../lib/api";
import { useMyProfile } from "../hooks/useMe";

/**
 * «Мысли Шабнам» (29.11.2026, «жизнь Шабнам», docs/shabnam/LIFE-2026-11-29.md). То же, что Шабнам пишет директору
 * в личку: что сказала в группе сама, что отложила, что не пустила проверка, и почему. Вторая вкладка — что она
 * помнит; любое воспоминание можно стереть. Один адаптивный экран (ПК и телефон — медиа-правила прототипа).
 * Доступ — как у сервера (routes/shabnamLife.ts): только владелец продукта (Agent.isOwner).
 */

interface Impulse { id: string; createdAt: string; action: string; form: string | null; text: string; why: string; topic: string; blockedReason: string | null }
interface Mind { mood: string; onMyMind: Array<{ text: string }>; updatedAt: string }
interface Memory { id: string; kind: string; text: string; quote: string | null; occurredAt: string; useCount: number }

const ACTION: Record<string, string> = { say: "Сказала", note: "Отложила", silent: "Промолчала", blocked: "Не пропустила проверка" };
const KIND: Record<string, string> = {
  person: "О человеке", property: "Объект", client: "Клиент", joke: "Шутка", promise: "Обещание", event: "Событие", taste: "Что заходит", diary: "Дневник", word: "Поправка слова",
};

const when = (iso: string) => new Date(iso).toLocaleString("ru-RU", { timeZone: "Asia/Dushanbe", day: "2-digit", month: "2-digit", hour: "2-digit", minute: "2-digit" });

export function ShabnamThoughts() {
  const [tab, setTab] = useState<"thoughts" | "memory">("thoughts");
  const [quiet, setQuiet] = useState(true);
  const client = useQueryClient();
  const me = useMyProfile();
  const allowed = me.data?.isOwner === true;
  const thoughts = useQuery({
    queryKey: ["shabnam-life", "impulses"],
    queryFn: () => api<{ items: Impulse[]; mind: Mind | null }>("/shabnam/life/impulses?limit=100"),
    enabled: allowed && tab === "thoughts",
  });
  const memories = useQuery({
    queryKey: ["shabnam-life", "memories"],
    queryFn: () => api<{ items: Memory[] }>("/shabnam/life/memories?limit=200"),
    enabled: allowed && tab === "memory",
  });
  const forget = useMutation({
    mutationFn: (id: string) => api(`/shabnam/life/memories/${id}`, { method: "DELETE" }),
    onSuccess: () => client.invalidateQueries({ queryKey: ["shabnam-life", "memories"] }),
  });

  if (me.isError) return <div className="rh2 screens"><div className="scr"><p className="quiet">Не удалось загрузить профиль. Обновите страницу.</p></div></div>;
  if (!allowed) {
    return (
      <div className="rh2 screens"><div className="scr"><div className="pg-h"><div>
        <h1>Мысли Шабнам</h1>
        <p className="sub">Раздел доступен только владельцу.</p>
      </div></div></div></div>
    );
  }

  const items = (thoughts.data?.items ?? []).filter((i) => !quiet || i.action !== "silent");
  const mind = thoughts.data?.mind;

  return (
    <div className="rh2 screens">
      <div className="scr">
        <div className="pg-h">
          <div>
            <h1>Мысли Шабнам</h1>
            <p className="sub">Что она сама сказала в группе, отложила или не смогла сказать, и почему.</p>
          </div>
        </div>
        <div className="seg" role="tablist" aria-label="Раздел">
          <button type="button" role="tab" aria-selected={tab === "thoughts"} className={tab === "thoughts" ? "on" : ""} onClick={() => setTab("thoughts")}>Мысли</button>
          <button type="button" role="tab" aria-selected={tab === "memory"} className={tab === "memory" ? "on" : ""} onClick={() => setTab("memory")}>Что помнит</button>
        </div>

        {tab === "thoughts" && (
          <>
            {mind?.mood && (
              <div className="card">
                <div className="sec-t">Настроение</div>
                <p>{mind.mood}</p>
                {mind.onMyMind?.length > 0 && <p className="quiet">Думает о: {mind.onMyMind.map((m) => m.text).join("; ")}</p>}
              </div>
            )}
            <label className="quiet" style={{ display: "flex", gap: 8, alignItems: "center", margin: "12px 0" }}>
              <input type="checkbox" checked={!quiet} onChange={(e) => setQuiet(!e.target.checked)} />
              Показывать и то, когда она решила промолчать
            </label>
            {thoughts.isLoading && <p className="quiet">Загружаю…</p>}
            {thoughts.isError && <p className="quiet">Не удалось загрузить. Обновите страницу.</p>}
            {!thoughts.isLoading && items.length === 0 && <p className="quiet">Пока тихо: Шабнам ещё ничего не говорила сама.</p>}
            <div className="list">
              {items.map((i) => (
                <div className="row" key={i.id}>
                  <div style={{ minWidth: 0 }}>
                    <div><span className="chip">{ACTION[i.action] ?? i.action}</span> <span className="quiet">{when(i.createdAt)}{i.form ? ` · ${i.form}` : ""}{i.blockedReason ? ` · ${i.blockedReason}` : ""}</span></div>
                    {i.text && <p style={{ whiteSpace: "pre-wrap", overflowWrap: "anywhere" }}>{i.text}</p>}
                    {i.why && <p className="quiet">Почему: {i.why}</p>}
                  </div>
                </div>
              ))}
            </div>
          </>
        )}

        {tab === "memory" && (
          <>
            {memories.isLoading && <p className="quiet">Загружаю…</p>}
            {memories.isError && <p className="quiet">Не удалось загрузить. Обновите страницу.</p>}
            {forget.isError && <p className="quiet">Не получилось стереть. Попробуйте ещё раз.</p>}
            {!memories.isLoading && !memories.isError &&(memories.data?.items.length ?? 0) === 0 && <p className="quiet">Пока ничего не помнит. Память пополняется ночью.</p>}
            <div className="list">
              {(memories.data?.items ?? []).map((m) => (
                <div className="row" key={m.id}>
                  <div style={{ minWidth: 0, flex: 1 }}>
                    <div><span className="chip">{KIND[m.kind] ?? m.kind}</span> <span className="quiet">{when(m.occurredAt)}</span></div>
                    <p style={{ overflowWrap: "anywhere" }}>{m.text}</p>
                    {m.quote && <p className="quiet">«{m.quote}»</p>}
                  </div>
                  <button type="button" className="pill" disabled={forget.isPending} onClick={() => forget.mutate(m.id)}>Стереть</button>
                </div>
              ))}
            </div>
          </>
        )}
      </div>
    </div>
  );
}
