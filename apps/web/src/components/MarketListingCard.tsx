import { Camera, ExternalLink } from "lucide-react";
import { marketContactText, type MarketBuyerListing } from "@royal-home/shared";
import { dushanbeDate } from "../lib/date";
import { formatArea, formatMoney } from "../lib/format";
import { marketSourceName } from "../lib/marketSource";
import { MarketShowPhoneButton } from "./MarketShowPhoneButton";
import { MarketWhatsAppButton } from "./MarketWhatsAppButton";
import { PropertyPhoto } from "./property/PropertyPhoto";

/**
 * КАРТОЧКА ОБЪЯВЛЕНИЯ С ПЛОЩАДКИ под клиентом (24.12.2026, владелец: «без фото и информации карточка неаккуратная, люди не поймут»).
 *
 * Понятна за две секунды: фото слева (на телефоне сверху) с числом фото, крупная цена и цена за м², комнаты, площадь,
 * этаж одной строкой, район или ориентир, кто продаёт (Собственник / Агентство), 2–3 метки «почему это нам подходит»,
 * дата размещения целиком и три действия словами. Фото грузит браузер агента прямо с хранилища площадки, лениво и без Referer
 * (сервер к площадкам не ходит, фото через наш сервер не идут: см. lib/market/listingMedia.ts); не открылось — аккуратная заглушка.
 * Стиль — общая карточка подбора (`PropertyPhoto`, `.chip`, граница и радиус как у `.client-match-grid`).
 */
export function listingLine(l: Pick<MarketBuyerListing, "rooms" | "areaSqm" | "floor" | "totalFloors">): string {
  const parts: string[] = [];
  if (l.rooms) parts.push(`${l.rooms}-комн.`);
  if (l.areaSqm) parts.push(`${formatArea(l.areaSqm)} м²`);
  if (l.floor) parts.push(l.totalFloors ? `${l.floor}/${l.totalFloors} этаж` : `${l.floor} этаж`);
  return parts.join(" · ");
}

/** Где: известный район и ориентир одной строкой. «Район не указан» здесь не пишем: это метка под строкой. */
export function listingWhere(l: Pick<MarketBuyerListing, "districtName" | "districtUnknown" | "landmark">): string {
  return [l.districtUnknown ? null : l.districtName, l.landmark].filter(Boolean).join(" · ");
}

/** Подпись метки для агента: «Ваш район» с сервера читается как район самого агента, а речь о районе клиента. */
export function reasonLabel(text: string): string {
  return text === "Ваш район" ? "Район клиента" : text;
}

function chipTone(text: string): string {
  if (/дешевле|^В бюджете$/.test(text)) return "chip ok";
  if (/выше|дороже|ниже бюджета/.test(text)) return "chip warn";
  return "chip";
}

export function MarketListingCard({
  listing: l,
  clientId,
  onContacted,
  onOpenPhotos,
}: {
  listing: MarketBuyerListing;
  clientId?: string;
  onContacted?: () => void;
  onOpenPhotos?: (photos: string[], index: number, more: number) => void;
}) {
  const hasPhoto = l.photos.length > 0;
  const where = listingWhere(l);
  const line = listingLine(l);
  return (
    <article className="mk-card" data-testid="market-card" data-seller={l.seller}>
      <div className={hasPhoto ? "mk-card-photo" : "mk-card-photo mk-card-photo-empty"}>
        {hasPhoto && onOpenPhotos ? (
          <button type="button" className="mk-card-photo-btn" onClick={() => onOpenPhotos(l.photos, 0, Math.max(0, l.photoCount - l.photos.length))} aria-label={`Открыть фото объявления, ${l.photos.length} шт.`}>
            <PropertyPhoto fill sources={[l.photos[0]]} referrerPolicy="no-referrer" alt="" />
          </button>
        ) : (
          <PropertyPhoto fill sources={[l.photos[0]]} referrerPolicy="no-referrer" alt="" />
        )}
        <span className={l.seller === "owner" ? "chip ok mk-card-badge" : "chip warn mk-card-badge"} data-testid="market-seller">
          {l.seller === "owner" ? "Собственник" : "Агентство"}
        </span>
        {l.photos.length > 1 && (
          <span className="mk-card-count" aria-hidden="true"><Camera className="w-3.5 h-3.5" /> {l.photos.length}</span>
        )}
      </div>
      <div className="mk-card-body">
        <div className="mk-card-head">
          <div className="mk-card-price">
            <b>{formatMoney(l.priceTjs, "TJS")}</b>
            {l.pricePerSqmTjs != null && <small>{formatMoney(l.pricePerSqmTjs, "TJS")} за м²</small>}
          </div>
        </div>
        {line && <p className="mk-card-line">{line}</p>}
        {where && <p className="mk-card-where">{where}</p>}
        {l.reasons.length > 0 && (
          <div className="mk-card-why" data-testid="market-reasons">
            {l.reasons.map((r) => <span key={r} className={chipTone(r)}>{reasonLabel(r)}</span>)}
          </div>
        )}
        {l.contact && (
          <p className="mk-card-contact" data-testid="market-contact-mark">{marketContactText(l.contact, dushanbeDate(l.contact.at))}</p>
        )}
        <div className="mk-card-acts">
          <MarketShowPhoneButton sourceUrl={l.sourceUrl} source={l.source} clientId={clientId} onDone={onContacted} label="Позвонить" />
          <MarketWhatsAppButton sourceUrl={l.sourceUrl} source={l.source} title={l.title} clientId={clientId} onDone={onContacted} />
        </div>
        <div className="mk-card-foot">
          <p className="mk-card-meta">{marketSourceName(l.source)} · размещено {dushanbeDate(l.publishedAt)}</p>
          <a className="mk-card-open" href={l.sourceUrl} target="_blank" rel="noopener noreferrer">
            <ExternalLink className="w-3.5 h-3.5" aria-hidden /> Открыть объявление
          </a>
        </div>
      </div>
    </article>
  );
}
