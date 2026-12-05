import { useState } from "react";
import { useServerSyncedFields } from "../../hooks/useServerSyncedForm";
import { useSettings, useUpdateSettings } from "../../hooks/useSettings";
import { SwitchRow } from "../../components/Switch";
import { KeywordTags } from "../../components/ui/KeywordTags";
import { NumberRow, SaveRow } from "../../components/settings/SettingsRows";
import { OwnerConfirmTransferSection } from "./OwnerConfirmTransferSection";
import { Link } from "react-router-dom";
import { reminderLeadText } from "../../lib/reminderLeadText";
import { MATCH_SCORE_WEIGHTS } from "@royal-home/shared";
import {
  SHOWING_CONFIRM_ON_TEXT,
  ownPropertyThresholdNote,
  showingConfirmBlockedBy,
} from "../../lib/settingsDependencies";

/**
 * Вкладка «Лиды» — кому достаётся клиент и что агент видит в уведомлении.
 *
 * Собрана 11.08.2026 под требование владельца: «все эти настройки должны быть
 * прописаны в настройках и работать, чтобы не было сложностей с кодом». Поэтому
 * здесь нет ни одного числа, зашитого в код: порог совпадения, окно показов,
 * потолок своих лидов и срок жизни маркера действия — всё правится руками.
 *
 * Правило тумблеров (выстрадано 11.08.2026): подпись описывает ТЕКУЩЕЕ положение,
 * а не одно из двух, и меняется вместе с тумблером. Тумблер — общий `SwitchRow`,
 * своих копий не заводить.
 *
 * Разметка — дословно эталон темы «Royal Home 2026»
 * (docs/pult/theme-2026/screens/settings.html, вкладка «Лиды» показана целиком):
 * каждый блок — карточка `.card` с шапкой `.sec-h.stack`, каждое число — строка
 * `.mod` с полем `.nf`, каждый рубильник — строка `.mod` с тумблером `.tgl`.
 */

