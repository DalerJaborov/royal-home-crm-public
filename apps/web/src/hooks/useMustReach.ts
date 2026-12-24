import { useQuery } from "@tanstack/react-query";
import type { MustReachCardView } from "@royal-home/shared";
import { api } from "../lib/api";

/**
 * Задача «Дозвониться» карточки (24.12.2026, сервер — apps/api/src/lib/mustReach.ts). null — задачи нет.
 * Закрывает её разговор, переписка, показ, отказ или Корзина — сервер сам.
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
