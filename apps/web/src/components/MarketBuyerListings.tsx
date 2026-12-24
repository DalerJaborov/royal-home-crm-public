import { ExternalLink, Search } from "lucide-react";
import { useQueryClient } from "@tanstack/react-query";
import { marketContactText, MARKET_BUYER_PLACED_MAX_DAYS, type MarketBuyerListing, type MarketBuyerListingsResponse, type MarketBuyerSummary } from "@royal-home/shared";
import { useMarketBuyerListings } from "../hooks/useMarket";
import { dushanbeDate } from "../lib/date";
import { formatArea, formatMoney } from "../lib/format";
import { marketSourceName } from "../lib/marketSource";
import { MarketShowPhoneButton } from "./MarketShowPhoneButton";
import { MarketWhatsAppButton } from "./MarketWhatsAppButton";
import { Rh2EmptyState } from "./rh2/Rh2EmptyState";
import { Rh2ErrorState } from "./rh2/Rh2ErrorState";

/**
 * «С площадок (Somon/Paydo)» — секция подбора покупателя рядом с нашими объектами (10.11.2026).
 *
 * Это ЧУЖИЕ объявления: наши объекты тут не показываются (сервер убирает всё, что признано нашим),
 * а подпись под заголовком и чип «Чужое» на каждой строке говорят это прямо. Один адаптивный
 * компонент для ПК и телефона: на телефоне карточка клиента рисует тот же узел (`overviewProperties`),
 * раскладку ≤820 px даёт сама тема. Все отборы и порядок считает сервер
 * (GET /clients/:id/market-listings); здесь только показ.
 *
 * Узкий подбор (17.11.2026): сервер отдаёт лучшие десять (район, комнаты, цена около бюджета, только
 * собственники, только то, что сбор видел за последние дни); остальное — кнопкой «Показать ещё».
 * Объявление без района — внизу и с подписью «район не указан».
 *
 * Действия у каждого объявления (17.11.2026): «Написать в WhatsApp», «Показать номер» (Paydo — «Номер на сайте»)
 * и ссылка на само объявление. Номер — одной дверью POST /market/listing-contact (темп Somon, закрытый номер
 * владельца нашего объекта, отметка «номер брал такой-то»). Отметка видна всем агентам под строкой, чтобы двое
 * не звонили одному хозяину; сюда же попадает «продавца уже ведёт агент» из поиска собственников.
 * Один компонент на ПК и телефон: обе карточки клиента рисуют его сами (сторож lib/__tests__/cardActionParity.test.ts).
 */

function listingMain(l: MarketBuyerListing): string {
  const parts: string[] = [];
  if (l.rooms) parts.push(`${l.rooms} к`);
  if (l.areaSqm) parts.push(`${formatArea(l.areaSqm)} м²`);
  if (l.floor) parts.push(l.totalFloors ? `${l.floor}/${l.totalFloors} эт.` : `${l.floor} эт.`);
  return parts.length ? parts.join(" · ") : l.title;
}

/**
 * Одна короткая строка над списком (14.11.2026): типичная цена объявлений в районе и с комнатами покупателя
 * и как его бюджет к ней относится. Числа считает сервер (порог MIN_SAMPLE приходит как minSample); меньше
 * порога строка честно говорит «данных мало» и чисел не показывает. Тот же узел на ПК и телефоне.
 */
export function marketBuyerLineText(m: MarketBuyerSummary): string | null {
  const place = [m.districtName, m.rooms ? `${m.rooms}-комнатные` : null].filter(Boolean).join(", ");
  if (m.status === "no_segment") {
    // Подсказка только когда района ИЛИ комнат правда нет в пожеланиях. Район и комнаты названы, а сегмента нет —
    // значит желание не про квартиру (дом, участок): просьба «укажите район и комнаты» была бы ложной (06.12.2026).
    if (m.districtName && m.rooms) return null;
    return "Укажите район и число комнат в пожеланиях, тогда здесь появится типичная цена рынка.";
  }
  if (m.status === "insufficient") {
    return `Рынок (${place}): данных мало, объявлений ${m.count}, для цены нужно от ${m.minSample}. Цен не называем.`;
  }
  const typical = `${formatMoney(m.medianPriceTjs ?? 0, "TJS")}${m.medianPerSqmTjs != null ? ` (${formatMoney(m.medianPerSqmTjs, "TJS")}/м²)` : ""}`;
  const head = `Рынок (${place}): типичная цена ${typical} по ${m.count} объявл.`;
  const p = m.budgetVsMedianPercent;
  if (p == null) return head;
  if (p === 0) return `${head} Бюджет клиента равен типичной цене.`;
  return `${head} Бюджет клиента на ${Math.abs(p)}% ${p > 0 ? "выше" : "ниже"} типичной цены.`;
}

