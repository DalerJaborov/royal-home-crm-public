import { useState, type ReactNode } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { NARRATION_LISTEN_PER_PERSON_DEFAULT, NARRATION_PROPERTY_TYPES, NARRATION_PROPERTY_TYPE_LABELS, NARRATION_TAJIK_MODELS, narrationPronunciationRuleHeldBack, type NarrationConfig, type NarrationEnding, type NarrationPropertyType, type NarrationSettingsView, type NarrationTemplate } from "@royal-home/shared";
import { api } from "../../lib/api";
import { NarrationMusicLibrary } from "./NarrationMusicLibrary";
import { RoyalSelect } from "../look/shell/RoyalSelect";

/**
 * НАСТРОЙКИ CRM → «ОЗВУЧКА РОЛИКОВ» (14.11.2026, владелец: «всю техническую часть полностью
 * убирать в настройки CRM, в настройках объекта этого вообще не должно быть»).
 *
 * Сюда переехало всё, что раньше раскрывалось кнопкой «Настройки голосов» в карточке объекта:
 * модель ElevenLabs, список голосов и образцы, рубильники (автоозвучка, кто вклеивает голос,
 * проход по очереди монтажа, черновик отчёта собственнику), дневные пределы, шаблоны текста и
 * словарь произношения. Карточка объекта показывает агенту только голос, текст и «Озвучить».
 * Сохраняет директор или администратор (PUT /properties/narration-settings), маркетинг видит.
 */
type Rule = NonNullable<NarrationConfig["pronunciationRules"]>[number];

