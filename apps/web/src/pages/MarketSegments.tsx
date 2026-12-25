import { useMemo, useState, type ReactNode } from "react";
import { TrendingUp } from "lucide-react";
import type { MarketSegmentsResponse, MarketSeriesPoint } from "@royal-home/shared";
import { MARKET_REPAIR_LABEL, MARKET_SEGMENT_REPAIRS, marketSeriesKey } from "@royal-home/shared";
import { useDistricts } from "../hooks/useDistricts";
import { useMarketSegments, useMarketSegmentSeries } from "../hooks/useMarket";
import { marketSourceName } from "../lib/marketSource";
import { MarketOverpriced } from "../components/MarketOverpriced";
import { MarketSegmentCard } from "../components/market/MarketSegmentCard";
import { PageHeader } from "../components/rh2/PageHeader";
import { Rh2EmptyState } from "../components/rh2/Rh2EmptyState";
import { loadView } from "../components/rh2/Rh2ErrorState";
import { Rh2Screen } from "../components/rh2/Rh2Screen";
import { RhBlockState, RhSegmented, type RhChoice } from "../components/look/ui";
import { RoyalPicker } from "../components/look/shell/RoyalPicker";
import { MarketingSection } from "../components/look/marketing/MarketingSection";

/**
 * «Цены рынка» (10.11.2026, карточки и динамика — 06.12.2026): типичная цена за м² и за объект по сегментам
 * район × комнаты × ремонт, по активным объявлениям Somon и Paydo. Все числа считает сервер (GET /market/segments);
 * сегмент меньше порога (число приходит с сервера как minSample) показывается без цифр, с пометкой «Данных мало».
 *
 * Один адаптивный узел: фильтры на ПК — кнопки-переключатели, на телефоне (≤640 px) — ряд выборов из списка;
 * оба набора стоят в разметке, нужный показывает CSS (theme-look-royal-marketing.css). Строка фильтров липкая.
 * Линии динамики на карточках — ОДИН запрос на страницу (GET /market/history/segments), не по запросу на карточку.
 * «Средней» цены на экране нет: только типичная (медиана) — среднее путало, где выбросы тянут число вверх.
 */

/** Сколько карточек видно до «Показать ещё»: список не растёт без предела. */
const PAGE = 30;
/** Сервер считает рынок только по Душанбе (city в запросе по умолчанию): районы других городов в списке не нужны. */
const MARKET_CITY = "Душанбе";
/** Районов больше этого — район и на ПК выбирается списком: кнопки не умещаются в ряд. */
const DISTRICT_BUTTONS_MAX = 8;

type RoomsFilter = "all" | "1" | "2" | "3" | "4";
type BuildingFilter = "all" | "new" | "secondary";

const ROOM_CHOICES: readonly RhChoice<RoomsFilter>[] = [
  { id: "all", label: "Все" },
  { id: "1", label: "1" },
  { id: "2", label: "2" },
  { id: "3", label: "3" },
  { id: "4", label: "4" },
];
const BUILDING_CHOICES: readonly RhChoice<BuildingFilter>[] = [
  { id: "all", label: "Любой" },
  { id: "new", label: "Новостройка" },
  { id: "secondary", label: "Вторичка" },
];

/** «14.11.2026» по Душанбе. */
function staleDate(iso: string): string {
  return new Date(iso).toLocaleDateString("ru-RU", { timeZone: "Asia/Dushanbe", day: "2-digit", month: "2-digit", year: "numeric" });
}

