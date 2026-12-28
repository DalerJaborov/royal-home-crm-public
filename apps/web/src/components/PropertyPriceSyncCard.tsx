import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { api } from "../lib/api";
import { Card } from "./rh2/Card";
import { NARRATION_ANCHOR } from "./PropertyNarrationManager";

/** Ответ GET /properties/:id/price-sync (apps/api/src/lib/priceChangeFollowUp.ts::priceSyncReport). */
interface PriceSyncIssue {
  part: "DESCRIPTION" | "COVER" | "VOICE";
  code: string;
  text: string;
  action: "REMAKE" | "REDRAW_COVER" | "OPEN_VOICE" | null;
}
interface PriceSyncReport {
  priceTjs: number | null;
  voicePreparing: boolean;
  issues: PriceSyncIssue[];
  /** Кнопки — только тем, кому сервер их разрешит (иначе 403 после нажатия). */
  canRemake?: boolean;
  canRedrawCover?: boolean;
}

const PART_LABEL: Record<PriceSyncIssue["part"], string> = { DESCRIPTION: "Описание", COVER: "Обложка", VOICE: "Озвучка" };

/**
 * «ПОСЛЕ СМЕНЫ ЦЕНЫ» (28.12.2026, правило владельца: описание, обложка, озвучка — всегда с ценой карточки). Пусто, пока
 * всё совпадает. Иначе — строка на каждый пункт и кнопка: перемонтаж (тот же путь, что «Вернуть монтажёру»), перерисовать
 * обложку, открыть озвучку. Один блок на компьютер и телефон: стоит рядом с озвучкой.
 */
export function PropertyPriceSyncCard({ propertyId, factsKey }: { propertyId: string; factsKey: string }) {
  const qc = useQueryClient();
  const key = ["property", propertyId, "price-sync", factsKey];
  const { data, isError } = useQuery({ queryKey: key, queryFn: () => api<PriceSyncReport>(`/properties/${propertyId}/price-sync`), staleTime: 60_000 });
  const refresh = () => qc.invalidateQueries({ queryKey: ["property"] });
  const remake = useMutation({
    mutationFn: () => api(`/properties/${propertyId}/send-back-to-montajer`, { method: "POST", body: { reason: "PRICE_IN_PICTURE" } }),
    onSettled: refresh,
  });
  const redraw = useMutation({
    mutationFn: () => api(`/properties/${propertyId}/cover/regenerate`, { method: "POST", timeoutMs: 600_000 }),
    onSettled: refresh,
  });
  if (isError && !data) {
    return <div className="quiet" data-testid="property-price-sync-error"><span className="dot warn" /><span className="txt">Не удалось проверить, обновились ли подпись, обложка и озвучка после смены цены. Обновите страницу.</span></div>;
  }
  if (!data?.issues.length) return null;
  const failure = remake.error ?? redraw.error;

  return (
    <Card tight title="После смены цены" id="rh-price-sync" className="scroll-mt-24" data-testid="property-price-sync">
      <div className="list">
        {data.issues.map((issue) => (
          <div className="row" key={issue.code}>
            <span className="t">
              <b>{PART_LABEL[issue.part]}</b>
              <span className="msg">{issue.text}</span>
            </span>
            {issue.action === "REMAKE" && data.canRemake && (
              <button type="button" className="pill" disabled={remake.isPending || remake.isSuccess} onClick={() => remake.mutate()}>
                {remake.isSuccess ? "Отправлено монтажёру" : "Отправить на перемонтаж"}
              </button>
            )}
            {issue.action === "REDRAW_COVER" && data.canRedrawCover && (
              <button type="button" className="pill" disabled={redraw.isPending} onClick={() => redraw.mutate()}>
                {redraw.isPending ? "Рисуем…" : "Перерисовать обложку"}
              </button>
            )}
            {issue.action === "OPEN_VOICE" && (
              <a className="pill" href={`#${NARRATION_ANCHOR}`}>Открыть озвучку</a>
            )}
          </div>
        ))}
      </div>
      {failure && <p className="sub" role="alert">{failure instanceof Error ? failure.message : "Не получилось, попробуйте ещё раз"}</p>}
    </Card>
  );
}
