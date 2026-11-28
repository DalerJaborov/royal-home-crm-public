/**
 * Поправки директора к словам бота (28.11.2026, docs/bot-director-control.md) — форма ответа REST
 * `/settings/bot-rules`. Сервер (apps/api/src/lib/botDirectorRuleStore.ts) собирает, экран
 * (apps/web/src/pages/settings/BotDirectorRulesSection.tsx) читает — тип один на обе стороны.
 */
export interface BotDirectorRuleView {
  id: string;
  number: number;
  stepKey: string;
  stepLabel: string;
  /** "replace" — свой текст; "silence" — промолчать. */
  mode: string;
  textRu: string | null;
  textTg: string | null;
  /** "ACTIVE" | "OFF" | "REPLACED". */
  status: string;
  statusWords: string;
  reason: string;
  sourceConversationId: string | null;
  replacesNumber: number | null;
  createdBy: string;
  createdAt: string;
  disabledBy: string | null;
  disabledAt: string | null;
  /** Контрольные примеры, пересобранные текущим кодом. */
  controls: { total: number; ok: number; diverged: string[] };
}

export interface BotDirectorStep {
  key: string;
  label: string;
  silenceAllowed: boolean;
  textRu: string;
  textTg: string;
}

export interface BotDirectorRulesResponse {
  rules: BotDirectorRuleView[];
  steps: BotDirectorStep[];
}
