import type { MarketSeriesPoint } from "@royal-home/shared";
import { formatMoney, pluralizeRu } from "../../lib/format";

/**
 * ЛИНИЯ ДИНАМИКИ ЦЕНЫ ЗА м² НА КАРТОЧКЕ СЕГМЕНТА (06.12.2026): чистый inline SVG 96×28, без графической библиотеки
 * (на странице десятки карточек, тяжёлый график на каждой не нужен). Ряд приходит один на всю страницу
 * (GET /market/history/segments); здесь только показ.
 *
 * Честно о данных: ряд копится с 14.11.2026 и считается по району и числу комнат, БЕЗ ремонта. Меньше двух точек —
 * линии нет, вместо неё «динамика копится». Подпись рядом — изменение первой и последней точки, как в блоке
 * «Динамика рынка» карточки объекта: «+4%», «−3%» (настоящий минус, не дефис), «≈» при изменении меньше 1%.
 */

const W = 96;
const H = 28;
const PAD = 3;
const MINUS = "−";

export interface SparklineSummary {
  /** Изменение первой и последней точки, %, без округления; null — точек меньше двух или начало нулевое. */
  diff: number | null;
  /** «+4%», «−3%», «≈»; пустая строка, если динамики ещё нет. */
  label: string;
  first: number;
  last: number;
  /** Сколько суток между первой и последней точкой. */
  spanDays: number;
}

const DAY_MS = 24 * 3600_000;

export function sparklineSummary(points: readonly MarketSeriesPoint[]): SparklineSummary {
  const first = points[0]?.v ?? 0;
  const last = points[points.length - 1]?.v ?? 0;
  const spanDays = points.length >= 2 ? Math.max(0, Math.round((Date.parse(points[points.length - 1].day) - Date.parse(points[0].day)) / DAY_MS)) : 0;
  if (points.length < 2 || !(first > 0)) return { diff: null, label: "", first, last, spanDays };
  const diff = ((last - first) / first) * 100;
  if (Math.abs(diff) < 1) return { diff, label: "≈", first, last, spanDays };
  const rounded = Math.round(Math.abs(diff));
  return { diff, label: `${diff > 0 ? "+" : MINUS}${rounded}%`, first, last, spanDays };
}

/** Точки линии в координатах SVG: ось Y перевёрнута (больше цена — выше), все одинаковые значения — ровная линия по центру. */
export function sparklinePath(points: readonly MarketSeriesPoint[]): string {
  if (points.length < 2) return "";
  const values = points.map((p) => p.v);
  const min = Math.min(...values);
  const max = Math.max(...values);
  const span = max - min;
  const step = (W - PAD * 2) / (points.length - 1);
  return points
    .map((p, i) => {
      const x = PAD + i * step;
      const y = span === 0 ? H / 2 : H - PAD - ((p.v - min) / span) * (H - PAD * 2);
      return `${i === 0 ? "M" : "L"}${x.toFixed(1)} ${y.toFixed(1)}`;
    })
    .join(" ");
}

export function MarketSparkline({ points, scope }: { points: readonly MarketSeriesPoint[] | undefined; scope?: string }) {
  const series = points ?? [];
  if (series.length < 2) {
    return <span className="ry-mk-spark-empty" data-testid="market-sparkline-empty">динамика копится</span>;
  }
  const s = sparklineSummary(series);
  const days = s.spanDays;
  const title = scope ? `Динамика по всем ${scope}` : undefined;
  const aria = `Цена за м² за ${days} ${pluralizeRu(days, ["день", "дня", "дней"])}: было ${formatMoney(s.first, "TJS")}, стало ${formatMoney(s.last, "TJS")}`;
  return (
    <span className="ry-mk-spark" data-testid="market-sparkline" title={title}>
      {/* Цвет прямо в разметке (stroke=currentColor + color): в старом виде CSS нового вида не действует, линия не должна пропасть. */}
      <svg viewBox={`0 0 ${W} ${H}`} width={W} height={H} role="img" aria-label={aria} focusable="false" style={{ color: "var(--rh-ui-primary, rgb(var(--rgb-accent)))" }}>
        <path d={sparklinePath(series)} fill="none" stroke="currentColor" strokeWidth={2} strokeLinecap="round" strokeLinejoin="round" />
      </svg>
      <b className="ry-mk-spark-diff" data-trend={s.diff == null ? "flat" : s.label === "≈" ? "flat" : s.diff > 0 ? "up" : "down"}>{s.label}</b>
    </span>
  );
}
