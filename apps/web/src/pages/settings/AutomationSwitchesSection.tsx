import { AUTOMATION_SWITCH_GROUPS, automationSwitchLabel, isAutomationSwitchOn, type AutomationSwitchKey } from "@royal-home/shared";
import { useSettings, useUpdateSettings } from "../../hooks/useSettings";
import { useState } from "react";
import { useMyProfile } from "../../hooks/useMe";
import { SwitchRow } from "../../components/Switch";
import { useAuthStore } from "../../store/auth";
import { api } from "../../lib/api";

/**
 * «АВТОМАТИКА ИИ И НАПОМИНАНИЯ» (владелец 19.11.2026: «оставить все эти функции,
 * просто сделать переключатели… а потом решим что выключить»).
 *
 * Три группы по смыслу: что ИИ решает за агента, задачи, уведомления. Список, группы и
 * подписи — packages/shared/src/automationSwitches.ts, здесь только разметка. Строка
 * «Застой: продавец без объекта» — давнее поле `dealStaleSellersEnabled` (оно же в
 * блоке «Работа с продавцами»), своей копии нет. Тумблер переключается сразу
 * (optimistic в useUpdateSettings) и сохраняется сам. Экран один на ПК и телефон:
 * карточка `.card` и строки SwitchRow сами складываются в колонку.
 */
export function AutomationSwitchesSection() {
  const { data: settings } = useSettings();
  const updateSettings = useUpdateSettings();
  // Общий рубильник управления через Шабнам — только администратору (сервер держит то же: директору 403).
  const isAdminRole = useAuthStore((s) => s.agent?.role === "ADMIN");
  // Владелец — по признаку из GET /me (один источник, Agent.isOwner), а не по роли.
  const isOwner = useMyProfile().data?.isOwner === true;
  const isAdmin = isAdminRole || isOwner;
  // «Прислать мне образцы» голоса: директор и администратор (сервер проверяет то же, routes/settingsShabnamVoiceSamples.ts).
  const canHearSamples = useAuthStore((s) => s.agent?.role === "ADMIN" || s.agent?.role === "DIRECTOR");
  // Ключ GIPHY и наборы стикеров Шабнам — тот же круг: администратор или владелец (сервер проверяет то же).
  const canEditLife = isAdmin;
  if (!settings) return null;
  const adminOn = settings.directorShabnamAdminEnabled !== false;

  return (
    <section className="card">
      <div className="sec-h stack">
        <h2>Автоматика ИИ и напоминания</h2>
        <span className="note">Выключенное просто молчит, ничего не удаляется, остальная работа идёт как обычно</span>
      </div>
      {isAdmin && (
        <div>
          <div className="sec-t">Управление через Шабнам</div>
          <SwitchRow
            title="Шабнам управляет сотрудниками и настройками"
            on={adminOn}
            onToggle={() => updateSettings.mutate({ directorShabnamAdminEnabled: !adminOn })}
            hint={adminOn
              ? "Директор и администратор могут через Шабнам заводить и увольнять сотрудников, менять права, переключать рубильники, управлять группами Telegram. Опасных действий не больше 10 в час, необратимое со второго нажатия."
              : "Шабнам ничего не меняет в команде и Настройках, только подсказывает. Всё это делается на экранах CRM."}
          />
        </div>
      )}
      {AUTOMATION_SWITCH_GROUPS.map((group) => (
        <div key={group.id}>
          <div className="sec-t">{group.title}</div>
          {group.keys.map((key) => {
            // Умолчание — из общего правила (там же список «по умолчанию ВЫКЛ»), а не `?? true` здесь.
            const on = key === "dealStaleSellersEnabled"
              ? (settings.dealStaleSellersEnabled ?? true)
              : isAutomationSwitchOn(settings as Partial<Record<AutomationSwitchKey, boolean>>, key);
            const label = automationSwitchLabel(key);
            if (key === "shabnamCallCoachEnabled") {
              return (
                <CallCoachField
                  key={key}
                  title={label.title}
                  hint={on ? label.on : label.off}
                  value={!on ? "off" : settings.shabnamCallCoachMode ?? "daily"}
                  onPick={(v) => updateSettings.mutate(v === "off" ? { shabnamCallCoachEnabled: false } : { shabnamCallCoachEnabled: true, shabnamCallCoachMode: v })}
                />
              );
            }
            const row = (
              <SwitchRow
                key={key}
                title={label.title}
                on={on}
                onToggle={() => updateSettings.mutate({ [key]: !on })}
                hint={on ? label.on : label.off}
              />
            );
            // Образцы голоса — сразу под переключателями фона и приветствий: сначала послушать, потом включать.
            if (key === "shabnamAmbientVoiceRuEnabled" && canHearSamples) return <div key={key}>{row}<VoiceSamplesRow /></div>;
            return row;
          })}
          {group.id === "shabnam" && <TeamGroupField value={settings.shabnamTeamGroupChatId ?? null} onSave={(v) => updateSettings.mutate({ shabnamTeamGroupChatId: v })} />}
          {group.id === "shabnam" && canEditLife && (
            <ShabnamLifeFields
              giphyMasked={settings.giphyApiKeyConfigured ? settings.giphyApiKeyMasked ?? "задан" : null}
              stickerSets={settings.shabnamStickerSets ?? []}
              onSave={(patch) => updateSettings.mutate(patch)}
            />
          )}
        </div>
      ))}
    </section>
  );
}

