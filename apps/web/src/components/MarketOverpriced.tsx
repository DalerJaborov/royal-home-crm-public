import { useState } from "react";
import type { MarketOverpricedResponse } from "@royal-home/shared";
import { useMarketOverpriced } from "../hooks/useMarket";
import { useCan } from "../lib/permissions";
import { useAuthStore } from "../store/auth";
import { loadView } from "./rh2/Rh2ErrorState";
import { RhBlockState } from "./look/ui";
import { MarketOverpricedCard } from "./market/MarketOverpricedCard";

/**
 * «Наши объекты дороже рынка» (14.11.2026, карточки с фото — 06.12.2026): квартиры в продаже, которые просят больше,
 * чем в среднем просят на Somon и Paydo в том же районе, с теми же комнатами (и ремонтом, если он известен и объявлений
 * хватает). Повод поговорить с собственником о цене. Все числа и отбор считает сервер (GET /market/overpriced,
 * lib/market/overpriced.ts); здесь только показ. Честно о точности: это быстрая прикидка по сегменту, точный разбор
 * по площади и этажу открывает карточка объекта.
 *
 * Порядок: сначала обычные, потом «suspect» (выше рынка больше чем на 25% — похоже на ошибку в данных, ПОМЕТКА ИЗ #584:
 * им вместо кнопки «снизить цену» ведём в карточку проверить данные). Пусто — блок не рисуется вовсе.
 */

/** Сколько карточек видно до «Все»; каждое нажатие добавляет столько же. */
const PAGE = 6;

export function MarketOverpricedView({
  data,
  shown = PAGE,
  onMore,
  myAgentId = null,
  canPropose = false,
}: {
  data: MarketOverpricedResponse;
  shown?: number;
  onMore?: () => void;
  myAgentId?: string | null;
  canPropose?: boolean;
}) {
  if (data.items.length === 0) return null;
  const ordered = [...data.items.filter((i) => !i.suspect), ...data.items.filter((i) => i.suspect)];
  const visible = ordered.slice(0, shown);
  const firstSuspect = visible.findIndex((i) => i.suspect);
  return (
    <section className="ry-mk-ov-sec" aria-label="Наши объекты дороже рынка" data-testid="market-overpriced">
      <div className="ry-mk-sec-h">
        <h2>
          Наши объекты дороже рынка <span className="ry-mk-count">{ordered.length}</span>
        </h2>
        {visible.length < ordered.length && onMore && (
          <button type="button" className="ry-mk-more" onClick={onMore}>
            Все {ordered.length} →
          </button>
        )}
      </div>
      <p className="ry-mk-note">
        Квартиры, которые просят больше чем на {data.thresholdPercent}% выше типичной цены объявлений в том же районе и с теми же комнатами. Это
        прикидка: точный разбор по площади и этажу в карточке объекта. Цены в объявлениях не цены сделок.
      </p>
      <div className="ry-mk-ov-grid">
        {visible.map((i, idx) => (
          <div className="ry-mk-ov-cell" key={i.propertyId}>
            {idx === firstSuspect && firstSuspect >= 0 && (
              <p className="ry-mk-note" data-testid="market-overpriced-suspect-group">
                Проверьте карточку: цена выше рынка больше чем на 25%, это похоже на ошибку в данных.
              </p>
            )}
            <MarketOverpricedCard item={i} myAgentId={myAgentId} canPropose={canPropose} />
          </div>
        ))}
      </div>
      {data.truncated && <p className="ry-mk-note">Объектов больше предела выборки: проверены самые свежие.</p>}
    </section>
  );
}

export function MarketOverpriced() {
  const query = useMarketOverpriced();
  const can = useCan();
  const myAgentId = useAuthStore((s) => s.agent?.id ?? null);
  const [shown, setShown] = useState(PAGE);
  const view = loadView(query);
  if (view !== "ready") {
    return (
      <section className="ry-mk-ov-sec" aria-label="Наши объекты дороже рынка" aria-busy={view === "loading"}>
        <div className="ry-mk-sec-h">
          <h2>Наши объекты дороже рынка</h2>
        </div>
        <RhBlockState kind={view} onRetry={view === "loading" ? undefined : () => void query.refetch()} />
      </section>
    );
  }
  return (
    <MarketOverpricedView
      data={query.data as MarketOverpricedResponse}
      shown={shown}
      onMore={() => setShown((n) => n + PAGE)}
      myAgentId={myAgentId}
      canPropose={can("properties.editForeign")}
    />
  );
}