export function MarketSegmentsView({
  data,
  shown,
  onMore,
  buildingFilter = false,
  series,
  onReset,
}: {
  data: MarketSegmentsResponse;
  shown: number;
  onMore: () => void;
  buildingFilter?: boolean;
  series?: Record<string, MarketSeriesPoint[]>;
  onReset?: () => void;
}) {
  const visible = data.segments.slice(0, shown);
  // Сбор площадки стоит: цены прежние, и экран честно говорит, от какого они числа (25.12.2026).
  const stale = (data.staleSources ?? []).map((x) => `данные ${marketSourceName(x.source)} от ${staleDate(x.lastSeenAt)}`).join(", ");
  const sourcesLine = data.sources.map((x) => `${marketSourceName(x.source)} ${x.count}`).join(" · ");
  return (
    <>
      <section className="ry-mk-seg-sec" aria-label="Сегменты рынка" data-testid="market-segments">
        <div className="ry-mk-sec-h">
          <h2>Сегменты</h2>
        </div>
        {stale && (
          <p className="ry-mk-stale" role="note" data-testid="market-stale">
            {stale[0].toUpperCase()}{stale.slice(1)}: новых объявлений с тех пор нет, цены могли измениться.
          </p>
        )}
        {data.segments.length === 0 ? (
          <Rh2EmptyState
            icon={TrendingUp}
            title="По этим условиям объявлений нет"
            hint="Уберите часть фильтров."
            action={onReset ? <button type="button" className="pill ghost" onClick={onReset}>Сбросить</button> : undefined}
          />
        ) : (
          <>
            <div className="ry-mk-grid">
              {visible.map((s) => (
                <MarketSegmentCard key={s.key} s={s} minSample={data.minSample} series={series?.[marketSeriesKey(s.districtName, s.rooms)]} />
              ))}
            </div>
            {visible.length < data.segments.length && (
              <button type="button" className="pill ghost ry-mk-showmore" onClick={onMore}>
                Показать ещё · {data.segments.length - visible.length}
              </button>
            )}
          </>
        )}
      </section>
      <details className="ry-mk-how">
        <summary>Как считаем</summary>
        <div className="ry-mk-how-b">
          <p>
            Берём активные объявления за {data.windowDays} дней{sourcesLine ? ` (${sourcesLine})` : ""}. Один объект на двух площадках считается один
            раз.
          </p>
          <p>
            Типичная цена — медиана: половина объявлений дешевле, половина дороже. Сегмент меньше {data.minSample} объявлений числа не получает.
            Цены в объявлениях — не цены сделок.
          </p>
          <p>
            Линия на карточке — как менялась типичная цена за м² в районе с таким числом комнат (любой ремонт). Она копится с 14 ноября 2026,
            раньше данных нет.
          </p>
          {buildingFilter && (
            <p>У Somon нет признака «новостройка / вторичка»: при этом фильтре его объявления не учитываются, цифры — по остальным площадкам.</p>
          )}
          {data.truncated && <p>Выборка упёрлась в предел: цифры по самым свежим объявлениям.</p>}
        </div>
      </details>
    </>
  );
}

/** Подпись и выбор в один ряд: «Район: Сино ▾» на телефоне. Подпись видна глазами, у кнопки она же в aria-label. */
function PickerChip({ caption, children }: { caption: string; children: ReactNode }) {
  return (
    <span className="ry-mk-pick">
      <span className="ry-mk-pick-l" aria-hidden>
        {caption}:
      </span>
      {children}
    </span>
  );
}

export function MarketSegments() {
  return <MarketingSection><MarketSegmentsScreen /></MarketingSection>;
}