const CALL_COACH_MODES = [
  { value: "instant", label: "Сразу" },
  { value: "daily", label: "Раз в день" },
  { value: "off", label: "Выкл" },
] as const;

/** Разбор слабых звонков — три положения вместо тумблера: когда присылать и присылать ли вообще. */
function CallCoachField({ title, hint, value, onPick }: {
  title: string;
  hint: string;
  value: (typeof CALL_COACH_MODES)[number]["value"];
  onPick: (v: (typeof CALL_COACH_MODES)[number]["value"]) => void;
}) {
  return (
    <div className="row" style={{ flexWrap: "wrap", gap: 8 }}>
      <span className="stack" style={{ flex: "1 1 240px" }}>
        <span>{title}</span>
        <span className="note">{hint}</span>
      </span>
      <div className="seg" role="group" aria-label={title}>
        {CALL_COACH_MODES.map((mode) => (
          <button key={mode.value} type="button" aria-pressed={value === mode.value} onClick={() => value !== mode.value && onPick(mode.value)}>
            {mode.label}
          </button>
        ))}
      </div>
    </div>
  );
}

/**
 * Группа команды для поздравлений (ревью 28.11.2026). Обычно задаётся словами в самой группе: «Шабнам, это группа
 * команды». Здесь — то же поле вручную (номер чата Telegram) и сброс. Пусто — в группу Шабнам ничего не шлёт.
 */
/**
 * Ключ GIPHY и наборы стикеров Шабнам (29.11.2026): видят и меняют только администратор и владелец продукта
 * (сервер проверяет то же, routes/settings.ts). Ключ наружу не возвращается — только «задан» и маска.
 */
