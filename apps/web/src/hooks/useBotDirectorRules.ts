import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import type { BotDirectorRulesResponse } from "@royal-home/shared";
import { api } from "../lib/api";

export type { BotDirectorRuleView, BotDirectorStep } from "@royal-home/shared";

/**
 * Поправки директора к словам бота (28.11.2026, docs/bot-director-control.md). Сервер — /settings/bot-rules
 * (apps/api/src/routes/settingsBotRules.ts), только директор и администратор; запись — за подтверждением личности.
 */
export interface BotDirectorRuleDraft {
  stepKey: string;
  mode: "replace" | "silence";
  textRu: string;
  textTg: string;
}

const KEY = ["settings", "bot-rules"] as const;

export function useBotDirectorRules(enabled: boolean) {
  return useQuery({
    queryKey: KEY,
    queryFn: () => api<BotDirectorRulesResponse>("/settings/bot-rules"),
    enabled,
    staleTime: 30_000,
  });
}

export function usePreviewBotDirectorRule() {
  return useMutation({
    mutationFn: (draft: BotDirectorRuleDraft) =>
      api<{ ok: boolean; problems?: string[]; examples?: Array<{ language: "ru" | "tg"; was: string; becomes: string }> }>(
        "/settings/bot-rules/preview", { method: "POST", body: draft }),
  });
}

export function useCreateBotDirectorRule() {
  const client = useQueryClient();
  return useMutation({
    mutationFn: (draft: BotDirectorRuleDraft & { reason: string }) => api("/settings/bot-rules", { method: "POST", body: draft }),
    onSettled: () => client.invalidateQueries({ queryKey: KEY }),
  });
}

export function useSwitchBotDirectorRule() {
  const client = useQueryClient();
  return useMutation({
    mutationFn: ({ id, action }: { id: string; action: "off" | "on" | "rollback" }) =>
      api(`/settings/bot-rules/${id}/state`, { method: "POST", body: { action } }),
    onSettled: () => client.invalidateQueries({ queryKey: KEY }),
  });
}
