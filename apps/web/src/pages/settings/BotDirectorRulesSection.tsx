import { useMemo, useState } from "react";
import { MessageSquareText } from "lucide-react";
import { SettingsSection } from "../../components/settings/SettingsSection";
import { useAuthStore } from "../../store/auth";
import { ApiError } from "../../lib/apiError";
import { exactDateTime } from "../../lib/format";
import {
  useBotDirectorRules,
  useCreateBotDirectorRule,
  usePreviewBotDirectorRule,
  useSwitchBotDirectorRule,
  type BotDirectorRuleDraft,
  type BotDirectorRuleView,
  type BotDirectorStep,
} from "../../hooks/useBotDirectorRules";

/**
 * «ПОПРАВКИ ДИРЕКТОРА К СЛОВАМ БОТА» (28.11.2026, docs/bot-director-control.md).
 *
 * Главный путь — Шабнам (скриншот «здесь ответили неправильно»), этот раздел — второй путь в вебе: список поправок,
 * выключить / включить / откатить и новая поправка с проверкой. Только директор и администратор. Запись за подтверждением
 * личности: сервер отвечает 428, и общий замок Настроек поднимается сам (lib/api.ts, событие step-up-required).
 * Один адаптивный экран: строки `.row` складываются в колонку на телефоне.
 */
export function BotDirectorRulesSection() {
  const role = useAuthStore((s) => s.agent?.role);
  if (role !== "DIRECTOR" && role !== "ADMIN") return null;
  return <BotDirectorRulesSectionInner />;
}

function BotDirectorRulesSectionInner() {
  const query = useBotDirectorRules(true);
  const active = query.data?.rules.filter((r) => r.status === "ACTIVE").length ?? 0;
  return (
    <SettingsSection icon={MessageSquareText} title="Поправки директора к словам бота" badge={active ? `${active} действует` : undefined}>
      <p className="msg" style={{ color: "var(--muted)" }}>
        Поправка меняет слова одного шага бота на русском и таджикском. Какой шаг сказать, решает бот сам. Проще всего —
        прислать Шабнам скриншот: она найдёт причину и предложит поправку.
      </p>
      {query.isLoading && <div className="state"><span className="sk w40" /> Загружаем поправки</div>}
      {query.isError && <div className="quiet crit" role="alert"><span className="dot crit" /><span className="txt">Поправки не загрузились. Обновите страницу.</span></div>}
      {query.data && (
        <>
          {query.data.rules.length === 0
            ? <p className="state">Поправок пока нет, бот говорит своими фразами.</p>
            : <div className="list">{query.data.rules.map((rule) => <RuleRow key={rule.id} rule={rule} />)}</div>}
          <NewRuleForm steps={query.data.steps} />
        </>
      )}
    </SettingsSection>
  );
}

function errorText(error: unknown): string {
  if (error instanceof ApiError) {
    if (error.status === 428) return "Подтвердите вход кодом и нажмите ещё раз.";
    const data = error.data as { problems?: string[] } | undefined;
    return [error.message, ...(data?.problems ?? [])].join(" ");
  }
  return "Не получилось, попробуйте ещё раз.";
}

function RuleRow({ rule }: { rule: BotDirectorRuleView }) {
  const switchRule = useSwitchBotDirectorRule();
  const chip = rule.notActing ? "chip crit" : rule.status === "ACTIVE" ? "chip ok" : "chip mute";
  return (
    <div className="row" style={{ display: "block" }}>
      <div className="wrap">
        <strong>№{rule.number}</strong>
        <span>{rule.stepLabel}</span>
        <span className={chip}>{rule.statusWords}</span>
      </div>
      {rule.mode === "silence"
        ? <p className="msg">Бот здесь молчит.</p>
        : <>
          <p className="msg">{rule.textRu}</p>
          <p className="msg">{rule.textTg}</p>
        </>}
      <p className="msg" style={{ color: "var(--muted)" }}>
        {rule.createdBy}, {exactDateTime(rule.createdAt)}. Зачем: {rule.reason}
        {rule.replacesNumber ? `. Заменила №${rule.replacesNumber}` : ""}
      </p>
      {rule.notActing && (
        <div className="quiet crit" role="status"><span className="dot crit" /><span className="txt">{rule.notActing[0]!.toUpperCase() + rule.notActing.slice(1)}</span></div>
      )}
      {rule.controls.diverged.length > 0 && !rule.notActing && (
        <div className="quiet warn"><span className="dot warn" /><span className="txt">Примеры разошлись: {rule.controls.diverged.join("; ")}</span></div>
      )}
      <div className="wrap" style={{ marginTop: "var(--s2)" }}>
        {rule.status === "ACTIVE" && (
          <button className="pill ghost" type="button" disabled={switchRule.isPending} onClick={() => switchRule.mutate({ id: rule.id, action: "off" })}>
            Выключить
          </button>
        )}
        {rule.status === "ACTIVE" && rule.replacesNumber && (
          <button className="pill ghost" type="button" disabled={switchRule.isPending} onClick={() => switchRule.mutate({ id: rule.id, action: "rollback" })}>
            Вернуть №{rule.replacesNumber}
          </button>
        )}
        {rule.status !== "ACTIVE" && (
          <button className="pill ghost" type="button" disabled={switchRule.isPending} onClick={() => switchRule.mutate({ id: rule.id, action: "on" })}>
            Включить
          </button>
        )}
      </div>
      {switchRule.isError && <div className="quiet crit" role="alert"><span className="dot crit" /><span className="txt">{errorText(switchRule.error)}</span></div>}
    </div>
  );
}