export function LeadsTab() {
  const { data: settings, isError, error, refetch } = useSettings();
  const updateSettings = useUpdateSettings();
  const [threshold, setThreshold] = useState("");
  const [shownDays, setShownDays] = useState("");
  const [saved, setSaved] = useState(false);
  // Щиток занятости (21.08.2026) — своя форма и своя кнопка «Сохранено»,
  // число правится отдельно от тумблера самого щитка. Пул «ничьих» (второе
  // число здесь же) удалён целиком 17.09.2026 — см. LeadsTab ниже.
  const [shieldAfterMinutes, setShieldAfterMinutes] = useState("");
  const [savedOccupancy, setSavedOccupancy] = useState(false);
  // Слова-признаки конфликта в причине передачи OTHER (22.08.2026) — список
  // сохраняется отдельно от остальных форм, своей кнопкой.
  const [conflictKeywords, setConflictKeywords] = useState<string[]>([]);
  const [savedConflictKeywords, setSavedConflictKeywords] = useState(false);
  // Реактивация старых клиентов пачкой (Пачка 12, 11.09.2026) — тумблер
  // сохраняется сразу (правило тумблеров), дни/размер пачки/шаблон — своей формой.
  const [reactivationAfterDays, setReactivationAfterDays] = useState("");
  const [reactivationBatchSize, setReactivationBatchSize] = useState("");
  const [reactivationTemplate, setReactivationTemplate] = useState("");
  const [savedReactivation, setSavedReactivation] = useState(false);

  // Поля перезаливаются с сервера, только если сервер поменял именно их и
  // человек их не трогал (F3, 02.10.2026): на этой вкладке ~11 мгновенных
  // тумблеров и 6 отдельных форм, и каждый из них раньше стирал набранное рядом.
  useServerSyncedFields(
    settings && {
      threshold: String(settings.ownPropertyMatchThreshold ?? 90),
      shownDays: String(settings.ownPropertyShownWindowDays ?? 30),
      shieldAfterMinutes: String(settings.agentOccupancyShieldAfterMinutes ?? 30),
      conflictKeywords: settings.transferConflictKeywords ?? [],
      reactivationAfterDays: String(settings.reactivationAfterDays ?? 60),
      reactivationBatchSize: String(settings.reactivationBatchSize ?? 20),
      reactivationTemplate: settings.reactivationMessageTemplate ?? "",
    },
    {
      threshold: [threshold, setThreshold],
      shownDays: [shownDays, setShownDays],
      shieldAfterMinutes: [shieldAfterMinutes, setShieldAfterMinutes],
      conflictKeywords: [conflictKeywords, setConflictKeywords],
      reactivationAfterDays: [reactivationAfterDays, setReactivationAfterDays],
      reactivationBatchSize: [reactivationBatchSize, setReactivationBatchSize],
      reactivationTemplate: [reactivationTemplate, setReactivationTemplate],
    }
  );

  /**
   * Пустой экран вместо объяснения (аудит 22.08.2026, раунд 6): при отказе
   * запроса вкладка «Лиды» рисовала РОВНО НИЧЕГО — ни заголовка, ни ошибки, ни
   * загрузки. Человек видел пустое место и не понимал, сломалось или так надо.
   */
  if (!settings) {
    return (
      <div className="card tight">
        {isError ? (
          <div className="state err">
            <span className="dot crit" />
            {error instanceof Error ? error.message : "Не удалось загрузить настройки заявок"}{" "}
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

  const priorityOn = settings.ownPropertyPriorityEnabled;
  const shownOn = settings.ownPropertyShownExceptionEnabled;
  const pushActionsOn = settings.pushLeadActionsEnabled;
  const shieldOn = settings.agentOccupancyShieldEnabled;
  const reactivationOn = settings.reactivationEnabled;
  // Тот же признак, что на сервере (services/leads/selection.ts): счёт решает порядок
  // только при включённых Royal Score и рубильнике «Счёт решает, кому передать клиента».
  const scoreOrders = (settings.kpiAffectsOrder ?? false) && settings.royalScoreEnabled;

  async function handleSaveNumbers(e: React.FormEvent) {
    e.preventDefault();
    setSaved(false);
    await updateSettings.mutateAsync({
      ownPropertyMatchThreshold: Number(threshold),
      ownPropertyShownWindowDays: Number(shownDays),
    });
    setSaved(true);
  }



  async function handleSaveOccupancy(e: React.FormEvent) {
    e.preventDefault();
    setSavedOccupancy(false);
    await updateSettings.mutateAsync({
      agentOccupancyShieldAfterMinutes: Number(shieldAfterMinutes),
    });
    setSavedOccupancy(true);
  }

  async function handleSaveReactivation(e: React.FormEvent) {
    e.preventDefault();
    setSavedReactivation(false);
    await updateSettings.mutateAsync({
      reactivationAfterDays: Number(reactivationAfterDays),
      reactivationBatchSize: Number(reactivationBatchSize),
      reactivationMessageTemplate: reactivationTemplate,
    });
    setSavedReactivation(true);
  }

  async function handleSaveConflictKeywords() {
    setSavedConflictKeywords(false);
    await updateSettings.mutateAsync({ transferConflictKeywords: conflictKeywords });
    setSavedConflictKeywords(true);
  }

  return (
    <>
      <section className="card">
        <div className="sec-h stack">
          <h2>Свой объект: свой клиент</h2>
          <span className="note">Когда заявка уходит хозяину подходящего объекта мимо очереди</span>
        </div>
        <p className="sub" style={{ marginBottom: "var(--s3)" }}>
          Агент, который сам съездил к собственнику, отснял фото и видео и завёл объект, получает клиента по
          этому объекту вне общей очереди. Сам процент комиссии правится в «Деньгах».
        </p>

        <SwitchRow
          title="Отдавать клиента хозяину подходящего объекта"
          on={priorityOn}
          onToggle={() => updateSettings.mutate({ ownPropertyPriorityEnabled: !priorityOn })}
          hint={
            priorityOn
              ? `Если запрос клиента набирает с объектом агента не меньше ${threshold || 90} из 100 по шкале «Подбора объектов», клиент уходит этому агенту — очередь по KPI при этом не смотрится.`
              : "Клиенты распределяются только по общей очереди, объекты агента ни на что не влияют."
          }
        />

        <SwitchRow
          title="Бот уже показал объект: отдавать безусловно"
          on={shownOn}
          onToggle={() => updateSettings.mutate({ ownPropertyShownExceptionEnabled: !shownOn })}
          hint={
            shownOn
              ? `Если бот отправил клиенту ссылку или фотографии объекта за последние ${shownDays || 30} дн., клиент уходит хозяину этого объекта независимо от совпадения и от загрузки.`
              : "Показанный ботом объект на распределение не влияет — клиент пойдёт по общему правилу выше."
          }
        />

        <form onSubmit={handleSaveNumbers}>
          <NumberRow
            label="Порог совпадения"
            unit="из 100"
            min={0}
            max={100}
            value={threshold}
            onChange={setThreshold}
            hint="С какого балла совпадения запроса клиента и объекта заявка уходит хозяину мимо очереди. Балл — шкала вкладки «Подбор объектов»: база за пройденный фильтр плюс район, попадание в желаемое место на карте, комнаты и бюджет; бонус горячему здесь не начисляется. Площадь и этаж в балл не входят — они только отсеивают на фильтре. 90 — решение владельца 09.09.2026. Ниже 60 очередь по KPI фактически перестанет работать."
          />
          <div className="quiet">
            <span className="dot" />
            <span className="txt">
              {ownPropertyThresholdNote(Number(threshold) || 0, MATCH_SCORE_WEIGHTS)}
            </span>
          </div>
          <NumberRow
            label="Учитывать показы бота за"
            unit="дней"
            min={1}
            max={365}
            value={shownDays}
            onChange={setShownDays}
            hint="Как далеко назад смотреть, что бот показывал клиенту этот объект. Не путать с недельной защитой от повторной отправки тех же фотографий — это разное."
          />
          <p className="sub" style={{ margin: "var(--s3) 0" }}>
            Заявка по своему объекту всегда уходит агенту объекта, без лимита (решение
            владельца 11.09.2026) — потолка сверх лимита больше нет ни в каком виде.
          </p>
          <SaveRow pending={updateSettings.isPending} saved={saved} />
        </form>
      </section>

      <section className="card">
        <div className="sec-h stack">
          <h2>Занятость агента в раздаче</h2>
          <span className="note">Кому не давать новых, пока он занят</span>
        </div>
        <p className="sub" style={{ marginBottom: "var(--s3)" }}>
          Когда агент на показе или в разговоре, новая заявка с таймером приходит в самое неудобное время: принять её и
          позвонить вовремя он не успевает. Поэтому занятого агента лучше пропустить: заявка уйдёт следующему по очереди.
        </p>

        <SwitchRow
          title="Занятый агент не получает новые заявки"
          on={shieldOn}
          onToggle={() => updateSettings.mutate({ agentOccupancyShieldEnabled: !shieldOn })}
          hint={
            shieldOn
              ? "Агент на показе по календарю или в живом звонке через CRM временно выпадает из раздачи — заявка уйдёт следующему по очереди, а не будет ждать, пока он освободится."
              : "Раздача не смотрит на занятость: заявка может прийти агенту прямо посреди показа или разговора."
          }
        />

        <form onSubmit={handleSaveOccupancy}>
          <NumberRow
            label="Показ или звонок считается активным ещё"
            unit="минут"
            min={1}
            max={240}
            value={shieldAfterMinutes}
            onChange={setShieldAfterMinutes}
            hint="Показ по календарю, который начался не позже этого срока назад и ещё не отмечен выполненным или отменённым, держит агента занятым. Живой звонок через CRM виден системе сразу, этот срок его не касается."
          />
          {/* Пул «ничьих» удалён целиком (17.09.2026, закон о владении клиентом
              П-4/Р-3) — «Автопередача при непозвонившем агенте» теперь передаёт
              лид сразу по истечении срока звонка, без промежуточного этапа. */}
          <SaveRow pending={updateSettings.isPending} saved={savedOccupancy} />
        </form>
      </section>

      <section className="card">
        <div className="sec-h stack">
          <h2>Передача как признак конфликта</h2>
          <span className="note">Слова в комментарии к передаче, по которым CRM зовёт руководителя</span>
        </div>
        <p className="sub" style={{ marginBottom: "var(--s3)" }}>
          Причина передачи «Другое» требует комментария. Если в нём встретится любое из слов ниже (без учёта
          регистра, как часть любого слова), передача минует автоподбор агента и уходит прямо руководителю —
          с недовольным клиентом решает человек, не алгоритм. Список — первая прикидка мозгового штурма
          20–21.08.2026, ни разу не сверенная с реальными случаями: правьте по мере ложных срабатываний.
        </p>
        <KeywordTags values={conflictKeywords} onChange={setConflictKeywords} placeholder="слово" max={40} />
        <div className="quiet" style={{ marginTop: "var(--s3)" }}>
          <span className="dot" />
          <span className="txt">
            Пустой список осознанно выключает это распознавание — «Другое» тогда идёт обычной очередью по
            KPI, как остальные причины передачи.
          </span>
        </div>
        <div className="wrap" style={{ marginTop: "var(--s3)" }}>
          <button
            className="pill ghost"
            type="button"
            onClick={handleSaveConflictKeywords}
            disabled={updateSettings.isPending}
          >
            Сохранить
          </button>
          {savedConflictKeywords && <span className="saved on">Сохранено</span>}
        </div>
      </section>

      <section className="card">
        <div className="sec-h stack">
          <h2>Уведомления</h2>
          <span className="note">Что и как часто уходит агентам и руководству</span>
        </div>

        <div className="grp-lab">Уведомления о заявках</div>
        <SwitchRow
          title="Кнопки «Принять» и «Отклонить» прямо в уведомлении"
          on={pushActionsOn}
          onToggle={() => updateSettings.mutate({ pushLeadActionsEnabled: !pushActionsOn })}
          hint={
            pushActionsOn
              ? "Агент принимает заявку, не открывая CRM. Работает на Android и в браузере на компьютере."
              : "Уведомление обычное: нажатие открывает карточку клиента, там и кнопки."
          }
          warning={
            pushActionsOn
              ? "На iPhone кнопок не будет: Safari их в уведомлениях не поддерживает. Там нажатие открывает карточку клиента с теми же кнопками — уведомление о заявке приходит в любом случае."
              : null
          }
        />

        <div className="grp-lab">Другие уведомления</div>
        <div className="quiet">
          <span className="dot" />
          <span className="txt">
            Здесь — общие правила для всей компании. Что присылать лично себе, каждый сотрудник выбирает сам
            в своём Профиле.
          </span>
        </div>

        <SwitchRow
          title="Просить клиента подтвердить показ"
          on={settings.askClientsToConfirmShowings}
          onToggle={() =>
            updateSettings.mutate({ askClientsToConfirmShowings: !settings.askClientsToConfirmShowings })
          }
          hint={
            settings.askClientsToConfirmShowings
              ? `${SHOWING_CONFIRM_ON_TEXT} Работает вместе с «Просить подтверждение встречи» во вкладке «Бот» — нужны оба.`
              : "Выключено 18.08.2026 — клиенту такие сообщения не приходят вовсе, даже на явно ошибочные времена показа."
          }
          warning={
            settings.askClientsToConfirmShowings && showingConfirmBlockedBy(settings, "leads") ? (
              <>
                {showingConfirmBlockedBy(settings, "leads")}{" "}
                <Link className="lnk" to="/settings?tab=bot">
                  Открыть «Бот»
                </Link>
              </>
            ) : null
          }
        />

        <SwitchRow
          title="Напоминания о показах ещё и руководству"
          on={settings.pushShowingsToSupervisors}
          onToggle={() =>
            updateSettings.mutate({ pushShowingsToSupervisors: !settings.pushShowingsToSupervisors })
          }
          hint={
            settings.pushShowingsToSupervisors
              ? `Руководитель видит то же напоминание о показе, что и агент: одно, ${reminderLeadText("SHOWING")} до показа.`
              : "Напоминания о показах приходят только агенту, который этот показ проводит."
          }
        />

        {/* «Сообщать агенту об изменении Royal Score» и «не чаще одного о счёте раз
            в N минут» убраны с экрана 23.09.2026: тумблер и число сохранялись, но
            уведомлений о счёте в коде нет вовсе — ни одна строка сервера это поле не читает (проверено поиском 23.09.2026).
            Поля pushOnScoreChange/pushScoreThrottleMinutes остаются в базе:
            вернуть строки, когда появится сама отправка. */}
        {/* Срок жизни кнопок в уведомлении (30 мин) и «не чаще одного о сообщениях
            клиента раз в 3 мин» — константы с 01.11.2026 (apps/api/src/lib/settingsConstants.ts). */}
      </section>

      <section className="card">
        <div className="sec-h stack">
          <h2>Когда агент уходит из компании</h2>
          <span className="note">Куда девать портфель</span>
        </div>
        <p className="sub" style={{ marginBottom: "var(--s3)" }}>
          Его портфель раздаётся оставшимся. Клиенты и объекты — по разным правилам нарочно: клиент это
          начатый разговор, объект — материал для работы.
        </p>

        <SwitchRow
          title="Клиентов сильным агентам"
          on={settings.handoverClientsToHighKpi}
          onToggle={() => updateSettings.mutate({ handoverClientsToHighKpi: !settings.handoverClientsToHighKpi })}
          hint={
            !settings.handoverClientsToHighKpi
              ? "Клиенты раздаются обычной очередью, наравне с новыми заявками."
              : scoreOrders
                ? "Клиенты уходят агентам с высоким KPI, горячие — первыми. Клиента нельзя ставить на паузу, пока новичок разбирается."
                : "Клиенты раздаются по кругу, по одному каждому. KPI на порядок сейчас не влияет: рубильник «Счёт решает, кому передать клиента» выключен."
          }
        />

        <SwitchRow
          title="Объекты тем, кому не с чем работать"
          on={settings.handoverPropertiesToLowKpi}
          onToggle={() =>
            updateSettings.mutate({
              handoverPropertiesToLowKpi: !settings.handoverPropertiesToLowKpi,
            })
          }
          hint={
            !settings.handoverPropertiesToLowKpi
              ? "Объекты раздаются обычной очередью, как и клиенты."
              : scoreOrders
                ? "Объекты уходят агентам с низким KPI: это не горящий разговор, а материал, и он нужнее тому, у кого работы мало."
                : "Объекты раздаются по кругу, по одному каждому. KPI на порядок сейчас не влияет: рубильник «Счёт решает, кому передать клиента» выключен."
          }
        />
      </section>

      <section className="card">
        <div className="sec-h stack">
          <h2>Реактивация старых клиентов</h2>
          <span className="note">Раз в неделю бот сам пишет остывшим</span>
        </div>
        <p className="sub" style={{ marginBottom: "var(--s3)" }}>
          Пачка 12, 11.09.2026. Каждый понедельник в 10:00 по Душанбе бот сам пишет небольшой пачке клиентов
          с которыми давно не было касания, — короткое сообщение
          в их последний канал. Ответившие идут обычным путём обращения; агенту (или руководителю, если
          прежнего агента уже нет) ставится задача «перезвонить» на завтра.
        </p>

        <SwitchRow
          title="Еженедельная реактивация включена"
          on={reactivationOn}
          onToggle={() => updateSettings.mutate({ reactivationEnabled: !reactivationOn })}
          hint={
            reactivationOn
              ? "Каждый понедельник в 10:00 по Душанбе уходит очередная пачка сообщений — размер и срок ниже."
              : "Крон не собирает и не шлёт пачку — остывшие клиенты ждут обычной работы агентов."
          }
        />

        <form onSubmit={handleSaveReactivation}>
          <NumberRow
            label="Без касания дольше"
            unit="дней"
            min={1}
            max={720}
            value={reactivationAfterDays}
            onChange={setReactivationAfterDays}
            hint="Сколько дней должно пройти с последнего касания сотрудником (не входящего сообщения клиента), прежде чем карточка попадёт в очередь на реактивацию."
          />
          <NumberRow
            label="Размер пачки"
            unit="клиентов в неделю"
            min={1}
            max={200}
            value={reactivationBatchSize}
            onChange={setReactivationBatchSize}
            hint="Потолок карточек в одной недельной пачке — рассылка контролируемая, не залповая по всей базе остывших клиентов разом."
          />
          <div className="fld" style={{ marginTop: "var(--s4)" }}>
            <span className="lab">Шаблон сообщения</span>
            <textarea
              value={reactivationTemplate}
              onChange={(e) => setReactivationTemplate(e.target.value)}
              rows={3}
              aria-label="Шаблон сообщения реактивации"
            />
            <span className="msg">
              Плейсхолдеры <code>{"{name}"}</code> (имя клиента) и <code>{"{agent}"}</code> (кому досталась
              задача «перезвонить») подставляются перед отправкой — можно писать без них.
            </span>
          </div>
          <SaveRow pending={updateSettings.isPending} saved={savedReactivation} />
        </form>
      </section>

      <OwnerConfirmTransferSection />
    </>
  );
}