export function NarrationSettingsPanel() {
  const client = useQueryClient();
  const key = ["narration-settings"];
  const { data, error, isPending } = useQuery({ queryKey: key, queryFn: () => api<NarrationSettingsView>("/properties/narration-settings"), retry: false });
  const [busy, setBusy] = useState(false), [message, setMessage] = useState("");
  const [modelId, setModelId] = useState<string | null>(null), [voicesText, setVoicesText] = useState<string | null>(null);
  const [autoGenerate, setAutoGenerate] = useState<boolean | null>(null), [mixByCrm, setMixByCrm] = useState<boolean | null>(null);
  const [removeOld, setRemoveOld] = useState<boolean | null>(null);
  const [ownMusic, setOwnMusic] = useState<boolean | null>(null);
  const [textOverlay, setTextOverlay] = useState<boolean | null>(null);
  const [voicelessRemix, setVoicelessRemix] = useState<boolean | null>(null);
  const [readyNotice, setReadyNotice] = useState<boolean | null>(null);
  const [liveWords, setLiveWords] = useState<boolean | null>(null);
  const [backfill, setBackfill] = useState<boolean | null>(null), [monthlyPreview, setMonthlyPreview] = useState<boolean | null>(null), [freeEnabled, setFreeEnabled] = useState<boolean | null>(null), [freeAd, setFreeAd] = useState<boolean | null>(null), [freeOffer, setFreeOffer] = useState<boolean | null>(null), [freeStepper, setFreeStepper] = useState<boolean | null>(null), [freeAuto, setFreeAuto] = useState<boolean | null>(null), [voiceClone, setVoiceClone] = useState<boolean | null>(null), [langAuto, setLangAuto] = useState<boolean | null>(null);
  const [limitsText, setLimitsText] = useState<{ chars?: string; gens?: string; pause?: string; freePerson?: string; freeMax?: string; freeShare?: string; gap?: string; listenPerson?: string }>({});
  const [templatesDraft, setTemplatesDraft] = useState<NarrationTemplate[] | null>(null), [endingsDraft, setEndingsDraft] = useState<NarrationEnding[] | null>(null);
  const [rulesDraft, setRulesDraft] = useState<Rule[] | null>(null);

  async function run(action: () => Promise<void>) {
    setBusy(true); setMessage("");
    try { await action(); await client.invalidateQueries({ queryKey: key }); await client.invalidateQueries({ queryKey: ["narration-options"] }); }
    catch (err) { setMessage(err instanceof Error ? err.message : "Действие не выполнено"); }
    finally { setBusy(false); }
  }

  if (isPending) return <p className="text-sm" aria-busy="true">Загружаем настройки озвучки…</p>;
  if (error || !data) return <p className="text-sm" role="status">Настройки озвучки недоступны: {error instanceof Error ? error.message : "не удалось загрузить"}</p>;
  const config = data.config;
  const readOnly = !data.canConfigure;
  const model = modelId ?? config.modelId;
  const templates = templatesDraft ?? config.templates ?? [];
  const endings = endingsDraft ?? config.endings ?? [];
  const rules = rulesDraft ?? config.pronunciationRules ?? [];

  return (
    <div className="space-y-4">
      {readOnly && <p className="rounded-lg bg-[var(--soft)] p-3 text-sm" role="status">Менять настройки озвучки может директор или администратор.</p>}
      <p className="text-sm">
        Ключ ElevenLabs: <b>{data.apiKeyConfigured ? "настроен" : "не настроен"}</b> · модель: <b>{config.modelId ? "выбрана" : "не выбрана"}</b> · голосов: <b>{config.voices.length}</b>
        {" · "}автоозвучка: <b>{data.autoGenerate ? (data.apiKeyConfigured ? "работает" : "включена, ждёт ключ") : "выключена"}</b>
      </p>
      {data.quotaExceeded && <p className="rounded-lg bg-[var(--warn-bg)] p-3 text-sm" role="status">Кредиты ElevenLabs закончились. Озвучки ждут пополнения, проверка раз в час; агентам ничего не отправляется.</p>}
      <p className="text-sm text-[var(--muted)]">Сегодня потрачено: {data.budget.usedChars} из {data.budget.dailyChars} символов, {data.budget.usedGenerations} из {data.budget.dailyGenerations} озвучек.</p>

      <fieldset className="space-y-2" disabled={readOnly || busy}>
        <legend className="text-sm font-semibold">Модель и голоса</legend>
        <label className="block text-sm">Модель озвучки
          <RoyalSelect label="Модель озвучки" className="ry-picker-field" value={model} onChange={(v) => setModelId(v)}>
            {!model && <option value="">Выберите модель</option>}
            {NARRATION_TAJIK_MODELS.map((m) => <option key={m.id} value={m.id}>{m.label}</option>)}
            {model && !NARRATION_TAJIK_MODELS.some((m) => m.id === model) && <option value={model}>{model} (без таджикского)</option>}
          </RoyalSelect>
        </label>
        <label className="block text-sm">Голоса: одна строка «ID | название | м или ж»
          <textarea className="mt-1 min-h-24 w-full rounded border p-2 font-mono text-sm" value={voicesText ?? voiceLines(config)} onChange={(e) => setVoicesText(e.target.value)} />
        </label>
        <div className="flex flex-wrap items-center gap-2">
          <button type="button" className="pill sm" disabled={readOnly || busy || !data.configured} onClick={() => void run(async () => {
            const result = await api<{ message: string }>("/properties/narration-voice-samples/prepare", { method: "POST", body: { confirmed: true }, timeoutMs: 150_000 });
            setMessage(result.message);
          })}>Подготовить образцы голосов</button>
          <span className="text-sm text-[var(--muted)]">Одна фраза каждым голосом, платно один раз. Готово образцов: {data.samplesReady}. По ним агенты выбирают голос на слух.</span>
        </div>
      </fieldset>

      <fieldset className="space-y-2" disabled={readOnly || busy}>
        <legend className="text-sm font-semibold">Как работает</legend>
        <Check checked={autoGenerate ?? !!config.autoGenerate} onChange={setAutoGenerate}>Автоозвучка: аудио готовится само после создания объекта и после правки его данных, агент слушает и одобряет</Check>
        <Check checked={mixByCrm ?? config.mixByCrm === true} onChange={setMixByCrm}>Голос на ролик кладём мы: монтажёр присылает только ролик без голоса. Выключено: монтажёр вклеивает озвучку сам</Check>
        <Check checked={removeOld ?? config.removeOldPostsOnNarration !== false} onChange={setRemoveOld}>Снимать старые посты при новой озвучке: вышел новый ролик, старый в той же сети CRM снимает сама. Выключено: старые посты остаются рядом с новыми</Check>
        <Check checked={textOverlay ?? config.textOverlay === true} onChange={setTextOverlay}>Цену и субтитры на ролике рисует CRM: при перемонтаже CRM сама кладёт плашку с ценой из карточки и субтитры по тексту озвучки</Check>
        <Check checked={liveWords ?? config.liveWords === true} onChange={setLiveWords}>Живые слова в текстах озвучки: {"{объект}"}, {"{сколько_комнат}"}, {"{метраж}"}, участок дома в {"{сотки}"}. Выключено: эти слова молчат и озвучка звучит как раньше</Check>
        <Check checked={backfill ?? config.backfillMontageQueue === true} onChange={setBackfill}>Озвучка к роликам, которые уже в монтаже: готовить по шаблону и голосу по умолчанию, одобряет владелец</Check>
        <Check checked={monthlyPreview ?? !!config.ownerReportPreviewEnabled} onChange={setMonthlyPreview}>Готовить черновик каждого месяца для уже согласованных отчётов собственнику. SMS не отправлять</Check>
      </fieldset>

      <NarrationMusicLibrary enabled={ownMusic ?? config.ownMusicRemix === true} onEnabledChange={setOwnMusic} disabled={readOnly || busy} />
      <fieldset disabled={readOnly || busy}>
        <Check checked={voicelessRemix ?? config.voicelessRemix !== false} onChange={setVoicelessRemix}>Перевыпускать по просьбе и ролики без нашей озвучки: агент одобрил озвучку, и CRM берёт картинку ролика, музыку отсюда и новый голос. Сами старые ролики не трогаем. Работает вместе с «Своей музыкой»</Check>
      <Check checked={readyNotice ?? config.readyNotice !== false} onChange={setReadyNotice}>Писать сотруднику в Telegram «озвучка готова», когда она одобрилась сама. Если на картинке вышедшего ролика старая цена и он с новым голосом не выйдет, в сообщении будет кнопка «Перемонтаж»</Check>
      </fieldset>

      <fieldset className="space-y-2" disabled={readOnly || busy}>
        <legend className="text-sm font-semibold">Пределы расхода</legend>
        <p className="text-sm text-[var(--muted)]">Сверх дневного предела озвучка роликов не останавливается: руководству приходит одно уведомление в сутки. Предел 0 выключает озвучку совсем.</p>
        <div className="grid gap-2 sm:grid-cols-3">
          <label className="block text-sm">Символов в сутки<input inputMode="numeric" className="mt-1 w-full rounded border p-2" value={limitsText.chars ?? String(config.dailyCharLimit ?? 20000)} onChange={(e) => setLimitsText({ ...limitsText, chars: e.target.value })} /></label>
          <label className="block text-sm">Озвучек в сутки<input inputMode="numeric" className="mt-1 w-full rounded border p-2" value={limitsText.gens ?? String(config.dailyGenerationLimit ?? 40)} onChange={(e) => setLimitsText({ ...limitsText, gens: e.target.value })} /></label>
          <label className="block text-sm">Промежуток между роликами после новой озвучки, мин<input inputMode="numeric" className="mt-1 w-full rounded border p-2" value={limitsText.gap ?? String(config.narrationPublishGapMin ?? 15)} onChange={(e) => setLimitsText({ ...limitsText, gap: e.target.value })} /></label>
          <label className="block text-sm">Прослушиваний в мастере на человека в сутки<input inputMode="numeric" className="mt-1 w-full rounded border p-2" value={limitsText.listenPerson ?? String(config.narrationListenPerPersonDaily ?? NARRATION_LISTEN_PER_PERSON_DEFAULT)} onChange={(e) => setLimitsText({ ...limitsText, listenPerson: e.target.value })} /></label>
          <label className="block text-sm">Пауза после правки, мин<input inputMode="numeric" className="mt-1 w-full rounded border p-2" value={limitsText.pause ?? String(config.debounceMinutes ?? 3)} onChange={(e) => setLimitsText({ ...limitsText, pause: e.target.value })} /></label>
        </div>
      </fieldset>

      <fieldset className="space-y-2" disabled={readOnly || busy}>
        <legend className="text-sm font-semibold">Озвучка текста в помощнике</legend>
        <Check checked={freeEnabled ?? config.freeNarrationEnabled !== false} onChange={setFreeEnabled}>Сотрудники могут прислать Шабнам любой текст, выбрать голос и получить аудиофайл. Читается слово в слово</Check>
        <Check checked={freeAd ?? config.freeNarrationAdText !== false} onChange={setFreeAd}>Шабнам может написать рекламный текст из присланных фактов (без выдумок), показать его и после «Озвучить» озвучить</Check>
        <Check checked={freeAuto ?? config.freeNarrationAutoVoice !== false} onChange={setFreeAuto}>На «озвучь» Шабнам сразу присылает готовую озвучку последним выбранным голосом; выбрать другой голос можно кнопкой под результатом</Check>
        <Check checked={freeStepper ?? config.freeNarrationVoiceStepper !== false} onChange={setFreeStepper}>Шабнам даёт выбрать голос по одному: образец, кнопки «Выбрать», «Назад», «Дальше», «Муж.», «Жен.», «Все»</Check>
        <Check checked={freeOffer ?? config.freeNarrationOfferButton === true} onChange={setFreeOffer}>Под длинным присланным текстом Шабнам предлагает кнопку «Озвучить этот текст»</Check>
        <Check checked={voiceClone ?? config.voiceCloneEnabled === true} onChange={setVoiceClone}>Сотрудник может записать свой голос (30–60 с, с его согласием), и Шабнам озвучивает им только его озвучки. Голос удаляется по просьбе, при отключении сотрудника и через 30 дней без использования</Check>
        <Check checked={langAuto ?? config.shabnamLangAuto !== false} onChange={setLangAuto}>Шабнам отвечает и присылает карточки на языке последнего сообщения человека (русский или таджикский)</Check>
        <div className="grid gap-2 sm:grid-cols-3">
          <label className="block text-sm">Озвучек на человека в сутки (0 = без ограничения)<input inputMode="numeric" className="mt-1 w-full rounded border p-2" value={limitsText.freePerson ?? String(config.freeNarrationPerPersonDaily ?? 0)} onChange={(e) => setLimitsText({ ...limitsText, freePerson: e.target.value })} /></label>
          <label className="block text-sm">Символов в одном тексте<input inputMode="numeric" className="mt-1 w-full rounded border p-2" value={limitsText.freeMax ?? String(config.freeNarrationMaxChars ?? 5000)} onChange={(e) => setLimitsText({ ...limitsText, freeMax: e.target.value })} /></label>
          <label className="block text-sm">Доля от дневного предела, %<input inputMode="numeric" className="mt-1 w-full rounded border p-2" value={limitsText.freeShare ?? String(config.freeNarrationBudgetPercent ?? 100)} onChange={(e) => setLimitsText({ ...limitsText, freeShare: e.target.value })} /></label>
        </div>
        <p className="text-sm text-[var(--muted)]">Доля нужна, чтобы чужие тексты не съели озвучку роликов: больше этой части дневного предела на них не тратится.</p>
      </fieldset>

      <fieldset className="space-y-2" disabled={readOnly || busy}>
        <legend className="text-sm font-semibold">Шаблоны текста</legend>
        <p className="text-sm text-[var(--muted)]">
          Агент выбирает голос, и текст ставится сам: случайный шаблон этого языка, подходящий типу объекта, и случайная концовка. Новый объект
          не получает тот же шаблон и ту же концовку, что прошлый. У агента есть кнопка «Другой вариант», а выбранный им шаблон остаётся.
          Тип «ничего не отмечено» значит: подходит любому объекту. «Только вручную»: шаблон сам не выбирается и концовку не получает, его берут руками.
          {/* Новые слова — только при включённых «Живых словах» (ревью #363): выключены — они молчат, сервер не примет их вне скобок. */}
          {(liveWords ?? config.liveWords === true) ? <>
            Слова в фигурных скобках подставляются из объекта: {"{объект} {вид} {комнаты} {сколько_комнат} {площадь} {метраж} {сотки} {этаж} {этаж_пор} {район} {цена}"}. Этаж говорим без этажности дома («ошёнаи сенздаҳум», «тринадцатый этаж»): {"{этажей}"}, {"{этажность}"} и {"{этажность_род}"} в озвучке не звучат, в новых текстах их писать нельзя.
            {" {объект}"}: что продаётся — «хонаи чорҳуҷрагӣ», «ҳавлӣ», «қитъаи замин» / «четырёхкомнатная квартира», «частный дом»; ставьте его подлежащим: {"«Дар ноҳияи {район} {объект} фурӯхта мешавад»"}.
            {" {сколько_комнат}"}: «шаш ҳуҷра» / «шесть комнат». {"{метраж}"}: площадь вместе с «метри мураббаъ» / «квадратных метров».
            {" {сотки}"}: участок в сотках (у дома — участок дома; половина — «ва ним», другая дробь — в метрах), у квартиры пусто. Квадратные скобки: «если есть».
          </> : <>
            Слова в фигурных скобках подставляются из объекта: {"{вид} {комнаты} {площадь} {сотки} {этаж} {этаж_пор} {район} {цена}"}. Этаж говорим без этажности дома («ошёнаи сенздаҳум», «тринадцатый этаж»): {"{этажей}"} в озвучке не звучит, в новых текстах его писать нельзя. {"{сотки}"}: площадь участка в сотках (дробная — в метрах), у других объектов пусто. Квадратные скобки: «если есть».
          </>}
          Цифры в тексте писать нельзя ни по-таджикски, ни по-русски (числа только словами), «Директ» пишем по-русски, слово «брон» нельзя.
        </p>
        {templates.map((t, i) => <details key={t.id} className="space-y-1 rounded border p-2"><summary className="cursor-pointer text-sm font-medium">{t.name}{t.manualOnly ? " (вручную)" : ""} · {t.lang === "tg" ? "тоҷикӣ" : "рус."}</summary>
          <div className="flex flex-wrap gap-2">
            <input aria-label="Название шаблона" className="min-w-0 flex-1 basis-full rounded border p-2 text-sm sm:basis-0" value={t.name} onChange={(e) => setTemplatesDraft(templates.map((x, j) => j === i ? { ...x, name: e.target.value } : x))} />
            <RoyalSelect label="Язык шаблона" className="ry-picker-field" value={t.lang} onChange={(v) => setTemplatesDraft(templates.map((x, j) => j === i ? { ...x, lang: v as "tg" | "ru" } : x))}>
              <option value="tg">по-таджикски</option><option value="ru">по-русски</option>
            </RoyalSelect>
            <button type="button" className="pill sm" onClick={() => setTemplatesDraft(templates.filter((_, j) => j !== i))}>Убрать</button>
          </div>
          <TypeChecks label="Подходит для" value={t.propertyTypes} onChange={(next) => setTemplatesDraft(templates.map((x, j) => j === i ? { ...x, propertyTypes: next } : x))} />
          <Check checked={t.manualOnly === true} onChange={(next) => setTemplatesDraft(templates.map((x, j) => j === i ? { ...x, manualOnly: next || undefined } : x))}>Только вручную</Check>
          <textarea aria-label="Текст шаблона" rows={4} className="w-full rounded border p-2 text-sm" value={t.text} onChange={(e) => setTemplatesDraft(templates.map((x, j) => j === i ? { ...x, text: e.target.value } : x))} />
        </details>)}
        <button type="button" className="pill sm" onClick={() => setTemplatesDraft([...templates, { id: `t-${Date.now().toString(36)}`, name: "Новый шаблон", lang: "tg", text: "{вид} барои фурӯш. Масоҳаташ {площадь} метри мураббаъ." }])}>Добавить шаблон</button>
      </fieldset>

      <fieldset className="space-y-2" disabled={readOnly || busy}>
        <legend className="text-sm font-semibold">Концовки</legend>
        <p className="text-sm text-[var(--muted)]">
          Призыв в конце ролика: после основной части шаблона ставится одна случайная концовка нужного языка и типа объекта, не равная прошлой.
          Те же правила текста, что у шаблонов.
        </p>
        {endings.map((e, i) => <details key={e.id} className="space-y-1 rounded border p-2"><summary className="cursor-pointer text-sm font-medium">{e.text.slice(0, 50)}…</summary>
          <div className="flex flex-wrap gap-2">
            <RoyalSelect label="Язык концовки" className="ry-picker-field" value={e.lang} onChange={(v) => setEndingsDraft(endings.map((x, j) => j === i ? { ...x, lang: v as "tg" | "ru" } : x))}>
              <option value="tg">по-таджикски</option><option value="ru">по-русски</option>
            </RoyalSelect>
            <button type="button" className="pill sm" onClick={() => setEndingsDraft(endings.filter((_, j) => j !== i))}>Убрать</button>
          </div>
          <TypeChecks label="Подходит для" value={e.propertyTypes} onChange={(next) => setEndingsDraft(endings.map((x, j) => j === i ? { ...x, propertyTypes: next } : x))} />
          <textarea aria-label="Текст концовки" rows={3} className="w-full rounded border p-2 text-sm" value={e.text} onChange={(ev) => setEndingsDraft(endings.map((x, j) => j === i ? { ...x, text: ev.target.value } : x))} />
        </details>)}
        <button type="button" className="pill sm" onClick={() => setEndingsDraft([...endings, { id: `e-${Date.now().toString(36)}`, lang: "tg", text: "Ба мо дар Директ нависед ё занг занед." }])}>Добавить концовку</button>
      </fieldset>

      <fieldset className="space-y-2" disabled={readOnly || busy}>
        <legend className="text-sm font-semibold">Словарь произношения</legend>
        <p className="text-sm text-[var(--muted)]">Слово и как его читать. Сохраните, и CRM сама обновит словарь в ElevenLabs. Пометка «проверить носителем»: чтение собрано по правилам и на слух ещё не проверено. Такое чтение в озвучку не идёт, пока носитель не проверит и вы не снимете пометку.</p>
        {rules.map((r, i) => <div key={i} className="flex flex-wrap items-center gap-2 rounded border p-2">
          <input aria-label="Слово" className="min-w-0 flex-1 rounded border p-2 text-sm" value={r.word} onChange={(e) => setRulesDraft(rules.map((x, j) => j === i ? { ...x, word: e.target.value } : x))} />
          <input aria-label="Как читать" placeholder="как читать" className="min-w-0 flex-1 rounded border p-2 text-sm" value={r.alias ?? ""} onChange={(e) => setRulesDraft(rules.map((x, j) => j === i ? { ...x, alias: e.target.value || undefined } : x))} />
          <input aria-label="Звуки IPA" placeholder="IPA, по желанию" className="min-w-0 flex-1 rounded border p-2 text-sm" value={r.phoneme ?? ""} onChange={(e) => setRulesDraft(rules.map((x, j) => j === i ? { ...x, phoneme: e.target.value || undefined } : x))} />
          {r.needsNative && <button type="button" className="chip" title="Нажмите, когда носитель проверил" onClick={() => setRulesDraft(rules.map((x, j) => j === i ? { ...x, needsNative: undefined } : x))}>проверить носителем</button>}
          <button type="button" className="pill sm" onClick={() => setRulesDraft(rules.filter((_, j) => j !== i))}>Убрать</button>
          {narrationPronunciationRuleHeldBack(r) && <p className="basis-full text-sm text-[var(--muted)]">Это чтение пока не применяется: слово озвучивается как обычно. Когда носитель проверит его на слух, нажмите на метку «проверить носителем».</p>}
        </div>)}
        <button type="button" className="pill sm" onClick={() => setRulesDraft([...rules, { word: "", alias: "" }])}>Добавить слово</button>
      </fieldset>

      {!readOnly && <button className="pill" type="button" disabled={busy} onClick={() => void run(async () => {
        // Настройки синтеза у голоса (12.11.2026) строкой не редактируются: переносим их по id.
        const voices = parseVoiceLines(voicesText ?? voiceLines(config)).map((v) => {
          const settings = config.voices.find((old) => old.id === v.id)?.settings;
          return settings ? { ...v, settings } : v;
        });
        const number = (text: string | undefined, fallback: number | undefined) => text === undefined ? fallback : Math.max(0, Math.round(Number(text) || 0));
        const patch: Partial<NarrationConfig> = { modelId: model, voices, ownerReportPreviewEnabled: monthlyPreview ?? !!config.ownerReportPreviewEnabled,
          autoGenerate: autoGenerate ?? !!config.autoGenerate, mixByCrm: mixByCrm ?? config.mixByCrm === true, backfillMontageQueue: backfill ?? config.backfillMontageQueue === true, removeOldPostsOnNarration: removeOld ?? config.removeOldPostsOnNarration !== false,
          narrationPublishGapMin: Math.min(180, Math.max(5, number(limitsText.gap, config.narrationPublishGapMin ?? 15) ?? 15)), ownMusicRemix: ownMusic ?? config.ownMusicRemix === true, textOverlay: textOverlay ?? config.textOverlay === true, voicelessRemix: voicelessRemix ?? config.voicelessRemix !== false, readyNotice: readyNotice ?? config.readyNotice !== false, liveWords: liveWords ?? config.liveWords === true,
          ...(rulesDraft ? { pronunciationRules: rulesDraft.filter((r) => r.word.trim() && (r.alias?.trim() || r.phoneme?.trim())) } : {}),
          dailyCharLimit: number(limitsText.chars, config.dailyCharLimit), dailyGenerationLimit: number(limitsText.gens, config.dailyGenerationLimit),
          debounceMinutes: number(limitsText.pause, config.debounceMinutes),
          narrationListenPerPersonDaily: Math.min(1000, Math.max(1, number(limitsText.listenPerson, config.narrationListenPerPersonDaily ?? NARRATION_LISTEN_PER_PERSON_DEFAULT) ?? NARRATION_LISTEN_PER_PERSON_DEFAULT)),
          freeNarrationEnabled: freeEnabled ?? config.freeNarrationEnabled !== false,
          freeNarrationAdText: freeAd ?? config.freeNarrationAdText !== false,
          freeNarrationVoiceStepper: freeStepper ?? config.freeNarrationVoiceStepper !== false,
          freeNarrationAutoVoice: freeAuto ?? config.freeNarrationAutoVoice !== false,
          freeNarrationOfferButton: freeOffer ?? config.freeNarrationOfferButton === true,
          voiceCloneEnabled: voiceClone ?? config.voiceCloneEnabled === true,
          shabnamLangAuto: langAuto ?? config.shabnamLangAuto !== false,
          freeNarrationPerPersonDaily: Math.min(100, Math.max(0, number(limitsText.freePerson, config.freeNarrationPerPersonDaily ?? 0) ?? 0)),
          freeNarrationMaxChars: Math.min(5000, Math.max(50, number(limitsText.freeMax, config.freeNarrationMaxChars ?? 5000) ?? 5000)),
          freeNarrationBudgetPercent: Math.min(100, Math.max(1, number(limitsText.freeShare, config.freeNarrationBudgetPercent ?? 100) ?? 100)),
          ...(templatesDraft ? { templates: templatesDraft } : {}), ...(endingsDraft ? { endings: endingsDraft } : {}) };
        const saved = await api<{ message?: string }>("/properties/narration-settings", { method: "PUT", body: patch });
        setRulesDraft(null); setTemplatesDraft(null); setEndingsDraft(null); setVoicesText(null); setLimitsText({}); setFreeEnabled(null); setFreeAd(null); setFreeOffer(null); setFreeStepper(null); setFreeAuto(null); setVoiceClone(null); setLangAuto(null);
        setMessage(saved.message ?? "Настройки озвучки сохранены.");
      })}>Сохранить настройки озвучки</button>}
      {message && <p className="text-sm" role="status">{message}</p>}
    </div>
  );
}

