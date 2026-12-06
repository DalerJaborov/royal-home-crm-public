import type { MarketSegmentStat, MarketSeriesPoint } from "@royal-home/shared";
import { MARKET_REPAIR_LABEL } from "@royal-home/shared";
import { formatMoney } from "../../lib/format";
import { MarketSparkline } from "./MarketSparkline";

/**
 * КАРТОЧКА СЕГМЕНТА РЫНКА (06.12.2026): район × комнаты × ремонт одной карточкой — типичная цена за м², «обычно»
 * за объект, число объявлений и линия динамики. Все числа считает сервер (GET /market/segments), здесь только показ.
 *
 * «Данных мало» (меньше порога выборки) — приглушённая карточка БЕЗ чисел и без линии: цифра по трём объявлениям
 * хуже, чем её отсутствие. Линия по району и комнатам БЕЗ ремонта (ряд так копится), поэтому у неё подпись-title
 * «динамика по всем …»: иначе «с ремонтом +4%» читалось бы как динамика именно ремонта.
 */

export function repairText(repair: MarketSegmentStat["repair"]): string {
  return repair ? MARKET_REPAIR_LABEL[repair] : "ремонт не указан";
}

export function MarketSegmentCard({ s, minSample, series }: { s: MarketSegmentStat; minSample: number; series?: readonly MarketSeriesPoint[] }) {
  const scope = `${s.rooms}-комн. района ${s.districtName}`;
  return (
    <article className="ry-mk-seg" data-enough={s.enough} data-testid="market-segment-card">
      <header className="ry-mk-seg-h">
        <h3>
          {s.rooms} комн. · {repairText(s.repair)}
        </h3>
        <p>{s.districtName}</p>
      </header>
      {s.enough ? (
        <>
          <div className="ry-mk-seg-main">
            {s.medianPerSqmTjs != null ? (
              <span className="ry-mk-seg-price">
                <b className="ry-num">{formatMoney(s.medianPerSqmTjs, "TJS")}</b>
                <small>/м²</small>
              </span>
            ) : (
              <span className="ry-mk-seg-price">
                <b className="ry-num">{s.medianPriceTjs != null ? formatMoney(s.medianPriceTjs, "TJS") : "—"}</b>
              </span>
            )}
            <MarketSparkline points={series} scope={scope} />
          </div>
          {s.medianPerSqmTjs != null ? (
            s.medianPriceTjs != null && <p className="ry-mk-seg-sub">обычно {formatMoney(s.medianPriceTjs, "TJS")}</p>
          ) : (
            <p className="ry-mk-seg-sub">цена за м² указана не везде</p>
          )}
        </>
      ) : (
        <p className="ry-mk-seg-few">
          Данных мало: {s.count} из {minSample} нужных
        </p>
      )}
      <footer className="ry-mk-seg-f">
        <span>{s.count} объявл.</span>
        {s.newLast7Days > 0 && <span>+{s.newLast7Days} за неделю</span>}
      </footer>
    </article>
  );
}
