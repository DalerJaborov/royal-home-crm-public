import { useMutation, useQueryClient } from "@tanstack/react-query";
import { api } from "../lib/api";
import { useAuthStore } from "../store/auth";

/**
 * Режим «Стажёр» (29.11.2026): сделать сотрудника стажёром или выпустить в агенты. Сервер
 * (POST /agents/:id/trainee) пускает только директора и администратора и отказывает, пока у агента
 * есть живые клиенты: их сначала передают.
 */
export function useSetTrainee(agentId: string) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (trainee: boolean) =>
      api<{ ok: boolean; isTrainee: boolean; changed: boolean }>(`/agents/${agentId}/trainee`, {
        method: "POST",
        body: { trainee },
      }),
    onSettled: () => {
      void qc.invalidateQueries({ queryKey: ["team"] });
    },
  });
}

/** Назначать и выпускать стажёров могут директор и администратор (решение владельца). */
export function useCanSetTrainee(): boolean {
  const role = useAuthStore((s) => s.agent?.role);
  return role === "DIRECTOR" || role === "ADMIN";
}

/** Кнопка «Стажёр» карточки сотрудника (29.11.2026): одна на все три вида карточки. */
export interface TraineeControl {
  label: string;
  sub: string;
  pressed: boolean;
  pending: boolean;
  error: string | null;
  toggle: () => void;
}
