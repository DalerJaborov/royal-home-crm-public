import { useEffect, useState } from "react";
import { REDIAL_MAX_DIALS, smsLength } from "@royal-home/shared";
import { useSettings, useUpdateSettings } from "../../hooks/useSettings";
import { SwitchRow } from "../../components/Switch";
import { RedialPressOneSetting } from "./RedialPressOneSetting";

/**
 * «ПРОПУЩЕННЫЙ ЗВОНОК НЕ ТЕРЯЕТСЯ» (18.11.2026). Два тумблера и текст СМС в разделе «Входящие».
 * Оба тумблера выключены по умолчанию и действуют сразу, без перезапуска: сервер читает
 * настройку при каждом звонке (lib/telephony/missedCallFollowup.ts).
 * Один экран для ПК и телефона: отдельной мобильной копии у настроек нет.
 */

/** Сколько сообщений (частей) насчитает провайдер: кириллица и «ҷ ӯ» — 70 знаков в одной, дальше по 67 (общее правило с сервером). */
export function smsPartsEstimate(text: string): number {
  return smsLength(text).parts;
}

/** Длинное тире в тексте клиентам не допускается (сервер тоже отклонит). */
const LONG_DASH = /[‒-―−]/;

function SmsTextField({ value, pending, onSave }: { value: string; pending: boolean; onSave: (text: string) => void }) {
  const [draft, setDraft] = useState(value);
  const [touched, setTouched] = useState(false);
  useEffect(() => {
    if (!touched) setDraft(value);
  }, [value, touched]);
  const text = draft.trim();
  const changed = text !== value;
  const error = !text ? "Текст не может быть пустым." : LONG_DASH.test(text) ? "Уберите длинное тире: в СМС его не используем." : text.length > 600 ? "Слишком длинный текст." : null;
  const len = smsLength(text);
  const parts = len.parts;

  return (
    <div className={error ? "fld bad" : "fld"} style={{ marginTop: "var(--s4)" }}>
      <span className="lab">Текст СМС</span>
      <textarea
        value={draft}
        onChange={(e) => {
          setTouched(true);
          setDraft(e.target.value);
        }}
        rows={5}
        spellCheck={false}
        aria-label="Текст СМС после пропущенного звонка"
      />
      <span className="msg">
        {error ?? `${len.chars} знаков из ${len.singleLimit} в одном сообщении. Сообщений: ${parts}.`}
      </span>
      {!error && parts > 1 && (
        <span className="msg" role="alert" style={{ color: "var(--crit)" }}>
          Текст длиннее одного сообщения: уйдёт {parts} {parts < 5 ? "сообщения" : "сообщений"}, и каждое платное. Сократите до {len.singleLimit} знаков.
        </span>
      )}
      <div className="wrap" style={{ marginTop: "var(--s2)" }}>
        <button
          className="pill"
          type="button"
          onClick={() => {
            onSave(text);
            setTouched(false);
          }}
          disabled={!touched || !changed || !!error || pending}
        >
          Сохранить
        </button>
      </div>
    </div>
  );
}

/** «5,30,120» → «Через 5 минут, 30 минут и 2 часа»: подпись берётся из настройки, а не зашита. */
export function redialDelaysText(raw: string | null | undefined): string {
  const nums = String(raw ?? "")
    .split(",")
    .map((x) => Number(x.trim()))
    .filter((n) => Number.isInteger(n) && n >= 1);
  // Больше REDIAL_MAX_DIALS пауз CRM не берёт: подпись не должна обещать лишние звонки.
  const list = (nums.length > 0 ? nums : [5, 30]).slice(0, REDIAL_MAX_DIALS);
  const part = (m: number) => {
    if (m % 60 === 0) {
      const h = m / 60;
      return `${h} ${h === 1 ? "час" : h < 5 ? "часа" : "часов"}`;
    }
    const last = m % 10;
    const word = m % 100 >= 11 && m % 100 <= 14 ? "минут" : last === 1 ? "минуту" : last >= 2 && last <= 4 ? "минуты" : "минут";
    return `${m} ${word}`;
  };
  const parts = list.map(part);
  const joined = parts.length === 1 ? parts[0] : `${parts.slice(0, -1).join(", ")} и ${parts[parts.length - 1]}`;
  return `Через ${joined}`;
}

/** 1 звонка, 2 звонков... после «не больше»: родительный падеж. Число берётся из настройки, не зашито. */
export function callsWord(n: number): string {
  return n % 10 === 1 && n % 100 !== 11 ? "звонка" : "звонков";
}

/** Часы, в которые СМС «вы звонили» разрешена: часы приёма входящих (если выключены, то рабочие часы). */
export function missedCallSmsHoursText(settings: { incomingHoursEnabled?: boolean; incomingHoursStart?: string; incomingHoursEnd?: string; workHoursStart?: string; workHoursEnd?: string } | undefined): string {
  const on = settings?.incomingHoursEnabled ?? false;
  const start = on ? settings?.incomingHoursStart : settings?.workHoursStart;
  const end = on ? settings?.incomingHoursEnd : settings?.workHoursEnd;
  if (on && start && end && start === end) return "круглосуточно";
  return start && end ? `с ${start} до ${end}` : "в рабочие часы";
}

