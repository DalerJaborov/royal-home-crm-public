import { useEffect, useState } from "react";
import { ShieldCheck } from "lucide-react";
import { SOCIAL_VIDEO_CHANNEL_LABELS, SOCIAL_VIDEO_DAILY_CAP_MAX, destinationKeyOf } from "@royal-home/shared";
import type { SocialVideoChannelInfo, SocialVideoDestination, SocialVideoDestinationSet } from "@royal-home/shared";
import { SwitchRow } from "../../components/Switch";
import { SettingsSection } from "../../components/settings/SettingsSection";
import { useSaveSocialVideoSafety, useSocialVideoChannels, useSocialVideoSets } from "../../hooks/useSocialVideos";

/**
 * «Свободные ролики: безопасность аккаунтов» (15.12.2026): потолок роликов на аккаунт в сутки (рубильник + число) и
 * наборы адресов для кнопок «Royal Home — все каналы», «Arvan — все каналы» на экране свободных роликов.
 * Сдвиг между аккаунтами одной сети (90–240 минут в окне 9:00–21:00) и автопауза аккаунта после отказа Meta
 * включены всегда и настроек не требуют.
 */

/** Все адреса, которые можно положить в набор: готовые аккаунты каждой подключённой сети. */
function addressOptions(infos: SocialVideoChannelInfo[]): Array<{ dest: SocialVideoDestination; label: string }> {
  const out: Array<{ dest: SocialVideoDestination; label: string }> = [];
  for (const info of infos) {
    for (const a of info.accounts) {
      if (!a.ready && !a.pausedUntil) continue;
      const base = SOCIAL_VIDEO_CHANNEL_LABELS[info.channel];
      const named = info.accounts.length > 1 || (a.label && a.label !== base) ? `${base} · ${a.label}` : base;
      out.push({ dest: { channel: info.channel, accountId: a.id }, label: named });
    }
  }
  return out;
}