export interface MarketBuyerMore {
  /** Есть ли ещё страница. */
  hasMore: boolean;
  loading: boolean;
  /** Прошлая попытка «Показать ещё» не удалась. */
  failed?: boolean;
  onMore: () => void;
}

/**
 * `data` — первая страница (подписи, строка рынка, total), `listings` — все загруженные страницы подряд.
 * Без `listings` показывается первая страница.
 */
export function MarketBuyerListingsView({
  data,
  listings = data.listings,
  more,
  clientId,
  onContacted,
}: {
  data: MarketBuyerListingsResponse;
  listings?: MarketBuyerListing[];
  more?: MarketBuyerMore;
  /** Карточка клиента: с ней сервер ставит отметку «уже связывались». */
  clientId?: string;
  /** Номер взяли — обновить отметки. */
  onContacted?: () => void;
}) {
  if (data.status === "not_buyer" || data.status === "pending_acceptance") return null;
  return (
    <section className="card" aria-label="Объявления с площадок" data-testid="market-buyer-listings">
      <div className="sec-h stack">
        <h2>С сайтов объявлений</h2>
      </div>
      <p className="sub" title={data.freshDays > 0 ? `Размещены за последние ${MARKET_BUYER_PLACED_MAX_DAYS} дней, на сайте были за последние ${data.freshDays} ${daysWord(data.freshDays)}. Цены в объявлениях не цены сделок.` : undefined}>
        Чужие объявления, не наши объекты{data.criteria.length > 0 ? `. Ищем: ${data.criteria.join(", ")}` : ""}.{data.ownersOnly?.enabled && data.ownersOnly.total > 0 ? ` Только собственники: ${data.ownersOnly.kept} из ${data.ownersOnly.total}.` : ""}{data.ownersOnly && !data.ownersOnly.enabled && data.ownersOnly.total > data.ownersOnly.owners ? ` Сначала лучшие от собственников, агентства ниже: ${data.ownersOnly.total - data.ownersOnly.owners} из ${data.ownersOnly.total}.` : ""}
      </p>
      {data.status === "ok" && data.clientDistrictMissing && (
        <p className="sub" data-testid="market-district-missing">Район в пожеланиях не указан, поэтому подбор по всему городу.</p>
      )}
      {data.market && data.market.status !== "insufficient" && marketBuyerLineText(data.market) && (
        <p className="sub" style={{ marginTop: 10, fontWeight: 600 }} data-testid="market-buyer-line">{marketBuyerLineText(data.market)}</p>
      )}
      {data.status === "no_criteria" ? (
        <Rh2EmptyState
          icon={Search}
          title="Не из чего подбирать"
          hint="Укажите район или бюджет в пожеланиях покупателя — тогда здесь появятся объявления."
        />
      ) : listings.length === 0 ? (
        <Rh2EmptyState icon={Search} title="Сейчас на площадках нет подходящих объявлений" hint="Список обновляется по мере появления новых." />
      ) : (
        <>
          <div className="list">
            {listings.map((l, idx) => (
              <div className="mk-item" key={l.sourceUrl} style={idx > 0 ? { borderTop: "1px solid var(--line, rgba(0,0,0,.08))" } : undefined}>
              <div className="row mk-row" style={{ borderTop: 0 }}>
                <div className="t">
                  <b>
                    <a
                      href={l.sourceUrl}
                      target="_blank"
                      rel="noopener noreferrer"
                      className="inline-flex items-center gap-1"
                      aria-label={`${listingMain(l)}, ${marketSourceName(l.source)}: открыть объявление на сайте`}
                    >
                      {listingMain(l)}
                      <ExternalLink className="w-3 h-3 shrink-0" aria-hidden />
                    </a>
                  </b>
                  <span>
                    <span className="mk-tag" title="Чужое объявление, не наш объект">С сайта</span>{" "}
                    {[marketSourceName(l.source), l.districtUnknown ? "район не указан" : l.districtName, `размещено ${dushanbeDate(l.publishedAt)}`]
                      .filter(Boolean)
                      .join(" · ")}
                  </span>
                  {l.contact && (
                    <span style={{ color: "var(--warn)" }} data-testid="market-contact-mark">{marketContactText(l.contact, dushanbeDate(l.contact.at))}</span>
                  )}
                </div>
                <span className="meta mk-price">
                  <b>{formatMoney(l.priceTjs, "TJS")}</b>
                  {l.pricePerSqmTjs != null && <small>{formatMoney(l.pricePerSqmTjs, "TJS")}/м²</small>}
                </span>
                {/* Действия маленькими значками справа в строке (22.11.2026): три большие серые кнопки под каждой строкой убраны. */}
                <span className="mk-acts">
                  <MarketWhatsAppButton compact sourceUrl={l.sourceUrl} source={l.source} title={l.title} clientId={clientId} onDone={onContacted} />
                  <MarketShowPhoneButton compact sourceUrl={l.sourceUrl} source={l.source} clientId={clientId} onDone={onContacted} />
                  <a className="mk-ico" href={l.sourceUrl} target="_blank" rel="noopener noreferrer" aria-label="Открыть объявление на сайте" title="Открыть объявление">
                    <ExternalLink className="w-3.5 h-3.5" aria-hidden />
                  </a>
                </span>
              </div>
              {/* Причина — отдельной строкой под объявлением: в самой строке тема режет текст многоточием, а по этой фразе агент выбирает, кому звонить. */}
              {l.reason && (
                <p className="sub" style={{ margin: "0 0 12px", color: "var(--ink)" }} data-testid="market-reason" data-seller={l.seller}>{l.reason}</p>
              )}
              </div>
            ))}
          </div>
          {data.total > listings.length && (
            <p className="sub">Показаны лучшие {listings.length} из {data.total}{data.totalIsLowerBound ? "+" : ""}.</p>
          )}
          {more?.hasMore && (
            <button type="button" className="pill ghost" onClick={more.onMore} disabled={more.loading} data-testid="market-buyer-more">
              {more.loading ? "Загружаем…" : "Показать ещё"}
            </button>
          )}
          {more?.failed && !more.loading && <p className="sub" role="status">Не удалось загрузить ещё, нажмите кнопку ещё раз.</p>}
        </>
      )}
    </section>
  );
}