export function MissedCallSetting() {
  const { data: settings } = useSettings();
  const updateSettings = useUpdateSettings();
  const smsOn = settings?.missedCallSmsEnabled ?? false;
  const taskOn = settings?.missedCallCallbackTaskEnabled ?? false;
  const redialOn = settings?.missedCallRedialEnabled ?? false;
  const junkOn = settings?.missedCallRedialJunkEnabled ?? false;
  const agentRedialOn = settings?.outboundRedialEnabled ?? false;
  const clientFirstOn = settings?.outboundRedialClientFirst ?? false;
  const agentRedialDailyMax = Math.min(settings?.outboundRedialDailyMax ?? REDIAL_MAX_DIALS, REDIAL_MAX_DIALS);

  return (
    <>
      <SwitchRow
        title="Пропущенный звонок: отправить СМС со ссылкой на WhatsApp"
        on={smsOn}
        hint={
          smsOn
            ? `Если на звонок никто не ответил, звонивший получает одну СМС через 15 минут, и только ${missedCallSmsHoursText(settings)} (часы приёма входящих выше). Если за это время поговорили, перезвонили или человек сам написал, СМС не уходит. Одному номеру не чаще раза в 30 дней; не пишем сотрудникам, номерам компании и тем, кто просил не писать.`
            : "Звонившему, которому не ответили, ничего не уходит."
        }
        onToggle={() => updateSettings.mutate({ missedCallSmsEnabled: !smsOn })}
      />
      {smsOn && (
        <SmsTextField
          value={settings?.missedCallSmsText ?? ""}
          pending={updateSettings.isPending}
          onSave={(text) => updateSettings.mutate({ missedCallSmsText: text })}
        />
      )}
      <SwitchRow
        title="Пропущенный звонок с незнакомого номера: задача «перезвонить»"
        on={taskOn}
        hint={
          taskOn
            ? "Незнакомый номер получает карточку и общую задачу для руководителя. Один номер, одна задача: повторный звонок поднимает её. Задача закрывается сама, когда человек дозвонился, ему перезвонили или он написал в WhatsApp."
            : "По незнакомому пропущенному руководство получает только уведомление, задачи нет."
        }
        onToggle={() => updateSettings.mutate({ missedCallCallbackTaskEnabled: !taskOn })}
      />
      <SwitchRow
        title="Пропущенный звонок: перезвонить самим"
        on={redialOn}
        hint={
          redialOn
            ? `${redialDelaysText(settings?.missedCallRedialDelays)} станция сначала звонит тому, кто принимает звонки (пункт «Кто принимает звонки, когда никто не взял»), и соединяет его с клиентом. Только в рабочие часы. Всего не больше ${REDIAL_MAX_DIALS} наборов, даже если трубку не взял наш сотрудник. Кто оставил сообщение на автоответчике или уже ждёт ответа от агента, не получает перезвон. Если не дозвонились, в карточке остаётся запись «не дозвонились», больше ничего не происходит.`
            : "Пропущенному клиенту никто не перезванивает сам."
        }
        onToggle={() => updateSettings.mutate({ missedCallRedialEnabled: !redialOn })}
      />
      {redialOn && (
        <SwitchRow
          title="Не дозвонились совсем: убрать задачу «перезвонить»"
          on={junkOn}
          hint={
            junkOn
              ? "Если после всех неудачных попыток прошла неделя и клиент не звонил, задача «перезвонить» закрывается сама. Карточка остаётся."
              : "Задача «перезвонить» остаётся, пока её не закроют вручную."
          }
          onToggle={() => updateSettings.mutate({ missedCallRedialJunkEnabled: !junkOn })}
        />
      )}
      <SwitchRow
        title="Клиент не ответил агенту: перезвонить самим"
        on={agentRedialOn}
        hint={
          agentRedialOn
            ? `Если агент позвонил, а клиент не ответил, станция перезванивает сама, только в рабочие часы. Занято: через 5 минут. Не ответил: через 30 минут и 2 часа. Телефон выключен: через 2 часа и утром. Иностранный номер или сеть не пропускает: звонить не будем, агенту подскажем написать в WhatsApp. Всего не больше ${REDIAL_MAX_DIALS} наборов по одному недозвону, даже если трубку не взял агент, и не больше ${agentRedialDailyMax} ${callsWord(agentRedialDailyMax)} одному клиенту в день. Потом не звоним, агенту ставится задача. Вместо «попытка 1 из 3» агент видит «CRM перезвонит сама в 14:30».`
            : "Агент перезванивает клиенту сам: после недозвона ему ставится задача «Перезвонить, клиент не ответил (попытка 1 из 3)»."
        }
        onToggle={() => updateSettings.mutate({ outboundRedialEnabled: !agentRedialOn })}
      />
      {agentRedialOn && (
        <SwitchRow
          title="Сначала позвонить клиенту, потом соединить с агентом (не проверено на живом звонке)"
          on={clientFirstOn}
          hint={
            clientFirstOn
              ? "Звонит голосовой помощник: клиент снял, слышит «соединяю со специалистом», станция 30 секунд звонит агенту на мобильный. Агент снимает и нажимает 1, тогда их соединяем. Не взял или не нажал: помощник говорит клиенту, что специалист перезвонит сам, а агенту ставится задача. Пока на станции не установлен этот порядок соединения, звонит агенту первым, как обычно."
              : "Станция всегда сначала звонит агенту, потом клиенту. Агент слышит гудки впустую, если клиент так и не ответил."
          }
          onToggle={() => updateSettings.mutate({ outboundRedialClientFirst: !clientFirstOn })}
        />
      )}
      {agentRedialOn && <RedialPressOneSetting />}
    </>
  );
}