export function SocialVideoSafetySection() {
  const channels = useSocialVideoChannels().data ?? [];
  const info = useSocialVideoSets().data;
  const save = useSaveSocialVideoSafety();
  const [draft, setDraft] = useState<SocialVideoDestinationSet[] | null>(null);
  const [error, setError] = useState<string | null>(null);

  // Черновик наборов берём с сервера один раз и после каждого сохранения.
  useEffect(() => {
    if (info && draft === null) setDraft(info.sets.map((s) => ({ id: s.id, name: s.name, destinations: s.destinations })));
  }, [info, draft]);

  const capEnabled = info?.safety.capEnabled ?? false;
  const cap = info?.safety.capPerAccount ?? 3;
  const options = addressOptions(channels);
  const run = (body: Parameters<typeof save.mutate>[0], after?: () => void) => {
    setError(null);
    save.mutate(body, {
      onSuccess: () => after?.(),
      onError: (e) => setError(e instanceof Error ? e.message : "Не удалось сохранить"),
    });
  };

  const toggleAddress = (setId: string, dest: SocialVideoDestination) =>
    setDraft((cur) =>
      (cur ?? []).map((s) => {
        if (s.id !== setId) return s;
        const key = destinationKeyOf(dest);
        const has = s.destinations.some((d) => destinationKeyOf(d) === key);
        return { ...s, destinations: has ? s.destinations.filter((d) => destinationKeyOf(d) !== key) : [...s.destinations, dest] };
      })
    );

  return (
    <SettingsSection icon={ShieldCheck} title="Свободные ролики: безопасность аккаунтов" badge={capEnabled ? `до ${cap} в сутки` : "потолок выключен"}>
      <SwitchRow
        title="Потолок роликов на аккаунт в сутки"
        on={capEnabled}
        onToggle={() => run({ capEnabled: !capEnabled })}
        hint="Не больше N свободных роликов в сутки (по Душанбе) в один аккаунт Instagram, Threads или Страницу Facebook: так Meta не сочтёт публикации спамом. Лишний ролик остановится с понятным текстом."
      />
      <div className="mod">
        <div className="t">
          <b>Сколько роликов в сутки на один аккаунт</b>
          <span style={{ whiteSpace: "normal" }}>
            Если Meta всё же ограничит аккаунт (код 368 или 190), он сам встанет на паузу на сутки, а остальные аккаунты продолжат работать. Паузу можно снять на экране
            свободных роликов.
          </span>
        </div>
        <div className="acts">
          <span className="nf">
            <input
              type="number"
              min={1}
              max={SOCIAL_VIDEO_DAILY_CAP_MAX}
              inputMode="numeric"
              aria-label="Роликов в сутки на аккаунт"
              defaultValue={cap}
              key={cap}
              disabled={save.isPending}
              onBlur={(e) => {
                const n = Number(e.target.value);
                if (Number.isInteger(n) && n >= 1 && n <= SOCIAL_VIDEO_DAILY_CAP_MAX && n !== cap) run({ capPerAccount: n });
              }}
            />
            <span className="u">в сутки</span>
          </span>
        </div>
      </div>

      <div className="mod" style={{ display: "block" }}>
        <div className="t">
          <b>Наборы адресов</b>
          <span style={{ whiteSpace: "normal" }}>
            Кнопки на экране свободных роликов: одно нажатие отмечает сразу все адреса набора. По умолчанию «Royal Home» — основные аккаунты всех подключённых сетей, «Arvan» —
            аккаунты, в названии которых есть Arvan. Выберите адреса сами, если нужно иначе.
          </span>
        </div>
        {(draft ?? []).map((set) => (
          <fieldset key={set.id} style={{ border: 0, padding: 0, margin: "var(--s2) 0 0" }}>
            <input
              className="inp"
              aria-label="Название набора"
              value={set.name}
              maxLength={60}
              onChange={(e) => setDraft((cur) => (cur ?? []).map((s) => (s.id === set.id ? { ...s, name: e.target.value } : s)))}
              style={{ maxWidth: 360 }}
            />
            <div style={{ display: "flex", flexWrap: "wrap", gap: 8, marginTop: 8 }}>
              {options.map(({ dest, label }) => {
                const on = set.destinations.some((d) => destinationKeyOf(d) === destinationKeyOf(dest));
                return (
                  <label key={destinationKeyOf(dest)} className="chip" style={{ cursor: "pointer", gap: 6, display: "inline-flex", alignItems: "center" }}>
                    <input type="checkbox" checked={on} onChange={() => toggleAddress(set.id, dest)} />
                    {label}
                  </label>
                );
              })}
              {options.length === 0 && <span className="msg">Подключённых аккаунтов пока нет.</span>}
            </div>
          </fieldset>
        ))}
        <div className="acts" style={{ marginTop: "var(--s3)", display: "flex", flexWrap: "wrap", gap: 8 }}>
          <button
            type="button"
            className="pill"
            disabled={save.isPending || !draft || draft.some((s) => !s.name.trim())}
            onClick={() => run({ sets: (draft ?? []).map((s) => ({ ...s, name: s.name.trim() })) })}
          >
            Сохранить наборы
          </button>
          <button
            type="button"
            className="pill ghost"
            disabled={save.isPending || (draft?.length ?? 0) >= 8}
            onClick={() => setDraft((cur) => [...(cur ?? []), { id: `set-${Date.now().toString(36)}`, name: "Новый набор", destinations: [] }])}
          >
            Добавить набор
          </button>
          {info?.safety.setsAreCustom && (
            <button type="button" className="pill ghost" disabled={save.isPending} onClick={() => run({ sets: null }, () => setDraft(null))}>
              Вернуть наборы по умолчанию
            </button>
          )}
        </div>
        {error && (
          <p className="msg" role="alert" style={{ color: "var(--crit)" }}>
            {error}
          </p>
        )}
      </div>
    </SettingsSection>
  );
}
