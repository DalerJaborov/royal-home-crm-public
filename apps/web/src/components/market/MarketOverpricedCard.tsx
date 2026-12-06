import { Link } from "react-router-dom";
import { formatPropertyCode, type MarketOverpricedItem } from "@royal-home/shared";
import { useMarketPriceReview } from "../../hooks/useMarket";
import { formatArea, formatMoney } from "../../lib/format";
import { toast } from "../../store/toast";
import { PropertyPhoto } from "../property/PropertyPhoto";

/**
 * КАРТОЧКА «НАШ ОБЪЕКТ ДОРОЖЕ РЫНКА» (06.12.2026): фото, на сколько процентов выше, номер и район, цена и ориентир.
 * Вся карточка — ссылка на объект; кнопка стоит РЯДОМ со ссылкой, а не внутри неё.
 *
 * Кнопка по ролям: «Предложить снизить цену» — тому, у кого право market.priceReview, и только на чужом объекте
 * (ответственному агенту уйдёт одно уведомление, не чаще раза в сутки на объект); на своём объекте вместо неё
 * ссылка «Разобрать цену» в карточку, где лежит совет по цене. Объект с пометкой «suspect» (выше рынка больше чем на
 * 25%: похоже на ошибку в данных) кнопки не получает вовсе: сначала проверить карточку, а не просить собственника
 * снижать цену, которая, скорее всего, просто набрана неверно.
 */

export function MarketOverpricedCard({ item, myAgentId, canPropose }: { item: MarketOverpricedItem; myAgentId: string | null; canPropose: boolean }) {
  const review = useMarketPriceReview();
  const href = `/properties/${item.shortId}`;
  // Тот же получатель, что выберет сервер (assignedAgentId ?? intakeAgentId): «мой объект» по тому же правилу.
  const mine = myAgentId != null && item.reviewRecipientId === myAgentId;
  const suspect = item.suspect === true;

  const send = () => {
    review.mutate(item.propertyId, {
      onError: (err) => toast.error(err.message || "Не удалось отправить"),
    });
  };
  const done = review.data;

  return (
    <article className="ry-mk-ov" data-suspect={suspect} data-testid="market-overpriced-card">
      <Link to={href} className="ry-mk-ov-link" aria-label={`${formatPropertyCode(item.shortId)}: открыть объект`}>
        <span className="ry-mk-ov-photo">
          <PropertyPhoto sources={[item.coverThumbUrl]} fill />
          <span className="ry-mk-ov-badge">{suspect ? "Проверьте карточку" : `+${item.diffPercent}%`}</span>
        </span>
        <span className="ry-mk-ov-body">
          <b>
            {formatPropertyCode(item.shortId)} · {item.rooms} комн. · {item.districtName} · {formatArea(item.areaSqm)} м²
          </b>
          {suspect ? (
            <span className="ry-mk-ov-sub">Цена выше рынка больше чем на 25%: похоже на ошибку в данных</span>
          ) : (
            <span className="ry-mk-ov-sub">
              {formatMoney(item.askingPriceTjs, "TJS")} · рынок ≈ {formatMoney(item.estimatedPriceTjs, "TJS")}
            </span>
          )}
          <small>по {item.sampleSize} объявл.</small>
        </span>
      </Link>
      {suspect ? (
        <Link to={href} className="ry-mk-ov-act ry-mk-ov-check">
          Проверить карточку
        </Link>
      ) : mine ? (
        <Link to={href} className="ry-mk-ov-act ry-mk-ov-check">
          Разобрать цену
        </Link>
      ) : canPropose ? (
        done ? (
          // Не выключенная кнопка, а статус: выключенные кнопки раздела приглушены, и «Отправлено» стало бы нечитаемым.
          <span className="ry-mk-ov-act ry-mk-ov-done" role="status">
            {!done.delivered
              ? "Агент отключил такие уведомления"
              : done.alreadySent
                ? "Уже отправлено за последние сутки"
                : `Отправлено: ${done.recipientName}`}
          </span>
        ) : (
          <button type="button" className="ry-mk-ov-act" onClick={send} disabled={review.isPending} aria-busy={review.isPending}>
            {review.isPending ? "Отправляем…" : "Предложить снизить цену"}
          </button>
        )
      ) : null}
    </article>
  );
}