/** «суток» после числа: 1 сутки, 2–4 суток, 5+ суток — во всех случаях «суток», кроме 1 и 21, 31… */
function daysWord(n: number): string {
  return n % 10 === 1 && n % 100 !== 11 ? "сутки" : "суток";
}

export function MarketBuyerListings({ clientId }: { clientId: string }) {
  const qc = useQueryClient();
  const query = useMarketBuyerListings(clientId);
  const { isLoading, refetch, isFetching } = query;
  const pages = query.data?.pages ?? [];
  const data = pages[0];
  if (isLoading) {
    return (
      <section className="card" aria-busy="true" aria-label="Объявления с площадок">
        <div className="sec-h stack"><h2>С сайтов объявлений</h2></div>
        <p role="status" className="sub">Ищем на площадках…</p>
      </section>
    );
  }
  // Сбой «Показать ещё» не прячет уже показанное: экран ошибки — только когда нет первой страницы.
  if (!data) {
    return (
      <section className="card" aria-label="Объявления с площадок">
        <div className="sec-h stack"><h2>С сайтов объявлений</h2></div>
        <Rh2ErrorState message="Не удалось загрузить объявления с площадок." onRetry={() => void refetch()} retrying={isFetching} />
      </section>
    );
  }
  return (
    <MarketBuyerListingsView
      data={data}
      listings={pages.flatMap((p) => p.listings)}
      clientId={clientId}
      onContacted={() => void qc.invalidateQueries({ queryKey: ["client-match", clientId, "market"] })}
      more={{ hasMore: !!query.hasNextPage, loading: query.isFetchingNextPage, failed: query.isFetchNextPageError, onMore: () => void query.fetchNextPage() }}
    />
  );
}
