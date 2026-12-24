import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import type { MustReachCardView } from "@royal-home/shared";
import { api } from "../lib/api";

/**
 * Задача «Дозвониться» карточки (24.12.2026, сервер — apps/api/src/lib/mustReach.ts). null — задачи нет.
 * Закрывает её разговор, переписка, показ, отказ или Корзина — сервер сам; здесь только отметка агента.
 */
export function useMustReach(clientId: string | undefined) {
  return useQuery({
    queryKey: ["must-reach", clientId],
    enabled: !!clientId,
    queryFn: () => api<{ duty: MustReachCardView | null }>(`/must-reach/clients/${encodeURIComponent(clientId!)}`),
    refetchInterval: 120_000,
    staleTime: 60_000,
  });
}

export function useMustReachPersonalPhone(clientId: string) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: () =>
      api<{ closed: boolean; duty: MustReachCardView | null }>(`/must-reach/clients/${encodeURIComponent(clientId)}/personal-phone`, { method: "POST" }),
    onSettled: () => {
      void qc.invalidateQueries({ queryKey: ["must-reach", clientId] });
      void qc.invalidateQueries({ queryKey: ["dashboard-summary"] });
      void qc.invalidateQueries({ queryKey: ["calendar-tasks"] });
      void qc.invalidateQueries({ queryKey: ["client"] });
    },
  });
}
