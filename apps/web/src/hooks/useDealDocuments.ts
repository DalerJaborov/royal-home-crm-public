import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import type { Currency, DealDocumentKind, DealPayoutStatus as PayoutStatusCode } from "@royal-home/shared";
import { api } from "../lib/api";
import { invalidateAfterDealChange } from "./useDeals";

/**
 * Документы сделки (Пачка 14, 11.09.2026) — чек-лист перед закрытием (свидетельство
 * собственности, договор, паспорт, квитанция). Роуты — apps/api/src/routes/dealDocuments.ts.
 */
export interface DealDocument {
  id: string;
  kind: DealDocumentKind;
  originalName: string;
  mimeType: string;
  uploadedAt: string;
  uploadedByName: string;
}

export function useDealDocuments(dealId: string | null) {
  return useQuery({
    queryKey: ["deal-documents", dealId],
    queryFn: () => api<DealDocument[]>(`/deals/${dealId}/documents`),
    enabled: !!dealId,
  });
}

export function useUploadDealDocument(dealId: string) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: ({ file, kind }: { file: File; kind: DealDocumentKind }) => {
      const form = new FormData();
      form.append("file", file);
      form.append("kind", kind);
      return api<DealDocument>(`/deals/${dealId}/documents`, { method: "POST", body: form });
    },
    onSuccess: () => qc.invalidateQueries({ queryKey: ["deal-documents", dealId] }),
  });
}

export function useDeleteDealDocument(dealId: string) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (documentId: string) => api<void>(`/deals/${dealId}/documents/${documentId}`, { method: "DELETE" }),
    onSuccess: () => qc.invalidateQueries({ queryKey: ["deal-documents", dealId] }),
  });
}

export interface DealPayoutStatus {
  stage: string;
  version: number;
  /** Суммы приходят только тому, кто видит деньги сделки. */
  status?: PayoutStatusCode;
  currency?: Currency;
  /** Курс доллара при закрытии; null: не записан. */
  exchangeRate?: number | null;
  share?: number;
  paid?: number | null;
  difference?: number | null;
  realtorPayoutAt: string | null;
  realtorPayoutById: string | null;
  realtorPayoutNote: string | null;
}

/** Статус выплаты — GET /deals/:id/payout (основной список сделок этих полей не
 *  отдаёт, см. докстринг apps/api/src/routes/dealPayout.ts). */
export function useDealPayoutStatus(dealId: string | null) {
  return useQuery({
    queryKey: ["deal-payout", dealId],
    queryFn: () => api<DealPayoutStatus>(`/deals/${dealId}/payout`),
    enabled: !!dealId,
  });
}

/** Действия с деньгами закрытой сделки: `version` защищает от второго нажатия и чужой правки (сервер ответит 409). */
function useDealMoneyAction<T extends object>(dealId: string, path: string) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (body: T) => api(`/deals/${dealId}/${path}`, { method: "POST", body }),
    // Отказ печатает само окно, рядом с кнопкой.
    meta: { silent: true },
    // И после отказа: там обычно «сделку только что изменили», окну нужны свежие суммы.
    onSettled: () => qc.invalidateQueries({ queryKey: ["deal-payout", dealId] }),
    onSuccess: () => {
      invalidateAfterDealChange(qc);
      void qc.invalidateQueries({ queryKey: ["finance-summary"] });
      void qc.invalidateQueries({ queryKey: ["monthly-reports"] });
    },
  });
}

export const useDealPayout = (dealId: string) => useDealMoneyAction<{ note?: string; version: number }>(dealId, "payout");
export const useSettleDealPayout = (dealId: string) => useDealMoneyAction<{ version: number }>(dealId, "payout/settle");
export const useUndoDealPayout = (dealId: string) => useDealMoneyAction<{ reason: string; version: number }>(dealId, "payout/undo");
export const useChangeDealCurrency = (dealId: string) =>
  useDealMoneyAction<{ currency: Currency; reason: string; version: number; exchangeRate?: number }>(dealId, "currency");
