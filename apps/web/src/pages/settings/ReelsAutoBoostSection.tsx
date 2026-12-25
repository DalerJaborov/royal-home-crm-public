import { Megaphone } from "lucide-react";
import { REELS_AUTOBOOST_BUDGET_SAFE_SHARE, REELS_AUTOBOOST_CTA_TYPES, type ReelsAutoBoostCtaType, type ReelsAutoBoostStatus } from "@royal-home/shared";
import { SettingsSection } from "../../components/settings/SettingsSection";
import { SwitchRow } from "../../components/Switch";
import { useCanWriteAds } from "../../hooks/useAds";
import { useReelsAutoBoost, useRunReelsAutoBoost, useUpdateReelsAutoBoost } from "../../hooks/useReelsAutoBoost";
import { dushanbeDate, dushanbeTime } from "../../lib/date";
import { useCan } from "../../lib/permissions";
import { useAuthStore } from "../../store/auth";
import { RoyalSelect } from "../../components/look/shell/RoyalSelect";

/**
 * АВТОПРОДВИЖЕНИЕ РОЛИКОВ (23.10.2026, api: lib/ads/reelsAutoBoost.ts).
 *
 * Каждый новый ролик объекта, вышедший в Instagram, CRM сама превращает в объявление
 * ОДНОЙ постоянной кампании Meta и сама ставит лишнее на паузу. Выключено по
 * умолчанию, пробный режим включён: решения считаются и видны в таблице ниже, а в
 * Meta не уходит ничего, кроме паузы для ещё идущих объявлений. Сверху — почему не
 * работает, что ещё останавливается и сколько потрачено из потолка (25.12.2026). Боевой режим требует оплаченный кабинет, маркер с правом
 * ads_management и номер группы объявлений кампании из Ads Manager.
 */

const CTA_LABELS: Record<ReelsAutoBoostCtaType, string> = {
  WHATSAPP_MESSAGE: "Написать в WhatsApp",
  INSTAGRAM_DIRECT: "Написать в Instagram Direct",
  MESSENGER: "Написать в Messenger",
};

const STATUS_VIEW: Record<ReelsAutoBoostStatus, { label: string; tone: string }> = {
  PLANNED: { label: "Запланировано", tone: "chip" },
  ACTIVE: { label: "Продвигается", tone: "chip ok" },
  PAUSED: { label: "Пауза", tone: "chip mute" },
  FAILED: { label: "Ошибка", tone: "chip crit" },
  SKIPPED: { label: "Пропущен", tone: "chip warn" },
};

/** Число с подписью: сохраняется, когда ушли из поля, и только если оно в границах. */
function LimitInput({
  label,
  unit,
  value,
  min,
  max,
  step = 1,
  disabled,
  onSave,
}: {
  label: string;
  unit: string;
  value: number;
  min: number;
  max: number;
  step?: number;
  disabled: boolean;
  onSave: (value: number) => void;
}) {
  return (
    <span className="nf">
      <input
        type="number"
        min={min}
        max={max}
        step={step}
        inputMode={step === 1 ? "numeric" : "decimal"}
        aria-label={label}
        defaultValue={value}
        key={value}
        disabled={disabled}
        onBlur={(e) => {
          const raw = e.target.value.trim();
          const n = Number(raw);
          const ok = raw !== "" && Number.isFinite(n) && n >= min && n <= max && (step !== 1 || Number.isInteger(n));
          if (ok && n !== value) onSave(n);
        }}
      />
      <span className="u">{unit}</span>
    </span>
  );
}

const money = (value: number | null) => (value === null ? "нет данных" : `${value.toFixed(2)} $`);

