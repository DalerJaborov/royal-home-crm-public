import { useState } from "react";
import { Link } from "react-router-dom";
import type { Interaction } from "../../types";

/** Сколько номеров видно сразу; остальные — по кнопке «ещё N». */
const VISIBLE = 6;

/**
 * Объекты суточной строки автоподбора (25.12.2026, apps/api/src/lib/autoMatchHistory.ts).
 *
 * Вместо строки на каждый объект хронология держит одну строку на клиента в день:
 * «Автоподбор: за день подошло 14 объектов: №12, №40, №55 и ещё 11». Здесь — все
 * номера дня ссылками на объект, без отдельного экрана: первые шесть сразу, остальные
 * по «ещё N». Подешевевший объект подписан стрелкой вниз. Одна разметка на ПК и
 * телефон (InteractionTimeline рисуется в обеих карточках клиента).
 */
export function AutoMatchItems({ items }: { items: NonNullable<Interaction["autoMatchItems"]> }) {
  const [open, setOpen] = useState(false);
  if (items.length === 0) return null;
  const shown = open ? items : items.slice(0, VISIBLE);
  const hidden = items.length - shown.length;
  return (
    <div
      className="wrap"
      style={{ gap: 6, marginTop: 6 }}
      role="group"
      aria-label="Подошедшие объекты"
      onClick={(e) => e.stopPropagation()}
    >
      {shown.map((p) => {
        const label = `${p.drop ? "↓ " : ""}№${p.shortId}`;
        const title = [`Объект №${p.shortId}`, p.drop ? "подешевел" : null, p.near ?? null].filter(Boolean).join(" · ");
        return p.id ? (
          <Link key={`${p.id}-${p.shortId}`} className="chip" to={`/properties/${p.shortId}`} title={title} aria-label={title}>
            {label}
          </Link>
        ) : (
          <span key={`n-${p.shortId}`} className="chip mute" title={`${title} · объект удалён`}>
            {label}
          </span>
        );
      })}
      {hidden > 0 && (
        <button type="button" className="chip" onClick={() => setOpen(true)} aria-expanded={false}>
          ещё {hidden}
        </button>
      )}
    </div>
  );
}
