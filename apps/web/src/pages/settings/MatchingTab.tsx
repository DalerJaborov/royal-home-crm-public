import { useState } from "react";
import { MARKET_BUYER_RULE_DEFAULTS as MARKET_DEFAULTS, MARKET_BUYER_RULE_LIMITS as MARKET_LIMITS } from "@royal-home/shared";
import { useServerSyncedFields } from "../../hooks/useServerSyncedForm";
import { useSettings, useUpdateSettings } from "../../hooks/useSettings";
import { SwitchRow } from "../../components/Switch";
import { NumberRow, SaveRow } from "../../components/settings/SettingsRows";

/**
 * Вкладка «Подбор объектов» — единая политика «клиент ↔ объект»
 * (docs/match-policy-plan-17-09.md, §3), собрана по просьбе владельца 17.09.2026:
 * «все эти логики вывести в Настройки гармонично с другими».
 *
 * Идиома — дословно `LeadsTab.tsx`: тумблеры (`SwitchRow`) сохраняются сразу,
 * числа — по кнопке «Сохранить» (`NumberRow` + `SaveRow`, общие с «Лидами»,
 * см. `components/settings/SettingsRows.tsx`).
 *
 * Секция «Веса шкалы совпадения» перенесена сюда из «Лидов» без изменения
 * поведения (тот же `matchScore*`, тот же `handleSaveWeights`) — порог «свой
 * объект» остаётся в «Лидах», это про раздачу лидов, а не про подбор.
 */