export function ReelsAutoBoostSection() {
  const canWrite = useCanWriteAds();
  // Читать могут те же, кто видит остальную рекламу (api: requireAdsRead) — остальным запрос не шлём вовсе.
  const can = useCan();
  const role = useAuthStore((st) => st.agent?.role);
  const canRead = role === "MARKETING" || can("finance.view") || can("marketing.access");
  const { data } = useReelsAutoBoost(canRead);
  const update = useUpdateReelsAutoBoost();
  const run = useRunReelsAutoBoost();
  const s = data?.settings;
  const busy = update.isPending || run.isPending;

  if (!canRead || !data || !s) return null;

  const { health } = data;
  const live = s.enabled && !s.dryRun;
  // Бюджет выше потолка — отдельный запрет, о нём говорит health.problem.
  const budget = health.adSetDailyBudgetUsd;
  const calmBudget = Math.round(s.dailyCapUsd * REELS_AUTOBOOST_BUDGET_SAFE_SHARE * 100) / 100;
  const budgetNearCap = budget !== null && budget <= s.dailyCapUsd && budget > calmBudget;
  const badge =
    health.stopping > 0
      ? `останавливаю ${health.stopping}`
      : !s.enabled
        ? "выключено"
        : s.dryRun
          ? "пробный режим"
          : health.problem && data.counts.ACTIVE === 0
            ? "не работает"
            : `${data.counts.ACTIVE} в рекламе`;
  const error = update.error ?? run.error;

  return (
    <SettingsSection icon={Megaphone} title="Автопродвижение роликов" badge={badge}>
      {health.stopping > 0 && (
        <div className="quiet crit" role="alert">
          <span className="dot crit" />
          <span className="txt">
            Останавливаю {health.stopping}: Meta ещё не подтвердила паузу, эти объявления могут тратить деньги. Повторяю сам,
            а если срочно, поставьте их на паузу в Ads Manager.
          </span>
        </div>
      )}
      {live && health.problem && (
        <div className="quiet crit" role="alert">
          <span className="dot crit" />
          <span className="txt">
            {data.counts.ACTIVE === 0 ? "Не работает" : "Новых не включаю"}: {health.problem}.
            {health.lastRunAt && ` Проверено ${dushanbeDate(health.lastRunAt)} ${dushanbeTime(health.lastRunAt)}.`}
          </span>
        </div>
      )}
      {live && !health.lastRunAt && (
        <div className="quiet" role="status">
          <span className="txt">Проверки ещё не было, она пройдёт в течение получаса.</span>
        </div>
      )}
      {live && health.foreignAds > 0 && (
        <div className="quiet warn" role="status">
          <span className="dot warn" />
          <span className="txt">
            В группе есть объявления, созданные не CRM: {health.foreignAds}. Они тратят из того же потолка, CRM их не
            останавливает.
          </span>
        </div>
      )}
      {live && budgetNearCap && (
        <div className="quiet warn" role="status">
          <span className="dot warn" />
          <span className="txt">
            Бюджет группы близок к потолку. Meta может за день потратить больше дневного бюджета, до 75 % сверху, и тогда
            потолок будет превышен. Спокойный бюджет при таком потолке: до {money(calmBudget)} в день.
          </span>
        </div>
      )}
      {(live || data.counts.ACTIVE > 0) && (
        <div className="quiet">
          <span className="txt">
            Потрачено сегодня {money(health.spentTodayUsd)} из {money(s.dailyCapUsd)}, за месяц {money(health.spentMonthUsd)} из{" "}
            {money(s.monthlyCapUsd)}.
            {health.adSetDailyBudgetUsd !== null && ` Бюджет группы в Meta ${money(health.adSetDailyBudgetUsd)} в день.`}
            {health.spendReadAt && ` Данные Meta на ${dushanbeDate(health.spendReadAt)} ${dushanbeTime(health.spendReadAt)}.`}
          </span>
        </div>
      )}
      <SwitchRow
        title="Автопродвижение роликов"
        on={s.enabled}
        disabled={!canWrite || busy}
        hint={
          s.enabled
            ? `Раз в 30 минут CRM проверяет новые ролики в Instagram${s.dryRun ? " и только записывает, что сделала бы" : " и сама создаёт и останавливает объявления"}.`
            : "Новых объявлений нет, идущие встают на паузу. Сами обратно они не включатся."
        }
        onToggle={() => update.mutate({ enabled: !s.enabled })}
      />
      <SwitchRow
        title="Пробный режим"
        on={s.dryRun}
        disabled={!canWrite || busy}
        hint={
          s.dryRun
            ? "В Meta не уходит ничего: решения только пишутся в таблицу ниже."
            : "Боевой режим: объявления создаются и останавливаются в рекламном кабинете, деньги тратятся."
        }
        warning={
          !s.dryRun ? "Нужны оплаченный кабинет, маркер рекламы с правом ads_management и номер группы объявлений." : null
        }
        onToggle={() => update.mutate({ dryRun: !s.dryRun })}
      />

      <div className="mod">
        <div className="t">
          <b>Группа объявлений постоянной кампании</b>
          <span style={{ whiteSpace: "normal" }}>
            Создаётся один раз в Ads Manager (цель «Сообщения», бессрочно). Номер — только цифры.
          </span>
        </div>
        <div className="acts">
          <span className="nf">
            <input
              type="text"
              inputMode="numeric"
              aria-label="Номер группы объявлений"
              placeholder="120000000000000"
              defaultValue={s.adSetId ?? ""}
              key={s.adSetId ?? "empty"}
              disabled={!canWrite || busy}
              onBlur={(e) => {
                const v = e.target.value.trim();
                if (v !== (s.adSetId ?? "")) update.mutate({ adSetId: v === "" ? null : v });
              }}
            />
          </span>
        </div>
      </div>

      <div className="mod">
        <div className="t">
          <b>Кнопка объявления</b>
          <span>Куда ведёт человека, который нажал на рекламу.</span>
        </div>
        <div className="acts">
          <RoyalSelect label="Кнопка объявления" className="ry-picker-field" buttonProps={{ style: { maxWidth: 240 } }} value={s.ctaType} disabled={!canWrite || busy} onChange={(v) => update.mutate({ ctaType: v as ReelsAutoBoostCtaType })}>
            {REELS_AUTOBOOST_CTA_TYPES.map((t) => (
              <option key={t} value={t}>
                {CTA_LABELS[t]}
              </option>
            ))}
          </RoyalSelect>
        </div>
      </div>

      <div className="mod">
        <div className="t">
          <b>Лимиты</b>
          <span style={{ whiteSpace: "normal" }}>
            Сколько роликов в рекламе одновременно, сколько дней ролик продвигается после выхода и сколько новых
            объявлений включается за одну проверку. Увеличить может только директор.
          </span>
        </div>
        <div className="acts">
          <LimitInput label="Роликов одновременно" unit="одновременно" value={s.maxActive} min={1} max={200} disabled={!canWrite || busy} onSave={(maxActive) => update.mutate({ maxActive })} />
          <LimitInput label="Дней продвижения" unit="дней" value={s.maxAgeDays} min={1} max={60} disabled={!canWrite || busy} onSave={(maxAgeDays) => update.mutate({ maxAgeDays })} />
          <LimitInput label="Новых объявлений за проверку" unit="новых за раз" value={s.maxNewPerRun} min={1} max={20} disabled={!canWrite || busy} onSave={(maxNewPerRun) => update.mutate({ maxNewPerRun })} />
        </div>
      </div>

      <div className="mod">
        <div className="t">
          <b>Потолок трат</b>
          <span style={{ whiteSpace: "normal" }}>
            Дошли до потолка, вся реклама роликов встаёт на паузу до нового дня или месяца. Проверка раз в 30 минут, поэтому
            небольшой перебор возможен. Суточный бюджет Meta тоже может превысить. Поднять потолок может только директор.
          </span>
        </div>
        <div className="acts">
          <LimitInput label="Потолок в день, долларов" unit="$ в день" value={s.dailyCapUsd} min={1} max={1000} step={0.5} disabled={!canWrite || busy} onSave={(dailyCapUsd) => update.mutate({ dailyCapUsd })} />
          <LimitInput label="Потолок в месяц, долларов" unit="$ в месяц" value={s.monthlyCapUsd} min={1} max={30_000} step={0.5} disabled={!canWrite || busy} onSave={(monthlyCapUsd) => update.mutate({ monthlyCapUsd })} />
        </div>
      </div>

      <div className="mod">
        <div className="t">
          <b>Когда ролик не окупается</b>
          <span style={{ whiteSpace: "normal" }}>
            Ролик встаёт на паузу, если потратил столько без единой переписки или если одна переписка вышла дороже.
          </span>
        </div>
        <div className="acts">
          <LimitInput label="Стоп-лосс, расход без переписок" unit="$ без переписок" value={s.stopLossSpendUsd} min={0} max={1000} step={0.5} disabled={!canWrite || busy} onSave={(stopLossSpendUsd) => update.mutate({ stopLossSpendUsd })} />
          <LimitInput label="Предел цены переписки, долларов" unit="$ за переписку" value={s.maxCostPerConversationUsd} min={0.5} max={1000} step={0.5} disabled={!canWrite || busy} onSave={(maxCostPerConversationUsd) => update.mutate({ maxCostPerConversationUsd })} />
        </div>
      </div>

      {error && (
        <div className="quiet crit" role="alert">
          <span className="dot crit" />
          <span className="txt">{error instanceof Error ? error.message : "Не удалось сохранить"}</span>
        </div>
      )}
      {run.data && (
        <div className="quiet" role="status">
          <span className="txt">
            {run.data.result.ran
              ? `Проверка сделана: новых ${run.data.result.created}, на паузу ${run.data.result.paused}, без изменений ${run.data.result.kept}, ошибок ${run.data.result.failed}.`
              : `Новые объявления не создаются: ${run.data.result.note ?? "причина неизвестна"}. На паузу ${run.data.result.paused}, ошибок ${run.data.result.failed}.`}
          </span>
        </div>
      )}

      <div className="wrap" style={{ marginTop: "var(--s3)" }}>
        <button className="pill ghost sm" type="button" disabled={!canWrite || busy || !s.enabled} onClick={() => run.mutate()}>
          {run.isPending ? "Проверяю…" : "Проверить сейчас"}
        </button>
        <span className="saved">
          Запланировано {data.counts.PLANNED}, в рекламе {data.counts.ACTIVE}, на паузе {data.counts.PAUSED}, ошибок{" "}
          {data.counts.FAILED}.
        </span>
      </div>

      {data.rows.length === 0 ? (
        <div className="quiet">
          <span className="txt">Решений пока нет. Они появятся, когда включите автопродвижение и выйдет ролик.</span>
        </div>
      ) : (
        <div className="list" style={{ marginTop: "var(--s3)" }}>
          {data.rows.map((r) => {
            const view = STATUS_VIEW[r.status];
            return (
              <div className="row" key={r.id}>
                <div className="t">
                  <b>
                    {r.propertyShortId ? `№${r.propertyShortId} · ` : ""}
                    {r.propertyTitle ?? "Объект"}
                  </b>
                  <span style={{ whiteSpace: "normal" }}>
                    {r.reason}
                    {r.spendUsd !== null && ` · потрачено ${r.spendUsd.toFixed(2)}, переписок ${r.conversations ?? 0}`}
                  </span>
                  <span>
                    {dushanbeDate(r.updatedAt)} {dushanbeTime(r.updatedAt)}
                  </span>
                </div>
                <div className="act">
                  <span className={view.tone}>{view.label}</span>
                </div>
              </div>
            );
          })}
        </div>
      )}
    </SettingsSection>
  );
}
