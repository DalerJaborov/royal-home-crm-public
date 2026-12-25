import { useState } from "react";
import { DEAL_RATE_MAX, DEAL_RATE_MIN, dealPayoutText, toCents, type Currency, type DealPayoutState } from "@royal-home/shared";
import { formatMoney } from "../lib/format";
import { useChangeDealCurrency, useDealPayout, useDealPayoutStatus, useSettleDealPayout, useUndoDealPayout, type DealPayoutStatus } from "../hooks/useDealDocuments";
import { RoyalPicker } from "./look/shell/RoyalPicker";

/**
 * Деньги закрытой сделки в окне «Документы»: выплата агенту и валюта с курсом (25.12.2026). Одно на ПК и телефон,
 * потому что окно `Rh2Sheet` само складывается в шторку. Права проверяет сервер (lib/dealMoneyWrites.ts).
 */
const MIN_REASON = 3;
const day = (iso: string) => new Date(iso).toLocaleDateString("ru-RU", { timeZone: "Asia/Dushanbe" });

/** Ответ сервера → то же состояние, что считает общий пакет: подпись одна на все экраны. */
function stateOf(d: DealPayoutStatus): DealPayoutState | null {
  if (!d.status || !d.currency) return null;
  const cents = (v: number | null | undefined) => (v === null || v === undefined ? null : toCents(v));
  return { status: d.status, currency: d.currency, shareCents: toCents(d.share), paidCents: cents(d.paid), diffCents: cents(d.difference) };
}

function Failure({ error }: { error: unknown }) {
  if (!error) return null;
  return (
    <div className="quiet crit" role="alert">
      <span className="dot crit" />
      <span className="txt">{error instanceof Error ? error.message : "Не удалось сохранить"}</span>
    </div>
  );
}

export function DealMoneyPanel({ dealId, canManage }: { dealId: string; canManage: boolean }) {
  const { data, isLoading, isError } = useDealPayoutStatus(dealId);
  if (isLoading) return <p className="state">Загрузка…</p>;
  if (isError || !data) return <p className="state">Не удалось загрузить выплату.</p>;
  const closed = data.stage === "COMPLETED";
  // Отменённая без выплаты: ни выплачивать, ни возвращать нечего.
  if (!closed && !data.realtorPayoutAt) return null;
  return (
    <>
      <PayoutBlock dealId={dealId} data={data} canManage={canManage} />
      {closed && canManage && data.currency && <CurrencyBlock dealId={dealId} data={data} />}
    </>
  );
}

function PayoutBlock({ dealId, data, canManage }: { dealId: string; data: DealPayoutStatus; canManage: boolean }) {
  const pay = useDealPayout(dealId);
  const settle = useSettleDealPayout(dealId);
  const undo = useUndoDealPayout(dealId);
  const [note, setNote] = useState("");
  const [undoing, setUndoing] = useState(false);
  const [reason, setReason] = useState("");
  const state = stateOf(data);
  const text = state ? dealPayoutText(state, formatMoney) : data.realtorPayoutAt ? "выплачено" : "ждёт выплаты";
  const settleLabel = !state ? null
    : state.status === "DUE_MORE" ? "Доплатили агенту"
    : state.status === "OVERPAID" ? "Агент вернул лишнее"
    : state.status === "MUST_RETURN" ? "Агент вернул выплату" : null;
  const busy = pay.isPending || settle.isPending || undo.isPending;

  return (
    <>
      <div className="sec-t">Комиссия риелтору</div>
      <p className="state" data-testid="deal-payout-state">
        {text.charAt(0).toUpperCase() + text.slice(1)}
        {data.realtorPayoutAt ? `, отмечено ${day(data.realtorPayoutAt)}` : ""}
        {data.realtorPayoutNote ? `, ${data.realtorPayoutNote}` : ""}
      </p>
      {canManage && !data.realtorPayoutAt && state?.status === "UNPAID" && (
        <>
          <label className="fld">
            <span className="lab">Комментарий (необязательно)</span>
            <input type="text" value={note} onChange={(e) => setNote(e.target.value)} placeholder="Например, номер перевода" />
          </label>
          <button className="pill" type="button" disabled={busy} onClick={() => pay.mutate({ note: note.trim() || undefined, version: data.version })}>
            {pay.isPending ? "Отмечаем…" : "Отметить выплаченной"}
          </button>
        </>
      )}
      {canManage && settleLabel && (
        <button className="pill" type="button" disabled={busy} onClick={() => settle.mutate({ version: data.version })}>
          {settle.isPending ? "Сохраняем…" : settleLabel}
        </button>
      )}
      {canManage && data.realtorPayoutAt && data.stage === "COMPLETED" && !undoing && (
        <button className="pill ghost" type="button" disabled={busy} onClick={() => setUndoing(true)}>
          Снять отметку
        </button>
      )}
      {undoing && data.realtorPayoutAt && (
        <>
          <label className="fld">
            <span className="lab">Почему снимаете отметку</span>
            <input type="text" autoFocus maxLength={500} value={reason} onChange={(e) => setReason(e.target.value)} placeholder="Например: отметили не ту сделку" />
          </label>
          <div className="wrap">
            <button
              className="pill"
              type="button"
              disabled={busy || reason.trim().length < MIN_REASON}
              onClick={() => undo.mutate({ reason: reason.trim(), version: data.version }, { onSuccess: () => { setUndoing(false); setReason(""); } })}
            >
              {undo.isPending ? "Снимаем…" : "Снять отметку"}
            </button>
            <button className="pill ghost" type="button" disabled={busy} onClick={() => setUndoing(false)}>
              Отмена
            </button>
          </div>
        </>
      )}
      <Failure error={pay.error ?? settle.error ?? undo.error} />
    </>
  );
}