function NewRuleForm({ steps }: { steps: BotDirectorStep[] }) {
  const [draft, setDraft] = useState<BotDirectorRuleDraft>({ stepKey: "", mode: "replace", textRu: "", textTg: "" });
  const [reason, setReason] = useState("");
  const [checked, setChecked] = useState<string | null>(null);
  const preview = usePreviewBotDirectorRule();
  const create = useCreateBotDirectorRule();
  const step = useMemo(() => steps.find((s) => s.key === draft.stepKey), [steps, draft.stepKey]);
  const signature = JSON.stringify(draft);
  const set = (patch: Partial<BotDirectorRuleDraft>) => { setDraft((d) => ({ ...d, ...patch })); setChecked(null); };
  const runPreview = async () => {
    const result = await preview.mutateAsync(draft).catch(() => null);
    setChecked(result?.ok ? signature : null);
  };
  return (
    <details style={{ marginTop: "var(--s3)" }}>
      <summary className="lnk">Новая поправка</summary>
      <div className="fld">
        <label className="lab" htmlFor="bdr-step">Какой шаг бота</label>
        <select id="bdr-step" value={draft.stepKey} onChange={(e) => set({ stepKey: e.target.value, mode: "replace" })}>
          <option value="">Выберите шаг</option>
          {steps.map((s) => <option key={s.key} value={s.key}>{s.label}</option>)}
        </select>
        {step && <span className="msg">Сейчас: «{step.textRu}» / «{step.textTg}»</span>}
      </div>
      {step?.silenceAllowed && (
        <label className="wrap" style={{ marginTop: "var(--s2)" }}>
          <input type="checkbox" checked={draft.mode === "silence"} onChange={(e) => set({ mode: e.target.checked ? "silence" : "replace" })} />
          <span>Промолчать вместо этой фразы</span>
        </label>
      )}
      {draft.mode === "replace" && (
        <>
          <div className="fld">
            <label className="lab" htmlFor="bdr-ru">По-русски (на «вы»)</label>
            <textarea id="bdr-ru" rows={2} value={draft.textRu} onChange={(e) => set({ textRu: e.target.value })} />
          </div>
          <div className="fld">
            <label className="lab" htmlFor="bdr-tg">По-таджикски (на «шумо»)</label>
            <textarea id="bdr-tg" rows={2} value={draft.textTg} onChange={(e) => set({ textTg: e.target.value })} />
            <span className="msg">Цифры из базы не пишите руками: оставьте подстановки из нынешней фразы, например {"{percent}"} или {"{id}"}.</span>
          </div>
        </>
      )}
      <div className="fld">
        <label className="lab" htmlFor="bdr-reason">Зачем</label>
        <input id="bdr-reason" value={reason} onChange={(e) => setReason(e.target.value)} />
      </div>
      <div className="wrap" style={{ marginTop: "var(--s3)" }}>
        <button className="pill ghost" type="button" disabled={!draft.stepKey || preview.isPending} onClick={() => void runPreview()}>Проверить</button>
        <button className="pill" type="button" disabled={checked !== signature || reason.trim().length < 3 || create.isPending}
          onClick={() => create.mutate({ ...draft, reason }, { onSuccess: () => { setDraft({ stepKey: "", mode: "replace", textRu: "", textTg: "" }); setReason(""); setChecked(null); } })}>
          Включить
        </button>
      </div>
      {preview.data?.ok === false && (
        <div className="quiet crit" role="alert"><span className="dot crit" /><span className="txt">{(preview.data.problems ?? []).join(" ")}</span></div>
      )}
      {preview.data?.ok && checked === signature && (
        <div className="quiet"><span className="dot" /><span className="txt" style={{ whiteSpace: "normal" }}>
          {(preview.data.examples ?? []).map((e) => `${e.language === "tg" ? "По-таджикски" : "По-русски"}: было «${e.was}», станет «${e.becomes || "бот промолчит"}»`).join(". ")}
        </span></div>
      )}
      {preview.isError && <div className="quiet crit" role="alert"><span className="dot crit" /><span className="txt">{errorText(preview.error)}</span></div>}
      {create.isError && <div className="quiet crit" role="alert"><span className="dot crit" /><span className="txt">{errorText(create.error)}</span></div>}
    </details>
  );
}
