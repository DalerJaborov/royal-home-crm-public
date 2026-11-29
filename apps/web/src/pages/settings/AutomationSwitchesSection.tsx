import { AUTOMATION_SWITCH_GROUPS, automationSwitchLabel, isAutomationSwitchOn, type AutomationSwitchKey } from "@royal-home/shared";
import { useSettings, useUpdateSettings } from "../../hooks/useSettings";
import { useState } from "react";
import { SwitchRow } from "../../components/Switch";
import { useAuthStore } from "../../store/auth";
import { useMyProfile } from "../../hooks/useMe";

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
            return (
              <SwitchRow
                key={key}
                title={label.title}
                on={on}
                onToggle={() => updateSettings.mutate({ [key]: !on })}
                hint={on ? label.on : label.off}
              />
            );
          })}
          {group.id === "shabnam" && <TeamGroupField value={settings.shabnamTeamGroupChatId ?? null} onSave={(v) => updateSettings.mutate({ shabnamTeamGroupChatId: v })} />}
        </div>
      ))}
    </section>
  );
}

/**
 * Группа команды для поздравлений (ревью 28.11.2026). Обычно задаётся словами в самой группе: «Шабнам, это группа
 * команды». Здесь — то же поле вручную (номер чата Telegram) и сброс. Пусто — в группу Шабнам ничего не шлёт.
 */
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