function Check({ checked, onChange, children }: { checked: boolean; onChange: (next: boolean) => void; children: ReactNode }) {
  return <label className="flex items-start gap-2 text-sm"><input type="checkbox" className="mt-0.5 h-6 w-6 shrink-0" checked={checked} onChange={(e) => onChange(e.target.checked)} /><span>{children}</span></label>;
}

/** Галочки типов объекта у шаблона или концовки; пусто = подходит всем. */
function TypeChecks({ label, value, onChange }: { label: string; value: NarrationPropertyType[] | undefined; onChange: (next: NarrationPropertyType[] | undefined) => void }) {
  const chosen = value ?? [];
  return <div className="flex flex-wrap items-center gap-x-4 gap-y-1 text-sm" role="group" aria-label={label}>
    <span className="text-[var(--muted)]">{label}:</span>
    {NARRATION_PROPERTY_TYPES.map((type) => <label key={type} className="flex items-center gap-1.5">
      <input type="checkbox" className="h-6 w-6" checked={chosen.includes(type)}
        onChange={(e) => { const next = NARRATION_PROPERTY_TYPES.filter((x) => (x === type ? e.target.checked : chosen.includes(x))); onChange(next.length ? next : undefined); }} />
      {NARRATION_PROPERTY_TYPE_LABELS[type]}
    </label>)}
    {!chosen.length && <span className="text-[var(--muted)]">(любой объект)</span>}
  </div>;
}

function voiceLines(config: NarrationConfig): string {
  return config.voices.map((v) => [v.id, v.name, v.gender === "male" ? "м" : v.gender === "female" ? "ж" : ""].filter(Boolean).join(" | ")).join("\n");
}
/** «ID | название | м/ж» в голоса настроек. Пол необязателен. */
export function parseVoiceLines(text: string): NarrationConfig["voices"] {
  return text.split("\n").filter((line) => line.trim()).map((line) => {
    const parts = line.split("|").map((part) => part.trim());
    const last = parts.length > 2 ? parts[parts.length - 1].toLowerCase() : "";
    const gender = last === "м" || last === "муж" ? "male" as const : last === "ж" || last === "жен" ? "female" as const : undefined;
    const name = (gender ? parts.slice(1, -1) : parts.slice(1)).join(" | ");
    return { id: parts[0], name, ...(gender ? { gender } : {}) };
  });
}