function ShabnamLifeFields({ giphyMasked, stickerSets, onSave }: {
  giphyMasked: string | null;
  stickerSets: string[];
  onSave: (patch: { giphyApiKey?: string; shabnamStickerSets?: string[] }) => void;
}) {
  const [key, setKey] = useState("");
  const [sets, setSets] = useState(stickerSets.join("\n"));
  const parsed = sets.split(/[\s,]+/u).map((s) => s.trim().replace(/^https?:\/\/t\.me\/addstickers\//u, "")).filter(Boolean);
  const setsValid = parsed.every((s) => /^[A-Za-z0-9_]{1,64}$/.test(s)) && parsed.length <= 20;
  return (
    <div className="row" style={{ flexWrap: "wrap", gap: 8 }}>
      <label className="stack" style={{ flex: "1 1 240px" }}>
        <span>Ключ GIPHY для гифок Шабнам</span>
        <input className="input" type="password" autoComplete="off" value={key} placeholder={giphyMasked ?? "не задан"} onChange={(e) => setKey(e.target.value)}
          onBlur={() => key.trim() && (onSave({ giphyApiKey: key.trim() }), setKey(""))} />
        <span className="note">Без ключа Шабнам гифки не присылает.</span>
      </label>
      <label className="stack" style={{ flex: "1 1 240px" }}>
        <span>Наборы стикеров Шабнам</span>
        <textarea className="input" rows={3} value={sets} aria-invalid={!setsValid} placeholder="ссылка t.me/addstickers/… или имя, по одному в строке"
          onChange={(e) => setSets(e.target.value)}
          onBlur={() => setsValid && parsed.join(",") !== stickerSets.join(",") && onSave({ shabnamStickerSets: parsed })} />
        <span className="note">Стикеры из этих наборов Шабнам подбирает по настроению. Обновляются раз в сутки.</span>
      </label>
    </div>
  );
}

function TeamGroupField({ value, onSave }: { value: string | null; onSave: (v: string | null) => void }) {
  const [draft, setDraft] = useState(value ?? "");
  const valid = draft.trim() === "" || /^-?\d{5,20}$/.test(draft.trim());
  return (
    <div className="row" style={{ flexWrap: "wrap", gap: 8 }}>
      <label className="stack" style={{ flex: "1 1 240px" }}>
        <span>Группа команды для поздравлений</span>
        <input
          className="input"
          inputMode="numeric"
          value={draft}
          placeholder="не задана"
          aria-invalid={!valid}
          onChange={(e) => setDraft(e.target.value)}
          onBlur={() => valid && draft.trim() !== (value ?? "") && onSave(draft.trim() || null)}
        />
        <span className="note">Проще задать словами: в нужной группе напишите «Шабнам, это группа команды». Пока группа не задана, Шабнам туда ничего не пишет.</span>
      </label>
    </div>
  );
}

/**
 * «Прислать мне образцы» (06.12.2026): три коротких голосовых Шабнам (русский и два таджикских) с фоном и приветствием
 * приходят в ЛИЧНЫЙ Telegram того, кто нажал, независимо от переключателей выше. Адреса в запросе нет: сервер берёт
 * только привязанный чат самого сотрудника. Один компонент на ПК и телефон.
 */
function VoiceSamplesRow() {
  const [busy, setBusy] = useState(false);
  const [status, setStatus] = useState<{ ok: boolean; text: string } | null>(null);
  async function send() {
    if (busy) return;
    setBusy(true);
    setStatus(null);
    try {
      // Три озвучки подряд: ждём дольше обычного запроса, иначе человек жмёт снова и получает дубль.
      const res = await api<{ sent: Array<{ delivered: boolean }> }>("/settings/shabnam-voice-samples", { method: "POST", body: {}, timeoutMs: 120_000 });
      const ok = res.sent.filter((x) => x.delivered).length;
      setStatus({ ok: true, text: ok === res.sent.length ? "Три образца отправлены вам в Telegram" : `Отправлено образцов: ${ok} из ${res.sent.length}. Остальные не вышли, попробуйте позже` });
    } catch (err) {
      setStatus({ ok: false, text: err instanceof Error ? err.message : "Не удалось отправить образцы" });
    } finally {
      setBusy(false);
    }
  }
  return (
    <div className="row" style={{ flexWrap: "wrap", gap: 8 }}>
      <span className="stack" style={{ flex: "1 1 240px" }}>
        <span>Послушать, как это звучит</span>
        <span className="note">Три коротких голосовых с фоном и приветствием придут вам в личный чат с Шабнам. Переключатели выше при этом не меняются.</span>
      </span>
      <button type="button" className="pill ghost" onClick={send} disabled={busy} aria-busy={busy}>
        {busy ? "Отправляем…" : "Прислать мне образцы"}
      </button>
      {status && (
        <p role={status.ok ? "status" : "alert"} className={status.ok ? "note" : "note text-red-600"} style={{ flexBasis: "100%", margin: 0 }}>{status.text}</p>
      )}
    </div>
  );
}