const CURRENCY_OPTIONS = [{ value: "TJS", label: "Сомони" }, { value: "USD", label: "Доллары" }];

function CurrencyBlock({ dealId, data }: { dealId: string; data: DealPayoutStatus }) {
  const change = useChangeDealCurrency(dealId);
  const [open, setOpen] = useState(false);
  const [currency, setCurrency] = useState<Currency>(data.currency!);
  const [rate, setRate] = useState(data.exchangeRate ? String(data.exchangeRate) : "");
  const [reason, setReason] = useState("");
  const rateMissing = data.currency === "USD" && !data.exchangeRate;
  const rateNumber = Number(rate.replace(",", "."));
  const rateOk = currency !== "USD" || (rateNumber >= DEAL_RATE_MIN && rateNumber <= DEAL_RATE_MAX);
  const changed = currency !== data.currency || (currency === "USD" && rateNumber !== data.exchangeRate);

  return (
    <>
      <div className="sec-t">Валюта сделки</div>
      <p className="state">
        {data.currency === "USD" ? "Доллары" : "Сомони"}
        {data.currency === "USD" && data.exchangeRate ? `, курс при закрытии ${formatMoney(data.exchangeRate, "TJS")} за доллар` : ""}
      </p>
      {rateMissing && (
        <div className="quiet warn">
          <span className="dot warn" />
          <span className="txt">Курс доллара при закрытии не записан, поэтому сделка не вошла в суммы отчётов.</span>
        </div>
      )}
      {!open ? (
        <button className="pill ghost" type="button" onClick={() => setOpen(true)}>
          {rateMissing ? "Записать курс" : "Исправить валюту"}
        </button>
      ) : (
        <>
          <label className="fld">
            <span className="lab">Валюта</span>
            <RoyalPicker label="Валюта" value={currency} onChange={(v) => setCurrency(v as Currency)} options={CURRENCY_OPTIONS} />
          </label>
          {currency === "USD" && (
            <label className="fld">
              <span className="lab">Сколько сомони стоил доллар в день закрытия</span>
              <input type="text" inputMode="decimal" value={rate} onChange={(e) => setRate(e.target.value)} placeholder="Например, 10,9" />
            </label>
          )}
          <label className="fld">
            <span className="lab">Почему меняете</span>
            <input type="text" maxLength={500} value={reason} onChange={(e) => setReason(e.target.value)} placeholder="Например: записали не в той валюте" />
          </label>
          <p className="state">Цифры в сделке останутся прежними, поменяется только валюта. Отчёт за месяц закрытия пересчитается.</p>
          <div className="wrap">
            <button
              className="pill"
              type="button"
              disabled={change.isPending || !rateOk || !changed || reason.trim().length < MIN_REASON}
              onClick={() =>
                change.mutate(
                  { currency, reason: reason.trim(), version: data.version, ...(currency === "USD" ? { exchangeRate: rateNumber } : {}) },
                  { onSuccess: () => { setOpen(false); setReason(""); } },
                )
              }
            >
              {change.isPending ? "Сохраняем…" : "Сохранить"}
            </button>
            <button className="pill ghost" type="button" disabled={change.isPending} onClick={() => setOpen(false)}>
              Отмена
            </button>
          </div>
          <Failure error={change.error} />
        </>
      )}
    </>
  );
}