export function MatchingTab() {
  const { data: settings, isError, error, refetch } = useSettings();
  const updateSettings = useUpdateSettings();

  const [ttlDays, setTtlDays] = useState("");
  const [savedAutoMatch, setSavedAutoMatch] = useState(false);

  const [budgetTolerance, setBudgetTolerance] = useState("");
  const [areaTolerance, setAreaTolerance] = useState("");
  const [roomsTolerance, setRoomsTolerance] = useState("");
  const [savedTolerances, setSavedTolerances] = useState(false);

  const [defaultRadius, setDefaultRadius] = useState("");
  const [savedRadius, setSavedRadius] = useState(false);

  const [marketFresh, setMarketFresh] = useState("");
  const [marketBudget, setMarketBudget] = useState("");
  const [marketRooms, setMarketRooms] = useState("");
  const [marketAlerts, setMarketAlerts] = useState("");
  const [savedMarket, setSavedMarket] = useState(false);

  useServerSyncedFields(
    settings && {
      ttlDays: String(settings.matchRequirementTtlDays ?? 60),
      budgetTolerance: String(settings.matchBudgetTolerancePct ?? 10),
      areaTolerance: String(settings.matchAreaTolerancePct ?? 10),
      roomsTolerance: String(settings.matchRoomsTolerance ?? 1),
      defaultRadius: String(settings.matchDefaultRadiusM ?? 1500),
      marketFresh: String(settings.marketBuyerFreshDays ?? MARKET_DEFAULTS.freshDays),
      marketBudget: String(settings.marketBuyerBudgetTolerancePct ?? MARKET_DEFAULTS.budgetTolerancePct),
      marketRooms: String(settings.marketBuyerRoomsTolerance ?? MARKET_DEFAULTS.roomsTolerance),
      marketAlerts: String(settings.marketBuyerAlertsPerDay ?? MARKET_DEFAULTS.alertsPerDay),
    },
    {
      ttlDays: [ttlDays, setTtlDays],
      budgetTolerance: [budgetTolerance, setBudgetTolerance],
      areaTolerance: [areaTolerance, setAreaTolerance],
      roomsTolerance: [roomsTolerance, setRoomsTolerance],
      defaultRadius: [defaultRadius, setDefaultRadius],
      marketFresh: [marketFresh, setMarketFresh],
      marketBudget: [marketBudget, setMarketBudget],
      marketRooms: [marketRooms, setMarketRooms],
      marketAlerts: [marketAlerts, setMarketAlerts],
    }
  );

  /** Пустой экран вместо объяснения (правило вкладки «Лиды», аудит 22.08.2026,
   *  раунд 6): при отказе запроса вкладка не должна рисовать ровно ничего. */
  if (!settings) {
    return (
      <div className="card tight">
        {isError ? (
          <div className="state err">
            <span className="dot crit" />
            {error instanceof Error ? error.message : "Не удалось загрузить настройки подбора"}{" "}
            <button
              className="lk"
              type="button"
              style={{ color: "inherit", textDecoration: "underline" }}
              onClick={() => refetch()}
            >
              Повторить
            </button>
          </div>
        ) : (
          <div className="state">
            <span className="sk w40" />
            <span className="sk w22" /> Загружаем настройки
          </div>
        )}
      </div>
    );
  }

  const autoMatchOn = settings.autoMatchEnabled;
  const notifyOwnerOn = settings.matchNotifyPropertyOwner;
  const marketAlertsOn = settings.marketBuyerAlertsEnabled ?? false;
  const ownersOnlyOn = settings.marketOwnersOnly ?? true;
  const agenciesBelowOn = settings.marketBuyerAgenciesBelow ?? true;

  async function handleSaveAutoMatch(e: React.FormEvent) {
    e.preventDefault();
    setSavedAutoMatch(false);
    await updateSettings.mutateAsync({
      matchRequirementTtlDays: Number(ttlDays),
    });
    setSavedAutoMatch(true);
  }

  async function handleSaveTolerances(e: React.FormEvent) {
    e.preventDefault();
    setSavedTolerances(false);
    await updateSettings.mutateAsync({
      matchBudgetTolerancePct: Number(budgetTolerance),
      matchAreaTolerancePct: Number(areaTolerance),
      matchRoomsTolerance: Number(roomsTolerance),
    });
    setSavedTolerances(true);
  }

  async function handleSaveMarket(e: React.FormEvent) {
    e.preventDefault();
    setSavedMarket(false);
    await updateSettings.mutateAsync({
      marketBuyerFreshDays: Number(marketFresh),
      marketBuyerBudgetTolerancePct: Number(marketBudget),
      marketBuyerRoomsTolerance: Number(marketRooms),
      marketBuyerAlertsPerDay: Number(marketAlerts),
    });
    setSavedMarket(true);
  }

  async function handleSaveRadius(e: React.FormEvent) {
    e.preventDefault();
    setSavedRadius(false);
    await updateSettings.mutateAsync({
      matchDefaultRadiusM: Number(defaultRadius),
    });
    setSavedRadius(true);
  }

  return (
    <>
      <section className="card">
        <div className="sec-h stack">
          <h2>Автоподбор</h2>
          <span className="note">Новый объект сам находит ждущих покупателей</span>
        </div>

        <SwitchRow
          title="Автоподбор объектов покупателям"
          on={autoMatchOn}
          onToggle={() => updateSettings.mutate({ autoMatchEnabled: !autoMatchOn })}
          hint={
            autoMatchOn
              ? "Новый объект в продаже сам находит ждущих покупателей и уведомляет их агентов."
              : "Автоподбор выключен: агенты ищут объекты руками."
          }
        />

        <SwitchRow
          title="Уведомлять хозяина объекта"
          on={notifyOwnerOn}
          onToggle={() => updateSettings.mutate({ matchNotifyPropertyOwner: !notifyOwnerOn })}
          hint={
            notifyOwnerOn
              ? "Хозяин объекта получает пуш, когда его объект предлагают чужому клиенту."
              : "Хозяин объекта не узнаёт, что его объект предложили чужому клиенту."
          }
        />

        <SwitchRow
          title="Только собственники в подборе с площадок"
          on={ownersOnlyOn}
          onToggle={() => updateSettings.mutate({ marketOwnersOnly: !ownersOnlyOn })}
          hint={
            ownersOnlyOn
              ? "В подборе покупателю и в пушах агентства и риелторы (помеченные площадкой и те, у кого три и больше объявлений) считаются не собственниками. Цены рынка считаются по всем."
              : "Выключено: в подборе покупателю показываются все объявления, включая агентства и риелторов."
          }
        />

        {ownersOnlyOn && (
          <SwitchRow
            title="Агентства показывать ниже собственников"
            on={agenciesBelowOn}
            onToggle={() => updateSettings.mutate({ marketBuyerAgenciesBelow: !agenciesBelowOn })}
            hint={
              agenciesBelowOn
                ? "В карточке клиента сначала лучшие варианты от собственников, ниже — агентства с пометкой. Пуши агенту по-прежнему только о собственниках."
                : "Выключено: в карточке клиента агентства не показываются совсем, вариантов у клиентов будет заметно меньше."
            }
          />
        )}

        <SwitchRow
          title="Сообщать о новых объявлениях с площадок"
          on={marketAlertsOn}
          onToggle={() => updateSettings.mutate({ marketBuyerAlertsEnabled: !marketAlertsOn })}
          hint={
            marketAlertsOn
              ? "Агент получает пуш в рабочие часы, когда на Somon.tj или Paydo.tj появилось объявление под его покупателя. Сколько пушей в день — ниже, одно объявление приходит агенту один раз."
              : "Выключено: агент видит объявления с площадок только в карточке клиента."
          }
        />

        <form onSubmit={handleSaveAutoMatch}>
          <NumberRow
            label="Пожелание актуально"
            unit="дней"
            min={0}
            max={365}
            value={ttlDays}
            onChange={setTtlDays}
            hint="Сколько дней после последнего контакта пожелания покупателя считаются актуальными. 0 — без срока."
          />
          <SaveRow pending={updateSettings.isPending} saved={savedAutoMatch} />
        </form>
      </section>

      <section className="card">
        <div className="sec-h stack">
          <h2>Допуски совпадения</h2>
          <span className="note">Насколько объект может отличаться от требований клиента</span>
        </div>

        <form onSubmit={handleSaveTolerances}>
          <NumberRow
            label="Бюджет"
            unit="%"
            min={0}
            max={50}
            value={budgetTolerance}
            onChange={setBudgetTolerance}
            hint="На сколько процентов цена объекта может превышать названный клиентом бюджет."
          />
          <NumberRow
            label="Площадь"
            unit="%"
            min={0}
            max={50}
            value={areaTolerance}
            onChange={setAreaTolerance}
            hint="На сколько процентов площадь объекта может быть меньше желаемой."
          />
          <NumberRow
            label="Комнаты"
            unit="комнат"
            min={0}
            max={3}
            value={roomsTolerance}
            onChange={setRoomsTolerance}
            hint="Допустимая разница в числе комнат между объектом и запросом клиента."
          />
          <SaveRow pending={updateSettings.isPending} saved={savedTolerances} />
        </form>
      </section>

      <section className="card">
        <div className="sec-h stack">
          <h2>Подбор с площадок</h2>
          <span className="note">Объявления Somon и Paydo в карточке покупателя и в пушах агенту</span>
        </div>

        <form onSubmit={handleSaveMarket}>
          <NumberRow
            label="Свежесть"
            unit="суток"
            min={MARKET_LIMITS.freshDays.min}
            max={MARKET_LIMITS.freshDays.max}
            value={marketFresh}
            onChange={setMarketFresh}
            hint="Объявление, которое сбор не видел на сайте дольше, клиентам не предлагается: скорее всего, его уже продали."
          />
          <NumberRow
            label="Цена около бюджета"
            unit="%"
            min={MARKET_LIMITS.budgetTolerancePct.min}
            max={MARKET_LIMITS.budgetTolerancePct.max}
            value={marketBudget}
            onChange={setMarketBudget}
            hint="Насколько цена объявления может быть ниже или выше бюджета клиента."
          />
          <NumberRow
            label="Комнаты"
            unit="комнат"
            min={MARKET_LIMITS.roomsTolerance.min}
            max={MARKET_LIMITS.roomsTolerance.max}
            value={marketRooms}
            onChange={setMarketRooms}
            hint="0 — ровно столько комнат, сколько просит клиент."
          />
          <NumberRow
            label="Пушей агенту в день"
            unit="шт."
            min={MARKET_LIMITS.alertsPerDay.min}
            max={MARKET_LIMITS.alertsPerDay.max}
            value={marketAlerts}
            onChange={setMarketAlerts}
            hint="Сколько раз в день агент может получить пуш о новом объявлении под своих покупателей."
          />
          <SaveRow pending={updateSettings.isPending} saved={savedMarket} />
        </form>
      </section>

      <section className="card">
        <div className="sec-h stack">
          <h2>Радиус по карте</h2>
          <span className="note">Где искать объекты вокруг точки клиента</span>
        </div>

        <form onSubmit={handleSaveRadius}>
          <NumberRow
            label="Радиус по умолчанию"
            unit="м"
            min={100}
            max={10000}
            step={100}
            value={defaultRadius}
            onChange={setDefaultRadius}
            hint="Радиус вокруг точки, которую агент ставит клиенту на карте, по умолчанию."
          />
          <SaveRow pending={updateSettings.isPending} saved={savedRadius} />
        </form>
      </section>

      {/* Веса шкалы совпадения — константа с 01.11.2026 (MATCH_SCORE_WEIGHTS в
          packages/shared): внутренняя калибровка, а не рычаг. */}
    </>
  );
}