function MarketSegmentsScreen() {
  const [district, setDistrict] = useState("");
  const [rooms, setRooms] = useState<RoomsFilter>("all");
  const [repair, setRepair] = useState("");
  const [building, setBuilding] = useState<BuildingFilter>("all");
  const [shown, setShown] = useState(PAGE);
  const districts = useDistricts();

  const filters = useMemo(
    () => ({
      ...(district ? { districtName: district } : {}),
      ...(rooms !== "all" ? { rooms: Number(rooms) } : {}),
      ...(repair ? { repair: repair as (typeof MARKET_SEGMENT_REPAIRS)[number] } : {}),
      ...(building !== "all" ? { building } : {}),
    }),
    [district, rooms, repair, building]
  );
  const segments = useMarketSegments(filters);
  const seriesQuery = useMarketSegmentSeries(building !== "all" ? building : undefined);
  const reset = () => setShown(PAGE);
  const clearAll = () => {
    setDistrict("");
    setRooms("all");
    setRepair("");
    setBuilding("all");
    reset();
  };

  const districtNames = useMemo(() => (districts.data ?? []).filter((d) => d.city === MARKET_CITY).map((d) => d.name), [districts.data]);
  const districtChoices = useMemo<RhChoice<string>[]>(() => [{ id: "all", label: "Все" }, ...districtNames.map((n) => ({ id: n, label: n }))], [districtNames]);
  const districtOptions = useMemo(() => [{ value: "", label: "Все районы" }, ...districtNames.map((n) => ({ value: n, label: n }))], [districtNames]);
  const districtAsPicker = districtNames.length > DISTRICT_BUTTONS_MAX;
  const roomOptions = ROOM_CHOICES.map((c) => ({ value: c.id, label: c.id === "all" ? "Любые" : `${c.id} комн.` }));
  const buildingOptions = BUILDING_CHOICES.map((c) => ({ value: c.id, label: c.id === "all" ? "Любой дом" : String(c.label) }));
  const repairOptions = [{ value: "", label: "Любой ремонт" }, ...MARKET_SEGMENT_REPAIRS.map((r) => ({ value: r, label: MARKET_REPAIR_LABEL[r] }))];
  const repairChoices: readonly RhChoice<string>[] = [
    { id: "any", label: "Любой" },
    ...MARKET_SEGMENT_REPAIRS.map((r) => ({ id: r as string, label: MARKET_REPAIR_LABEL[r] })),
  ];

  const view = loadView(segments);
  return (
    <Rh2Screen title="Цены рынка">
      <PageHeader title="Цены рынка" sub="Сколько стоят квартиры по районам, комнатам и ремонту — по объявлениям Somon и Paydo." />

      <div className="ry-mk-filters" role="group" aria-label="Фильтры рынка">
        <div className="ry-mk-fl-desk">
          <div className="ry-mk-fl-row">
            <span className="ry-mk-fl-l">Район</span>
            {districtAsPicker ? (
              <RoyalPicker label="Район" value={district} options={districtOptions} onChange={(v) => { setDistrict(v); reset(); }} />
            ) : (
              <RhSegmented
                label="Район"
                className="ry-mk-seg-row"
                value={district || "all"}
                options={districtChoices}
                onChange={(v) => {
                  setDistrict(v === "all" ? "" : v);
                  reset();
                }}
              />
            )}
          </div>
          <div className="ry-mk-fl-row">
            <span className="ry-mk-fl-l">Комнаты</span>
            <RhSegmented label="Комнаты" value={rooms} options={ROOM_CHOICES} onChange={(v) => { setRooms(v); reset(); }} />
          </div>
          <div className="ry-mk-fl-row">
            <span className="ry-mk-fl-l">Дом</span>
            <RhSegmented label="Тип дома" value={building} options={BUILDING_CHOICES} onChange={(v) => { setBuilding(v); reset(); }} />
          </div>
          <div className="ry-mk-fl-row">
            <span className="ry-mk-fl-l">Ремонт</span>
            <RhSegmented
              label="Ремонт"
              className="ry-mk-seg-row"
              value={repair || "any"}
              options={repairChoices}
              onChange={(v) => {
                setRepair(v === "any" ? "" : v);
                reset();
              }}
            />
          </div>
        </div>
        <div className="ry-mk-fl-mob">
          <PickerChip caption="Район">
            <RoyalPicker label="Район" value={district} options={districtOptions} onChange={(v) => { setDistrict(v); reset(); }} />
          </PickerChip>
          <PickerChip caption="Комн.">
            <RoyalPicker label="Комнаты" value={rooms} options={roomOptions} onChange={(v) => { setRooms(v as RoomsFilter); reset(); }} />
          </PickerChip>
          <PickerChip caption="Дом">
            <RoyalPicker label="Тип дома" value={building} options={buildingOptions} onChange={(v) => { setBuilding(v as BuildingFilter); reset(); }} />
          </PickerChip>
          <PickerChip caption="Ремонт">
            <RoyalPicker label="Ремонт" value={repair} options={repairOptions} onChange={(v) => { setRepair(v); reset(); }} />
          </PickerChip>
        </div>
      </div>

      <MarketOverpriced />

      {view !== "ready" ? (
        <section className="ry-mk-seg-sec" aria-label="Сегменты рынка" aria-busy={view === "loading"}>
          <div className="ry-mk-sec-h">
            <h2>Сегменты</h2>
          </div>
          {view === "loading" ? (
            <div className="ry-mk-grid" role="status" aria-label="Считаем цены по объявлениям">
              {Array.from({ length: 6 }, (_, i) => (
                <div className="ry-mk-seg ry-mk-seg-skel" key={i} aria-hidden />
              ))}
            </div>
          ) : (
            <RhBlockState kind={view} onRetry={() => void segments.refetch()} />
          )}
        </section>
      ) : (
        <MarketSegmentsView
          data={segments.data as MarketSegmentsResponse}
          shown={shown}
          onMore={() => setShown((n) => n + PAGE)}
          buildingFilter={building !== "all"}
          series={seriesQuery.data?.series}
          onReset={clearAll}
        />
      )}
    </Rh2Screen>
  );
}
