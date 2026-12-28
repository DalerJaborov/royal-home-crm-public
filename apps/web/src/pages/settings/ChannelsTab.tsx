import { RuTimeField } from "../../components/look/fields/RuFields";
import { useEffect, useRef, useState } from "react";
import { GEMINI_VOICES, TELEPHONY_OPTIONS, voiceGenderLabel } from "@royal-home/shared";
import { api } from "../../lib/api";
import { dushanbeDate, dushanbeDayKey, dushanbeTime, dushanbeTodayKey } from "../../lib/date";
import { MessengerAccounts } from "./MessengerAccounts";
import { SocialVideoSafetySection } from "./SocialVideoSafetySection";
import { CompanyKeyScopesCheck, MetaEternalKeys } from "./MetaEternalKeys";
import { MetaConnectWizard } from "./MetaConnectWizard";
import { useSearchParams } from "react-router-dom";
import {
  AtSign,
  CalendarClock,
  Clapperboard,
  Megaphone,
  MessageSquare,
  Mic,
  Music2,
  PhoneCall,
  PhoneIncoming,
  Send,
  Server,
  Volume2,
  Youtube,
} from "lucide-react";
import {
  useSettings,
  useUpdateSettings,
  useTestAsteriskConnection,
  useTestInstagramInsights,
  useTestAsteriskAmi,
  useTelephonyAudioStatus,
  useStationTraffic,
  useRotateMetaCatalogFeedKey,
} from "../../hooks/useSettings";
import { useMetaCatalogFeedStatus } from "../../hooks/useMarketing";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { SwitchRow } from "../../components/Switch";
import { SettingsSection, SettingsGroupLabel } from "../../components/settings/SettingsSection";
import { pcmBase64ToWavUrl } from "../../lib/pcmToWav";
import { SecretKeyEditor } from "../../components/SecretKeyEditor";
import { useAgents } from "../../hooks/useAgents";
import { useCan } from "../../lib/permissions";
import { useConnectAds, useDisconnectAds } from "../../hooks/useAds";

import { useConnectTikTok, useDisconnectTikTok, useTikTokCreatorInfo } from "../../hooks/useTikTok";
import { useConnectThreads, useDisconnectThreads, useThreadsAccountActions, useThreadsAccounts, useThreadsProfile } from "../../hooks/useThreads";
import { ConfirmDialog } from "../../components/ConfirmDialog";
import { consultantInboundState, CONSULTANT_BLOCKED_NOTE, CONSULTANT_OVERRIDES_NOTE } from "../../lib/consultantInbound";

/**
 * Вкладка «Каналы связи» — через что CRM разговаривает с клиентами и отвечает
 * ли на сообщения бот.
 *
 * Раньше оба рубильника жили внутри карточки «ИИ (Anthropic API)». Логика была
 * техническая — «это же про бота», — а искали их как «где включить Instagram»,
 * то есть по каналу, а не по модели. Ключи ИИ остались в своей вкладке: они про
 * то, чем бот думает, а не про то, куда он пишет.
 *
 * Разметка — эталон темы «Royal Home 2026» (screens/settings.html, раздел
 * «Каналы связи», и screens/settings-bot.html — идиома длинной вкладки):
 * подписи групп `.grp-lab`, разделы-складки `.acc` (SettingsSection), внутри
 * строки `.mod` с тумблером `.tgl`, ключи — строки `.key-row` с маской `.msk`,
 * поля — `.fld` с подписью `.lab`, развилки — капсулы `.seg`, пояснения и
 * предупреждения — тихие строки `.quiet`, без карточек-уведомлений.
 *
 * Порядок разделов и состав настроек не менялись: длинное полотно разложено по
 * складкам, каждая настройка осталась на своём месте внутри своей темы.
 */
/** Как называть каналы Meta в интерфейсе — коды приходят с сервера как есть. */
const CHANNEL_NAMES: Record<string, string> = {
  WHATSAPP: "WhatsApp",
  INSTAGRAM: "Instagram",
  FACEBOOK: "Messenger",
};

import { OpenAiCoversSection } from "./OpenAiCoversSection";
import { MissedCallSetting } from "./MissedCallSetting";
import { NarrationSettingsPanel } from "../../components/settings/NarrationSettingsPanel";
import { ReelsAutoBoostSection } from "./ReelsAutoBoostSection";
import { PriceChangeSyncSection } from "./PriceChangeSyncSection";
import { RoyalSelect } from "../../components/look/shell/RoyalSelect";

/** Подключать и отключать каналы компании может только директор (замок прав 16.11.2026): остальным кнопки не показываем. */
const hideUnlessDirector = (allowed: boolean) => (allowed ? undefined : { display: "none" as const });

export function ChannelsTab({ area }: { area?: "messengers" | "publishing" | "advertising" | "phone" } = {}) {
  const canChannels = useCan()("finance.manage");
  const { data: settings } = useSettings();
  const updateSettings = useUpdateSettings();
  // silent: SecretKeyEditor ниже сам показывает «Ключ сохранён»/ошибку под полем —
  // отдельный инстанс хука, чтобы общий тост остался у тумблеров и обычных полей рядом.
  const updateSecretKey = useUpdateSettings({ silent: true });
  const [searchParams, setSearchParams] = useSearchParams();
  const readyChannels = settings?.metaChannelsConfigured ?? [];

  const botEnabled = settings?.botEnabled ?? true;
  const metaEnabled = settings?.metaEnabled ?? false;
  const metaConfigured = settings?.metaConfigured ?? false;
  const metaAdsEnabled = settings?.metaAdsEnabled ?? false;
  const connectAds = useConnectAds();
  const disconnectAds = useDisconnectAds();
  /** Facebook вернул человека сюда с результатом — показываем его словами. */
  const adsResult = searchParams.get("ads");
  const adsNotice =
    adsResult === "connected"
      ? { tone: "ok" as const, text: "Кабинет подключён — маркер получен и сохранён." }
      : adsResult === "cancelled"
        ? { tone: "ok" as const, text: "Подключение отменено — в Facebook не подтвердили доступ." }
        : adsResult === "error"
          ? { tone: "error" as const, text: searchParams.get("message") || "Не удалось подключить кабинет." }
          : null;
  const adsSyncedAt = settings?.metaAdsSyncedAt
    ? new Date(settings.metaAdsSyncedAt).toLocaleString("ru-RU", { timeZone: "Asia/Dushanbe", day: "numeric", month: "short", hour: "2-digit", minute: "2-digit" })
    : null;

  return (
    <>
      {/* Обложки (28.09.2026): переключатель «наш шаблон | ChatGPT»; при шаблоне
          раздел сам показывает список шаблонов (CoverTemplatesSection). */}
      {(!area || area === "publishing") && <OpenAiCoversSection templateHeading={area ? "Шаблоны обложек" : undefined} />}
      {/* 14.11.2026, владелец: техника озвучки — только здесь, в карточке объекта агент видит голос и текст. */}
      {(!area || area === "publishing") && (
        <SettingsSection icon={Mic} title="Озвучка роликов" badge="ElevenLabs">
          <NarrationSettingsPanel />
        </SettingsSection>
      )}
      {(!area || area === "messengers") && <>
      <SettingsGroupLabel>Мессенджеры</SettingsGroupLabel>

      <SettingsSection
        icon={MessageSquare}
        title="WhatsApp, Instagram и Messenger через Meta"
        badge={
          metaEnabled
            ? readyChannels.length > 0
              ? `работают: ${readyChannels.map((c) => CHANNEL_NAMES[c]).join(", ")}`
              : "включено"
            : "выключено"
        }
        defaultOpen
      >
        {/* Рубильник бота переехал во вкладку «Бот» — вместе с промтом, паузами и
            напоминаниями. Здесь остались каналы: через что CRM разговаривает с
            клиентами и какими ключами. Две копии одного тумблера в разных вкладках
            сбивают с толку сильнее, чем один переход по ссылке. */}
        <div className="quiet">
          <span className={botEnabled ? "dot ok" : "dot warn"} />
          <span className="txt">
            {botEnabled ? "Бот сейчас включён" : "Бот сейчас выключен — сообщения копятся, ответов нет"}. Рубильник
            бота, его промт и напоминания — во вкладке «Помощник».
          </span>
          <button className="lnk" type="button" onClick={() => setSearchParams({ tab: "bot" }, { replace: true })}>
            Открыть
          </button>
        </div>

        <SwitchRow
          title="Отвечать через Meta"
          on={metaEnabled}
          onToggle={() => updateSettings.mutate({ metaEnabled: !metaEnabled })}
          hint={
            metaEnabled
              ? readyChannels.length > 0
                ? `Работают: ${readyChannels.map((c) => CHANNEL_NAMES[c]).join(", ")}.`
                : "Сообщения приходят в «Сообщения» напрямую, без посредника."
              : "Переписки не приходят и не уходят. Включать после того, как вебхук подтверждён в панели Meta и подключён хотя бы один канал."
          }
          warning={
            metaEnabled && !metaConfigured
              ? "Заполнены не все ключи ниже: нужны секрет приложения, проверочная строка и хотя бы один канал — WhatsApp (маркер вместе с номером), Instagram (аккаунт в списке или маркер) или Страница Facebook (маркер вместе с её идентификатором)."
              : null
          }
        />

        {/* Вебхук WhatsApp замолчал (15.11.2026, lib/whatsappWebhookWatch.ts): входящие WhatsApp
            приходят только вебхуком, сверить их не с чем — следим за потоком целиком. */}
        <SwitchRow
          title="Следить, что WhatsApp не замолчал"
          on={settings?.whatsappWebhookWatchEnabled ?? true}
          onToggle={() => updateSettings.mutate({ whatsappWebhookWatchEnabled: !(settings?.whatsappWebhookWatchEnabled ?? true) })}
          hint={
            settings?.whatsappWebhookWatchEnabled ?? true
              ? "Если в рабочие часы входящих в WhatsApp нет дольше обычного, руководство получает тревогу с причиной: номер отключён, подписка слетела или вебхук не доходит."
              : "Не следим: если Meta перестанет присылать сообщения WhatsApp, это заметят только по жалобам клиентов."
          }
        />

        {/* Ключи Meta — здесь же, рядом с рубильником. Раньше их надо было вписывать
            в файл на сервере по SSH: для владельца это непроходимый шаг, а ключи
            Claude и Gemini давно вводятся прямо в CRM — теперь и эти так же. */}
        <div className="grp-lab">Ключи Meta</div>
        <div className="quiet">
          <span className="dot crit" />
          <span className="txt">
            Берутся в панели Meta for Developers. Хранятся в базе зашифрованными и наружу больше не показываются,
            только последние символы.
          </span>
        </div>

        <SecretKeyEditor
          title="Секрет приложения"
          description="Настройки приложения → Основное → «Секрет приложения». Им Meta подписывает каждое входящее сообщение — без него мы не отличим настоящий вебхук от подделки."
          placeholder="Секрет приложения из панели Meta"
          configured={settings ? !!settings.metaAppSecretMasked : undefined}
          masked={settings?.metaAppSecretMasked}
          source={settings?.metaAppSecretSource}
          onSave={(v) => updateSecretKey.mutateAsync({ metaAppSecret: v })}
          onClear={() => updateSecretKey.mutateAsync({ metaAppSecret: "" })}
        />

        <SecretKeyEditor
          title="Проверочная строка вебхука"
          description="Придумывается вами и вписывается в двух местах: здесь и в панели Meta при подключении вебхука. Значения должны совпасть, иначе Meta не примет адрес."
          placeholder="Например: rh-meta-…"
          configured={settings ? !!settings.metaVerifyTokenMasked : undefined}
          masked={settings?.metaVerifyTokenMasked}
          source={settings?.metaVerifyTokenSource}
          onSave={(v) => updateSecretKey.mutateAsync({ metaVerifyToken: v })}
          onClear={() => updateSecretKey.mutateAsync({ metaVerifyToken: "" })}
        />

        <SecretKeyEditor
          title="Маркер доступа WhatsApp"
          description="WhatsApp → «Шаг 1. Попробуйте» → «Сгенерировать маркер». Временный живёт сутки; для постоянной работы нужен маркер системного пользователя."
          placeholder="Маркер доступа"
          configured={settings ? !!settings.metaWaTokenMasked : undefined}
          masked={settings?.metaWaTokenMasked}
          source={settings?.metaWaTokenSource}
          onSave={(v) => updateSecretKey.mutateAsync({ metaWaToken: v })}
          onClear={() => updateSecretKey.mutateAsync({ metaWaToken: "" })}
        />

        <PlainSetting
          title="Идентификатор номера WhatsApp"
          description="Phone Number ID с той же страницы. Не секрет — просто номер отправителя."
          placeholder="1129773893562843"
          value={settings?.metaWaPhoneId ?? ""}
          pending={updateSettings.isPending}
          onSave={(v) => updateSettings.mutate({ metaWaPhoneId: v })}
        />

        {/* Список аккаунтов — над одиночным маркером: он теперь запасной путь
            для тех, кто ещё не завёл аккаунты списком. */}
        <MetaConnectWizard />
        <MessengerAccounts />

        {/* Вечные ключи (12.11.2026): какой канал уже работает ключом компании.
            Сверху — «Войти через Facebook» (13.11.2026). */}
        <div id="meta-login-block">
          <MetaEternalKeys />
        </div>

        <PlainSetting
          title="Номер конфигурации входа (config_id)"
          description="Необязательно. Из Meta: приложение → «Вход через Facebook для бизнеса» → «Конфигурации». Пусто — кнопка «Войти через Facebook» просит нужные разрешения списком, а ключ получается личный. Чтобы WhatsApp не замолчал после смены пароля, в конфигурации выберите ключ системного пользователя и отметьте те же разрешения."
          placeholder="1234567890123456"
          value={settings?.metaLoginConfigId ?? ""}
          pending={updateSettings.isPending}
          onSave={(v) => updateSettings.mutate({ metaLoginConfigId: v })}
        />

        <SecretKeyEditor
          title="Маркер Instagram"
          description="Запасной путь: пока в списке «Аккаунты Instagram» выше есть основной аккаунт с маркером, работа идёт по его маркеру, а это поле не используется — перевыпущенный маркер вписывать в аккаунт, кнопкой с ключом. Само поле: Instagram → «Настройка API для входа в Instagram» → «Сгенерировать маркер». Показывается один раз."
          placeholder="Маркер доступа Instagram"
          configured={settings ? !!settings.metaIgTokenMasked : undefined}
          masked={settings?.metaIgTokenMasked}
          source={settings?.metaIgTokenSource}
          onSave={(v) => updateSecretKey.mutateAsync({ metaIgToken: v })}
          onClear={() => updateSecretKey.mutateAsync({ metaIgToken: "" })}
        />

        <InstagramInsightsTestButton configured={!!settings?.metaIgTokenAvailable} />

        <SecretKeyEditor
          title="Маркер удаления Instagram"
          description="Отдельный от маркера переписки выше — тот ходит на graph.instagram.com и удалять не умеет вовсе. Этот получается через Facebook Login (не «Настройка API для входа в Instagram»): права instagram_basic + instagram_manage_contents, Standard access без App Review. Не задан — «Убрать из соцсетей» по-прежнему оставляет Instagram в ручном списке, как раньше. Ключ системного пользователя здесь же (срок «никогда») ещё и публикует ролики, истории и фото, если у него есть instagram_content_publish и pages_read_engagement, — тогда смена пароля Instagram публикацию не остановит. Что выдано — кнопка «Проверить права» ниже."
          placeholder="Маркер доступа (Facebook Login)"
          configured={settings ? !!settings.metaIgManageTokenMasked : undefined}
          masked={settings?.metaIgManageTokenMasked}
          source={settings?.metaIgManageTokenSource}
          onSave={(v) => updateSecretKey.mutateAsync({ metaIgManageToken: v })}
          onClear={() => updateSecretKey.mutateAsync({ metaIgManageToken: "" })}
        />
        {settings?.metaIgManageTokenMasked && <CompanyKeyScopesCheck />}

        <SecretKeyEditor
          title="Секрет приложения Instagram"
          description="Там же, где маркер: «Секрет приложения Instagram» рядом с идентификатором приложения Instagram. У входа через Instagram своё приложение со своим секретом — им Meta подписывает сообщения из Instagram, поэтому секрета приложения Facebook мало."
          placeholder="Секрет приложения Instagram"
          configured={settings ? !!settings.metaIgAppSecretMasked : undefined}
          masked={settings?.metaIgAppSecretMasked}
          source={settings?.metaIgAppSecretSource}
          onSave={(v) => updateSecretKey.mutateAsync({ metaIgAppSecret: v })}
          onClear={() => updateSecretKey.mutateAsync({ metaIgAppSecret: "" })}
        />

        <SecretKeyEditor
          title="Маркер Страницы Facebook"
          description="Для переписки в Messenger. Берётся у системного пользователя с доступом к Странице — маркер самой Страницы, не личный."
          placeholder="Маркер Страницы"
          configured={settings ? !!settings.metaPageTokenMasked : undefined}
          masked={settings?.metaPageTokenMasked}
          source={settings?.metaPageTokenSource}
          onSave={(v) => updateSecretKey.mutateAsync({ metaPageToken: v })}
          onClear={() => updateSecretKey.mutateAsync({ metaPageToken: "" })}
        />

        <PlainSetting
          title="Идентификатор Страницы Facebook"
          description="Page ID из настроек Страницы. Не секрет — адрес отправителя в Messenger."
          placeholder="102929531407747"
          value={settings?.metaPageId ?? ""}
          pending={updateSettings.isPending}
          onSave={(v) => updateSettings.mutate({ metaPageId: v })}
        />

        <FacebookCrosspostSetting
          key={`fb-crosspost:${(settings?.facebookCrosspostPageIds ?? []).join("\n")}`}
          value={settings?.facebookCrosspostPageIds ?? []}
          pending={updateSettings.isPending}
          onSave={(list) => updateSettings.mutate({ facebookCrosspostPageIds: list })}
        />

        <FacebookGroupsSetting
          key={`fb-groups:${(settings?.facebookShareGroups ?? []).join("\n")}`}
          value={settings?.facebookShareGroups ?? []}
          pending={updateSettings.isPending}
          onSave={(list) => updateSettings.mutate({ facebookShareGroups: list })}
        />

        {/* Сверка с Meta (15.11.2026, lib/metaInboxReconcile.ts): то, что видно у Meta, но не дошло до CRM. */}
        <SwitchRow
          title="Messenger: сверять, всё ли дошло"
          on={settings?.messengerInboxReconcileEnabled ?? true}
          onToggle={() => updateSettings.mutate({ messengerInboxReconcileEnabled: !(settings?.messengerInboxReconcileEnabled ?? true) })}
          hint={
            settings?.messengerInboxReconcileEnabled ?? true
              ? "Раз в 10 минут CRM сверяет переписки Страниц с Meta: если человек написал, а до CRM сообщение не дошло, всем, кто читает переписки, приходит «Ответьте вручную»."
              : "Не сверяем: сообщение в Messenger, которое Meta не прислала в CRM, никто не увидит, пока не откроет Business Suite."
          }
        />
        <SwitchRow
          title="Instagram: сверять, всё ли дошло"
          on={settings?.instagramInboxReconcileEnabled ?? true}
          onToggle={() => updateSettings.mutate({ instagramInboxReconcileEnabled: !(settings?.instagramInboxReconcileEnabled ?? true) })}
          hint={
            settings?.instagramInboxReconcileEnabled ?? true
              ? "Раз в 10 минут CRM сверяет Direct аккаунтов Instagram с Meta: не дошедшее до CRM — «Ответьте вручную» тем, кто читает переписки."
              : "Не сверяем: сообщение в Direct, которое Meta не прислала в CRM, никто не увидит, пока не откроет Instagram."
          }
        />

        <div className="quiet">
          <span className="dot" />
          <span className="txt">
            Рубильник бота и рубильники каналов независимы: можно принимать сообщения, но отвечать вручную — для
            этого выключите бота, оставив канал включённым.
          </span>
        </div>
      </SettingsSection>

      <SettingsSection icon={Send} title="Telegram" badge="своим ботом">
        <div className="quiet">
          <span className="dot" />
          <span className="txt">
            Работает своим ботом, отдельно от Meta: включается токеном на сервере (TELEGRAM_BOT_TOKEN), рубильника канала
            здесь нет. Бот отвечает только клиентам, которые написали ему сами.
          </span>
        </div>
        <SwitchRow
          title="Клиент без ответа — сказать человеку"
          on={settings?.telegramSilenceWatchEnabled ?? true}
          onToggle={() => updateSettings.mutate({ telegramSilenceWatchEnabled: !(settings?.telegramSilenceWatchEnabled ?? true) })}
          hint={
            settings?.telegramSilenceWatchEnabled ?? true
              ? "Клиент написал в Telegram, а за 30 минут ему не ответили ни бот, ни сотрудник — агенту клиента (или руководству) уходит пуш. В рабочие часы."
              : "Не следим: молчание в Telegram никто не заметит, пока не откроет переписку."
          }
        />
        <SwitchRow
          title="Следить, что Telegram доставляет сообщения"
          on={settings?.telegramDeliveryWatchEnabled ?? true}
          onToggle={() => updateSettings.mutate({ telegramDeliveryWatchEnabled: !(settings?.telegramDeliveryWatchEnabled ?? true) })}
          hint={
            settings?.telegramDeliveryWatchEnabled ?? true
              ? "Раз в 10 минут CRM спрашивает у Telegram, доходят ли сообщения бота: если нет — руководство получает тревогу с причиной."
              : "Не следим: если Telegram перестанет доставлять сообщения в CRM, это заметят только по жалобам клиентов."
          }
        />
      </SettingsSection>

      </>}
      {(!area || area === "publishing") && <PublicationsSection />}

      {/* РЕКЛАМНЫЙ КАБИНЕТ — отдельным блоком от каналов связи: это не переписка,
          а деньги, и маркер здесь нужен со своим правом (ads_read), которого у
          маркеров выше нет. Отчёт по объектам живёт в разделе «Реклама». */}
      {(!area || area === "advertising") && <>
      <SettingsGroupLabel>Реклама</SettingsGroupLabel>

      <SettingsSection
        icon={Megaphone}
        title="Расходы по объектам"
        badge={metaAdsEnabled ? (adsSyncedAt ? `сверка: ${adsSyncedAt}` : "включено") : "выключено"}
      >
        <SwitchRow
          title="Считать расходы на рекламу из кабинета Meta"
          on={metaAdsEnabled}
          onToggle={() => updateSettings.mutate({ metaAdsEnabled: !metaAdsEnabled })}
          hint={
            metaAdsEnabled
              ? adsSyncedAt
                ? `Последняя сверка: ${adsSyncedAt}. Обновляется раз в час, последние 7 дней перечитываются заново.`
                : "Сверки ещё не было — первая пройдёт в течение часа или по кнопке ниже."
              : "Раздел «Реклама» будет пустым: CRM не ходит в рекламный кабинет вовсе."
          }
          warning={
            metaAdsEnabled && !settings?.metaAdsConfigured
              ? "Нужны маркер с правом ads_read и номер кабинета — оба поля ниже."
              : null
          }
        />

        {/* ГЛАВНЫЙ ПУТЬ — кнопка. Ручной ввод маркера остался ниже запасным: 20.08.2026
            перенести маркер руками не вышло вовсе (не работал буфер обмена), а 200
            символов с клавиатуры не набирают. */}
        <div className="mod">
          <div className="t">
            <b>Подключение кабинета</b>
            <span style={{ whiteSpace: "normal" }}>
              Нажмите кнопку, подтвердите доступ в окне Facebook — и вернётесь обратно. Маркер CRM получит сама:
              копировать и вставлять ничего не нужно.
            </span>
          </div>
          <div className="acts" style={hideUnlessDirector(canChannels)}>
            {settings?.metaAdsConfigured && (
              <button
                className="pill ghost sm"
                type="button"
                onClick={() => disconnectAds.mutate()}
                disabled={disconnectAds.isPending}
                title="Маркер будет стёрт, синхронизация выключена. Собранная статистика останется."
              >
                Отвязать
              </button>
            )}
            <button
              className="pill sm"
              type="button"
              onClick={() => connectAds.mutate()}
              disabled={connectAds.isPending}
            >
              <Megaphone className="i" aria-hidden="true" />
              {settings?.metaAdsConfigured ? "Переподключить" : "Подключить кабинет"}
            </button>
          </div>
        </div>

        {adsNotice && (
          <div className={adsNotice.tone === "error" ? "quiet crit" : "quiet"} role="status">
            <span className={adsNotice.tone === "error" ? "dot crit" : "dot ok"} />
            <span className="txt">{adsNotice.text}</span>
          </div>
        )}
        {connectAds.isError && (
          <div className="quiet crit" role="alert">
            <span className="dot crit" />
            <span className="txt">
              {connectAds.error instanceof Error ? connectAds.error.message : "Не удалось начать подключение"}
            </span>
          </div>
        )}

        <SecretKeyEditor
          title="Маркер рекламного кабинета"
          description="Запасной путь, если кнопка выше недоступна: Graph API Explorer → приложение → разрешение ads_read → «Generate Access Token». Маркер оттуда живёт пару часов — CRM сама обменяет его на 60-дневный и дальше будет продлевать."
          placeholder="Маркер с правом ads_read"
          configured={settings ? !!settings.metaAdsTokenMasked : undefined}
          masked={settings?.metaAdsTokenMasked}
          source={settings?.metaAdsTokenSource}
          onSave={(v) => updateSecretKey.mutateAsync({ metaAdsToken: v })}
          onClear={() => updateSecretKey.mutateAsync({ metaAdsToken: "" })}
        />

        <PlainSetting
          title="Номера рекламных кабинетов"
          description="ID из Ads Manager (вид act_1234567890). Несколько — через запятую: своя реклама и реклама подрядчика складываются в один отчёт, но каждое объявление помнит свой кабинет."
          placeholder="act_751587752930155, act_1234567890"
          value={settings?.metaAdAccountId ?? ""}
          pending={updateSettings.isPending}
          onSave={(v) => updateSettings.mutate({ metaAdAccountId: v })}
        />

        {/* Секретное поле, а не обычное (аудит №4, 27.08): значение больше не
            приходит с сервера — GET /settings отдаёт только признак «задан».
            Раньше этот секрет уезжал в ответ открытым текстом. */}
        <SecretKeyEditor
          title="Секрет бюджетных оповещений Google"
          description="Придумайте строку (буквы и цифры, 20+ символов) и вставьте её же в адрес подписки Pub/Sub в Google Cloud. Это подтверждение подлинности: Pub/Sub свои запросы не подписывает, и без секрета в адресе кто угодно мог бы слать нам поддельные оповещения о бюджете."
          placeholder="например, rh-budget-9f3k2m8x1q"
          configured={settings ? settings.googleBudgetTokenConfigured : undefined}
          // Маски нет намеренно: секрет не шифруется в базе, и показывать даже
          // его хвост незачем — «задан/не задан» достаточно для настройки.
          masked={null}
          source={null}
          onSave={(v) => updateSettings.mutateAsync({ googleBudgetToken: v })}
          onClear={() => updateSettings.mutateAsync({ googleBudgetToken: "" })}
        />

        <PlainSetting
          title="Номер приложения Meta"
          description="ID приложения (developers.facebook.com → «Мои приложения»). Нужен только для обмена короткого маркера на 60-дневный — без него маркер придётся менять руками каждые пару часов."
          placeholder="1684679092586215"
          value={settings?.metaAppId ?? ""}
          pending={updateSettings.isPending}
          onSave={(v) => updateSettings.mutate({ metaAppId: v })}
        />
      </SettingsSection>

      <MetaCatalogFeedSection />
      <ReelsAutoBoostSection />
      </>}

      {(!area || area === "phone") && <>
      <SettingsGroupLabel>Телефония</SettingsGroupLabel>

      {/* Этап 4 (телефония): подключение к Asterisk ARI и его проверка. Звонок из
          карточки клиента (и теперь единой кнопкой CallClientButton во всех местах,
          где раньше была голая tel:) уже работает поверх этих кредов — см.
          POST /clients/:id/call и docs/telephony-sip-numbering.md. */}
      <SettingsSection
        icon={PhoneCall}
        title="Подключение к станции (ARI)"
        badge={settings?.asteriskConfigured ? "настроено" : "не настроено"}
      >
        <div className="quiet">
          <span className="dot" />
          <span className="txt">
            Подключение к серверу Asterisk (REST Interface). Проверка связи ниже, а звонок агент совершает кнопкой
            «Позвонить» в карточке клиента — там уже используются эти же креды и SIP-номер (Настройки → Сотрудники →
            «Внутренний номер»).
          </span>
        </div>

        <PlainSetting
          title="URL сервера ARI"
          description="Например: http://217.11.178.238:8088 — адрес и порт HTTP из ari.conf/http.conf на сервере Asterisk."
          placeholder="http://адрес-сервера:8088"
          value={settings?.asteriskAriUrl ?? ""}
          pending={updateSettings.isPending}
          onSave={(v) => updateSettings.mutate({ asteriskAriUrl: v })}
        />

        <PlainSetting
          title="Логин ARI"
          description="Пользователь из ari.conf на сервере (секция [general] или отдельный [user])."
          placeholder="royalhome"
          value={settings?.asteriskAriUsername ?? ""}
          pending={updateSettings.isPending}
          onSave={(v) => updateSettings.mutate({ asteriskAriUsername: v })}
        />

        <SecretKeyEditor
          title="Пароль ARI"
          description="Пароль того же пользователя. Хранится в базе зашифрованным."
          placeholder="Пароль пользователя ARI"
          configured={settings ? !!settings.asteriskAriPasswordMasked : undefined}
          masked={settings?.asteriskAriPasswordMasked}
          source={settings?.asteriskAriPasswordMasked ? "settings" : null}
          onSave={(v) => updateSecretKey.mutateAsync({ asteriskAriPassword: v })}
          onClear={() => updateSecretKey.mutateAsync({ asteriskAriPassword: "" })}
        />

        {/* Куда станция звонит сотруднику перед соединением с клиентом. Пока софтфоны
            не розданы — на мобильный; когда появятся, режим переключается здесь, без
            участия программиста и без перезапуска. */}
        <AgentDialModeSetting />

        <AsteriskTestButton configured={!!settings?.asteriskConfigured} />

        <StationTrafficRow />
      </SettingsSection>

      <AmiSection />

      {/* Живой голос по телефону переехал в «Помощник» (BotTab.tsx, 13.09.2026,
          просьба владельца «всё вместе про бота») — тумблер, тестовый номер,
          личность/голос/язык и исходящий тестовый звонок теперь одной складкой там. */}

      <IncomingCallsSection />

      <CallWhisperSetting />

      <NightModeSetting />

      <TelephonyAudioSetting />
      </>}
    </>
  );
}

/**
 * ПУБЛИКАЦИИ — передача монтажёру и кросспостинг
 * (docs/video-pipeline-handoff-only-04-09-2026.md).
 *
 * Автомонтаж удалён 04.09.2026: ролик режет живой монтажёр, CRM отдаёт ему
 * сырое видео и принимает готовое (VideoHandoffFields ниже). Автопубликация —
 * отдельный рубильник нарочно: можно обкатать передачу монтажёру, оставив
 * вставку ссылки в Instagram за человеком, и только потом отдельным решением
 * разрешить CRM публиковать самой.
 */
function PublicationsSection() {
  const { data: settings } = useSettings();
  const updateSettings = useUpdateSettings();
  // silent: SecretKeyEditor ниже сам показывает «Ключ сохранён»/ошибку под полем.
  const updateSecretKey = useUpdateSettings({ silent: true });
  const autoPublishOn = settings?.autoPublishEnabled ?? false;
  const instagramStoriesOn = settings?.instagramStoriesEnabled ?? false;
  const facebookStoriesOn = settings?.facebookStoriesEnabled ?? false;
  const storyVideoOn = settings?.instagramStoryVideoEnabled ?? true;
  const dailyStoriesOn = settings?.dailyStoriesEnabled ?? false;
  const dailyStoriesCount = settings?.dailyStoriesCount ?? 3;
  const dailyStoriesHour = settings?.dailyStoriesHourDushanbe ?? 11;
  const photoPostsOn = settings?.photoPostsEnabled ?? false;
  const photoPostAfterHours = settings?.photoPostAfterHours ?? 24;
  const repostsOn = settings?.repostsEnabled ?? false;
  const repostAfterDays = settings?.repostAfterDays ?? 21;
  const repostMaxRounds = settings?.repostMaxRounds ?? 3;
  const digestsOn = settings?.digestsEnabled ?? false;
  const digestWeekday = settings?.digestWeekday ?? 5;
  const digestHour = settings?.digestHourDushanbe ?? 12;
  const agentSharePostOn = settings?.agentSharePostTelegram ?? true;

  return (
    <>
      <SettingsGroupLabel>Публикации</SettingsGroupLabel>

      <SettingsSection
        icon={Clapperboard}
        title="Передача монтажёру и кросспостинг"
        badge={autoPublishOn ? "публикует сама" : "ссылку вставляет человек"}
      >
        <SwitchRow
          title="Публиковать готовый ролик во все подключённые соцсети самостоятельно"
          on={autoPublishOn}
          onToggle={() => updateSettings.mutate({ autoPublishEnabled: !autoPublishOn })}
          hint={
            autoPublishOn
              ? "Как только монтажёр вернул готовый ролик, CRM сама публикует его во все подключённые сети: Instagram, Facebook, Telegram-канал, YouTube, TikTok и Threads."
              : "Ролик сам не выходит ни в одну сеть — ни в Instagram и Facebook, ни в Telegram, YouTube, TikTok и Threads. Ссылку на Instagram вставляет человек сам. Обложка для сайта (если обложки ChatGPT включены выше) рисуется и при выключенном рубильнике."
          }
          warning={
            autoPublishOn && (!settings?.metaIgTokenAvailable || !settings?.metaPageTokenMasked)
              ? "Не хватает ключей выше: для Instagram — аккаунта Instagram в списке или маркера, для Facebook — маркера Страницы. Публикация в канал без ключа не пройдёт."
              : null
          }
        />

        <SwitchRow
          title="Публиковать ролик ещё и в истории Instagram"
          on={instagramStoriesOn}
          onToggle={() => updateSettings.mutate({ instagramStoriesEnabled: !instagramStoriesOn })}
          hint={
            instagramStoriesOn
              ? "Сразу после успешной публикации в Reels CRM выкладывает тот же ролик в истории — ролики длиннее 60 секунд режутся на несколько последовательных историй."
              : "Кнопкой «Выложить в истории» в карточке объекта можно опубликовать и без этого рубильника — он включает только автомат вслед за Reels."
          }
          warning={instagramStoriesOn && !settings?.metaIgTokenAvailable ? "Нет ни аккаунта Instagram в списке выше, ни маркера Instagram — публикация не пройдёт." : null}
        />

        <PlainSetting
          title="Соавторы по умолчанию (до 3 ников)"
          description="Соавтор получит приглашение в Instagram, пост появится в его ленте после принятия. Ник агента-хозяина объекта добавляется сам."
          placeholder="ник1, ник2, ник3"
          value={settings?.instagramCollaborators ?? ""}
          pending={updateSettings.isPending}
          onSave={(v) => updateSettings.mutate({ instagramCollaborators: v || null })}
        />

        <SwitchRow
          title="Сторис в Facebook (те же, что в Instagram)"
          on={facebookStoriesOn}
          onToggle={() => updateSettings.mutate({ facebookStoriesEnabled: !facebookStoriesOn })}
          hint={
            facebookStoriesOn
              ? "То же самое медиа, что уходит в истории Instagram (ролик, «цена снижена», «продано», карточка объекта), публикуется ещё и на Странице Facebook. Работает поверх рубильника выше — если истории Instagram выключены, Facebook тоже ничего не получит."
              : "Истории уходят только в Instagram — Страница Facebook сторис не получает, даже если рубильник выше включён."
          }
          warning={facebookStoriesOn && !settings?.metaPageTokenMasked ? "Маркер Facebook (Страница) не задан выше — публикация не пройдёт." : null}
        />

        <SwitchRow
          title="«Цена снижена» и «Продано» в историях готовым роликом"
          on={storyVideoOn}
          onToggle={() => updateSettings.mutate({ instagramStoryVideoEnabled: !storyVideoOn })}
          hint={
            storyVideoOn
              ? "История выходит роликом объекта, первые пять секунд поверх него карточка. Нет ролика, в ролике старая цена или голос ещё со старой ценой — выйдет фото с карточкой."
              : "История всегда выходит фото с карточкой."
          }
        />

        <SwitchRow
          title="Ежедневная подборка сторис"
          on={dailyStoriesOn}
          onToggle={() => updateSettings.mutate({ dailyStoriesEnabled: !dailyStoriesOn })}
          hint={
            dailyStoriesOn
              ? "Каждый день в заданный час CRM сама выбирает несколько объектов и публикует их карточки в сторис — не только по событиям (снижение цены, ролик, «продано»), а вообще, для охвата."
              : "Сторис выходят только по событиям — снижение цены, готовый ролик, печать «Продано», ручные кнопки в карточке объекта."
          }
        />
        {dailyStoriesOn && (
          <div className="mod">
            <div className="t">
              <b>Сколько объектов и в какой час</b>
              <span style={{ whiteSpace: "normal" }}>
                Объекты выбираются сами: сначала те, у кого сторис не было дольше всего (или не было никогда), затем
                более новые. Объект без единой истории за последние 7 дней и с хотя бы одной фотографией.
              </span>
            </div>
            <div className="acts">
              <span className="nf">
                <input
                  type="number"
                  min={1}
                  max={20}
                  inputMode="numeric"
                  aria-label="Объектов в день"
                  defaultValue={dailyStoriesCount}
                  disabled={updateSettings.isPending}
                  onBlur={(e) => {
                    const n = Number(e.target.value);
                    if (Number.isInteger(n) && n >= 1 && n <= 20 && n !== dailyStoriesCount) {
                      updateSettings.mutate({ dailyStoriesCount: n });
                    }
                  }}
                />
                <span className="u">объектов</span>
              </span>
              <span className="nf">
                <input
                  type="number"
                  min={0}
                  max={23}
                  inputMode="numeric"
                  aria-label="Час запуска подборки (Душанбе)"
                  defaultValue={dailyStoriesHour}
                  disabled={updateSettings.isPending}
                  onBlur={(e) => {
                    const n = Number(e.target.value);
                    if (Number.isInteger(n) && n >= 0 && n <= 23 && n !== dailyStoriesHour) {
                      updateSettings.mutate({ dailyStoriesHourDushanbe: n });
                    }
                  }}
                />
                <span className="u">час (Душанбе)</span>
              </span>
            </div>
          </div>
        )}

        {/* ФОТО-ПОСТЫ ДЛЯ ОБЪЕКТОВ БЕЗ РОЛИКА (28.09.2026, agent-brief.md, решение
            владельца 26.09.2026) — объект с фото, но без ролика, сегодня не
            публикуется нигде вовсе. Выключено по умолчанию, как и остальные
            рубильники автопубликации. */}
        <SwitchRow
          title="Публиковать фото-постом объекты без ролика"
          on={photoPostsOn}
          onToggle={() => updateSettings.mutate({ photoPostsEnabled: !photoPostsOn })}
          hint={
            photoPostsOn
              ? `Объект с фото, но без ролика, публикуется каруселью в Instagram, фото-постом на Странице Facebook и альбомом в Telegram-канал — через ${photoPostAfterHours} ч после одобрения. Когда придёт ролик, он выйдет как обычно, фото-пост не удаляется.`
              : "Кнопкой «Опубликовать фото-пост сейчас» в карточке объекта можно опубликовать и без этого рубильника — он включает только автомат по расписанию."
          }
          warning={
            photoPostsOn && (!settings?.metaIgTokenAvailable || !settings?.metaPageTokenMasked)
              ? "Не хватает ключей выше: для Instagram — аккаунта Instagram в списке или маркера, для Facebook — маркера Страницы. Публикация в канал без ключа не пройдёт."
              : null
          }
        />
        {photoPostsOn && (
          <PhotoPostAfterHoursField value={photoPostAfterHours} pending={updateSettings.isPending} onSave={(n) => updateSettings.mutate({ photoPostAfterHours: n })} />
        )}

        {/* ПОВТОРНЫЕ ПОКАЗЫ (28.09.2026, agent-brief.md reposts-digests, решение
            владельца 26.09.2026) — объект живёт месяцами, а показывается один
            раз в день загрузки. Новый круг публикации теми же фото, с новым
            крючком, через N дней после последнего показа. */}
        <SwitchRow
          title="Повторные показы объектов"
          on={repostsOn}
          onToggle={() => updateSettings.mutate({ repostsEnabled: !repostsOn })}
          hint={
            repostsOn
              ? `Объект в продаже получает новый круг публикации (теми же фото, с новым текстом) через ${repostAfterDays} дн. после последнего показа, не больше ${repostMaxRounds} раз.`
              : "Кнопкой «Показать ещё раз сейчас» в карточке объекта можно опубликовать повтор и без этого рубильника — он включает только автомат по расписанию."
          }
          warning={
            repostsOn && (!settings?.metaIgTokenAvailable || !settings?.metaPageTokenMasked)
              ? "Не хватает ключей выше: для Instagram — аккаунта Instagram в списке или маркера, для Facebook — маркера Страницы. Публикация в канал без ключа не пройдёт."
              : null
          }
        />
        {repostsOn && (
          <RepostRulesFields
            afterDays={repostAfterDays}
            maxRounds={repostMaxRounds}
            pending={updateSettings.isPending}
            onSaveAfterDays={(n) => updateSettings.mutate({ repostAfterDays: n })}
            onSaveMaxRounds={(n) => updateSettings.mutate({ repostMaxRounds: n })}
          />
        )}

        {/* ПОДБОРКИ ОБЪЕКТОВ (28.09.2026, agent-brief.md reposts-digests) —
            «5 квартир до 400 000 сомони в Сино» раз в неделю, одним постом. */}
        <SwitchRow
          title="Еженедельная подборка объектов"
          on={digestsOn}
          onToggle={() => updateSettings.mutate({ digestsEnabled: !digestsOn })}
          hint={
            digestsOn
              ? `Раз в неделю (${WEEKDAY_NAMES[digestWeekday]}, ${digestHour}:00 по Душанбе) CRM собирает 3-5 объектов в один пост — по очереди «квартиры до бюджета в районе», «новое за неделю», «N-комнатные в районе».`
              : "Кнопкой «Собрать подборку сейчас» в Центре маркетинга можно опубликовать подборку и без этого рубильника."
          }
        />
        {digestsOn && (
          <DigestScheduleFields
            weekday={digestWeekday}
            hour={digestHour}
            pending={updateSettings.isPending}
            onSaveWeekday={(n) => updateSettings.mutate({ digestWeekday: n })}
            onSaveHour={(n) => updateSettings.mutate({ digestHourDushanbe: n })}
          />
        )}

        <SwitchRow
          title="Присылать агенту его пост в Telegram"
          on={agentSharePostOn}
          onToggle={() => updateSettings.mutate({ agentSharePostTelegram: !agentSharePostOn })}
          hint={
            agentSharePostOn
              ? "После публикации ответственный агент получает в Telegram готовый пост со ссылками на все каналы и кнопками «Поделиться» — у личных профилей охват обычно больше, чем у Страницы. Сотрудник может выключить рассылку себе в профиле."
              : "Агенты продолжают получать обычный пуш о публикации, но готовый пост для «Поделиться» в Telegram не присылается никому."
          }
        />

        <VideoHandoffFields />

        <PlainSetting
          title="Канал Telegram для кросспоста"
          description="Номер канала (вида -1001234567890), где бот уже добавлен администратором. Тот же бот, что отвечает клиентам (TELEGRAM_BOT_TOKEN на сервере) — здесь только адрес канала."
          placeholder="-1001234567890"
          value={settings?.telegramChannelId ?? ""}
          pending={updateSettings.isPending}
          onSave={(v) => updateSettings.mutate({ telegramChannelId: v })}
        />
        <TelegramExtraChatsSetting
          value={settings?.telegramExtraChatIds ?? ""}
          pending={updateSettings.isPending}
          onSave={(v) => updateSettings.mutate({ telegramExtraChatIds: v })}
        />
        <PlainSetting
          title="Группа-обсуждение Telegram-канала"
          description="Номер группы обсуждений, привязанной к каналу выше (не сам канал — у них разные номера). Бот отвечает на комментарии под постами тем же ползунком «Отвечать на комментарии» (Настройки → Помощник), что и в Instagram. Пусто — бот в группе молчит."
          placeholder="-1001234567890"
          value={settings?.telegramDiscussionGroupId ?? ""}
          pending={updateSettings.isPending}
          onSave={(v) => updateSettings.mutate({ telegramDiscussionGroupId: v })}
        />
        <PlainSetting
          title="Группы для новичка"
          description="В какие группы Telegram Шабнам зовёт нового сотрудника после ссылки в Академию (Академия — бот, её здесь не пишут). Обычно одна: группа Royal Home. Номера групп (вида -1001234567890) через запятую, по порядку. Бот должен быть в каждой администратором с правом «Приглашать по ссылке» и «Блокировать участников»."
          placeholder="-1001111111111, -1002222222222"
          value={(settings?.newcomerGroupChatIds ?? []).join(", ")}
          pending={updateSettings.isPending}
          onSave={(v) => updateSettings.mutate({ newcomerGroupChatIds: v.split(/[\s,;]+/).map((x) => x.trim()).filter(Boolean) })}
        />
        <SwitchRow
          title="Отвечать тем, кто пишет каналу напрямую (Direct Messages)"
          on={settings?.telegramDirectMessagesEnabled ?? false}
          onToggle={() => updateSettings.mutate({ telegramDirectMessagesEnabled: !(settings?.telegramDirectMessagesEnabled ?? false) })}
          hint="Кнопка «Написать» под каналом — отдельный рубильник от группы-обсуждения выше и от личных сообщений боту. Бот ведёт такой диалог до заявки сам. В «Сообщениях» этих переписок пока нет: если бот не смог ответить, напишите клиенту из самого Telegram."
        />
      </SettingsSection>

      <PublishScheduleSection />

      <PriceChangeSyncSection />

      <SocialVideoSafetySection />

      {/* YouTube Shorts (31.08.2026) — отдельные ключи OAuth2 Google, не Meta.
          refresh_token владелец получает один раз вручную (Google OAuth Playground
          или консоль Google Cloud) — полноценный consent-flow в интерфейсе CRM
          не реализован (см. lib/socialPublish.ts). */}
      <SettingsSection icon={Youtube} title="YouTube Shorts">
        <div className="quiet">
          <span className="dot" />
          <span className="txt">
            Вертикальный ролик, присланный монтажёром, автоматически становится YouTube Shorts — отдельного
            переключателя формата у YouTube нет. Обложку сам YouTube для Shorts не принимает (ограничение платформы).
            Ключи ниже — из проекта в Google Cloud Console (OAuth-приложение) и refresh_token канала, полученный один
            раз через OAuth-согласие.
          </span>
        </div>
        <PlainSetting
          title="Идентификатор приложения (Client ID)"
          description="Идентификатор OAuth-приложения Google. Не секрет."
          placeholder="xxxxxxxx.apps.googleusercontent.com"
          value={settings?.youtubeClientId ?? ""}
          pending={updateSettings.isPending}
          onSave={(v) => updateSettings.mutate({ youtubeClientId: v })}
        />
        <SecretKeyEditor
          title="Секрет приложения (Client Secret)"
          description="Секрет того же OAuth-приложения — из той же карточки в Google Cloud Console."
          placeholder="Client Secret"
          configured={settings ? !!settings.youtubeClientSecretMasked : undefined}
          masked={settings?.youtubeClientSecretMasked}
          source={settings?.youtubeClientSecretSource ?? null}
          onSave={(v) => updateSecretKey.mutateAsync({ youtubeClientSecret: v })}
          onClear={() => updateSecretKey.mutateAsync({ youtubeClientSecret: "" })}
        />
        <SecretKeyEditor
          title="Ключ доступа к каналу (refresh token)"
          description="Долгоживущий токен, выпущенный один раз через OAuth-согласие владельца канала (Google OAuth Playground с тремя правами: youtube.upload — публиковать ролики, youtube.force-ssl — читать, отвечать и скрывать комментарии, yt-analytics.readonly — статистика; с одним youtube.upload бот комментарии не видит вовсе). Показывается один раз — если потеряли, получите заново тем же способом."
          placeholder="Refresh token"
          configured={settings ? !!settings.youtubeRefreshTokenMasked : undefined}
          masked={settings?.youtubeRefreshTokenMasked}
          source={settings?.youtubeRefreshTokenSource ?? null}
          onSave={(v) => updateSecretKey.mutateAsync({ youtubeRefreshToken: v })}
          onClear={() => updateSecretKey.mutateAsync({ youtubeRefreshToken: "" })}
        />
      </SettingsSection>

      {/* TikTok Content Posting API (17.09.2026) — в отличие от YouTube, consent-flow
          делает сама CRM (кнопка ниже): redirect_uri обязан быть зарегистрирован в
          приложении TikTok и быть https, вписать его вручную в готовый токен нельзя.
          См. routes/tiktok.ts, lib/socialPublish.ts. */}
      <SettingsSection icon={Music2} title="TikTok">
        <TikTokChannelSection />
      </SettingsSection>

      {/* Threads (Meta), 23.09.2026 — шестой канал автопубликации. Своё приложение
          (App ID/App Secret из use case «Threads API»), не совпадающее с Facebook
          App ID, хотя аккаунт Threads привязан к нашему Instagram. См.
          routes/threads.ts, lib/socialPublish.ts. */}
      <SettingsSection icon={AtSign} title="Threads">
        <ThreadsChannelSection />
      </SettingsSection>
    </>
  );
}

/** Подписи privacy_level_options TikTok по-русски — коды приходят с сервера как есть. */
const TIKTOK_PRIVACY_LABELS: Record<string, string> = {
  PUBLIC_TO_EVERYONE: "Все",
  MUTUAL_FOLLOW_FRIENDS: "Взаимные подписчики",
  FOLLOWER_OF_CREATOR: "Подписчики",
  SELF_ONLY: "Только я",
};

/**
 * TikTok (17.09.2026). Разметка — идиома этого же файла (SettingsSection ->
 * .mod/.fld/.seg/.quiet), ничего нового не вводится (договор задания).
 *
 * Тумблеры и радио живут в Настройках (Settings.tiktok*) — тот же контракт, что
 * у остальных полей этой вкладки: PATCH /settings сохраняет их немедленно, здесь
 * нет отдельной кнопки «Сохранить» под блоком «Как публиковать».
 */
function TikTokChannelSection() {
  const canChannels = useCan()("finance.manage");
  const { data: settings } = useSettings();
  const updateSettings = useUpdateSettings();
  const updateSecretKey = useUpdateSettings({ silent: true });
  const [searchParams, setSearchParams] = useSearchParams();
  const connectTikTok = useConnectTikTok();
  const disconnectTikTok = useDisconnectTikTok();
  const [confirmingDisconnect, setConfirmingDisconnect] = useState(false);

  const connected = !!settings?.tiktokConnectedAt;
  const { data: creatorInfo } = useTikTokCreatorInfo(connected);

  /** TikTok вернул человека сюда с результатом — показываем и стираем параметр
   *  из адреса, чтобы обновление страницы не показывало тост повторно. */
  const tiktokResult = searchParams.get("tiktok");
  useEffect(() => {
    if (!tiktokResult) return;
    const next = new URLSearchParams(searchParams);
    next.delete("tiktok");
    next.delete("reason");
    setSearchParams(next, { replace: true });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [tiktokResult]);
  const tiktokNotice =
    tiktokResult === "ok"
      ? { tone: "ok" as const, text: "Аккаунт TikTok подключён." }
      : tiktokResult === "error"
        ? {
            tone: "error" as const,
            text:
              searchParams.get("reason") === "state"
                ? "Подтверждение устарело или подделано — нажмите «Подключить» ещё раз."
                : searchParams.get("reason") === "not-configured"
                  ? "Не заполнены Client key и Client secret TikTok выше."
                  : searchParams.get("reason") === "cancelled"
                    ? "Подключение отменено — в TikTok не подтвердили доступ."
                    : decodeURIComponent(searchParams.get("reason") || "Не удалось подключить аккаунт TikTok."),
          }
        : null;

  const privacyOptions = creatorInfo?.privacyLevelOptions ?? [];
  const brandMode = settings?.tiktokBrandMode ?? "NONE";

  return (
    <>
      <div className="quiet">
        <span className="dot" />
        <span className="txt">
          Ключи ниже — из проекта в TikTok for Developers (приложение «Royal Home Tj CRM»). До прохождения ревью
          приложения аккаунт TikTok должен быть приватным (в приложении TikTok: Настройки → Конфиденциальность →
          Приватный аккаунт) — это требование к самому аккаунту, а не к уровню приватности ролика.
        </span>
      </div>
      <PlainSetting
        title="Идентификатор приложения (Client key)"
        description="Идентификатор приложения TikTok for Developers. Не секрет."
        placeholder="Client key"
        value={settings?.tiktokClientKey ?? ""}
        pending={updateSettings.isPending}
        onSave={(v) => updateSettings.mutate({ tiktokClientKey: v })}
      />
      <SecretKeyEditor
        title="Секрет приложения (Client Secret)"
        description="Секрет того же приложения — из той же карточки в TikTok for Developers."
        placeholder="Client Secret"
        configured={settings ? !!settings.tiktokClientSecretMasked : undefined}
        masked={settings?.tiktokClientSecretMasked}
        source={settings?.tiktokClientSecretSource ?? null}
        onSave={(v) => updateSecretKey.mutateAsync({ tiktokClientSecret: v })}
        onClear={() => updateSecretKey.mutateAsync({ tiktokClientSecret: "" })}
      />

      {tiktokNotice && (
        <div className={tiktokNotice.tone === "error" ? "quiet crit" : "quiet"} role="status" style={{ marginTop: "var(--s2)" }}>
          <span className={tiktokNotice.tone === "error" ? "dot crit" : "dot ok"} />
          <span className="txt">{tiktokNotice.text}</span>
        </div>
      )}
      {connectTikTok.isError && (
        <div className="quiet crit" role="alert" style={{ marginTop: "var(--s2)" }}>
          <span className="dot crit" />
          <span className="txt">
            {connectTikTok.error instanceof Error ? connectTikTok.error.message : "Не удалось начать подключение"}
          </span>
        </div>
      )}

      {!connected ? (
        <div className="mod" style={{ marginTop: "var(--s3)" }}>
          <div className="t">
            <b>Аккаунт не подключён</b>
            <span style={{ whiteSpace: "normal" }}>
              Нужен бизнес-аккаунт @royal.home.tjk — войдите под ним в окне TikTok, которое откроет кнопка.
            </span>
          </div>
          <div className="acts" style={hideUnlessDirector(canChannels)}>
            <button
              className="pill sm"
              type="button"
              onClick={() => connectTikTok.mutate()}
              disabled={connectTikTok.isPending || !settings?.tiktokClientKey || !settings?.tiktokClientSecretMasked}
              title={
                !settings?.tiktokClientKey || !settings?.tiktokClientSecretMasked
                  ? "Сначала заполните Client key и Client secret выше"
                  : undefined
              }
            >
              <Music2 className="i" aria-hidden="true" />
              Подключить аккаунт TikTok
            </button>
          </div>
        </div>
      ) : (
        <>
          <div className="mod" style={{ marginTop: "var(--s3)" }}>
            <div className="t">
              {settings?.tiktokCreatorAvatarUrl && (
                <img
                  src={settings.tiktokCreatorAvatarUrl}
                  alt=""
                  width={32}
                  height={32}
                  style={{ borderRadius: "50%", marginBottom: "var(--s2)" }}
                />
              )}
              <b>
                {settings?.tiktokCreatorNickname || "Аккаунт подключён"}
                {settings?.tiktokCreatorUsername ? ` · @${settings.tiktokCreatorUsername}` : ""}
              </b>
              <span>
                Подключён{" "}
                {settings?.tiktokConnectedAt
                  ? new Date(settings.tiktokConnectedAt).toLocaleString("ru-RU", { timeZone: "Asia/Dushanbe", day: "numeric", month: "short", hour: "2-digit", minute: "2-digit" })
                  : ""}
              </span>
            </div>
            <div className="acts" style={hideUnlessDirector(canChannels)}>
              <button className="pill ghost sm" type="button" onClick={() => setConfirmingDisconnect(true)}>
                Отключить
              </button>
            </div>
          </div>

          {confirmingDisconnect && (
            <ConfirmDialog
              title="Отключить TikTok?"
              description="Токен доступа будет отозван и стёрт. Публикация новых роликов в TikTok остановится, ключи приложения (Client key/secret) сохранятся — подключить можно будет заново одной кнопкой."
              confirmLabel="Отключить"
              onConfirm={() => {
                disconnectTikTok.mutate();
                setConfirmingDisconnect(false);
              }}
              onCancel={() => setConfirmingDisconnect(false)}
            />
          )}

          <div className="grp-lab" style={{ marginTop: "var(--s4)" }}>
            Как публиковать
          </div>

          <div className="fld">
            <span className="lab">Кто видит ролик</span>
            <RoyalSelect label="Кто видит ролик" className="ry-picker-field" buttonProps={{ style: { maxWidth: 280 } }} value={settings?.tiktokPrivacyLevel ?? ""} onChange={(v) => updateSettings.mutate({ tiktokPrivacyLevel: v || null })} disabled={updateSettings.isPending}>
              <option value="">Выберите…</option>
              {privacyOptions.map((opt) => (
                <option key={opt} value={opt}>
                  {TIKTOK_PRIVACY_LABELS[opt] ?? opt}
                </option>
              ))}
            </RoyalSelect>
          </div>

          <SwitchRow
            title="Разрешить комментарии"
            on={settings?.tiktokAllowComments ?? false}
            disabled={!!creatorInfo?.commentDisabled}
            onToggle={() => updateSettings.mutate({ tiktokAllowComments: !(settings?.tiktokAllowComments ?? false) })}
            hint="Выключено по умолчанию — требование ревью приложения TikTok."
            warning={creatorInfo?.commentDisabled ? "запрещено настройками аккаунта" : null}
          />
          <SwitchRow
            title="Разрешить дуэты"
            on={settings?.tiktokAllowDuet ?? false}
            disabled={!!creatorInfo?.duetDisabled}
            onToggle={() => updateSettings.mutate({ tiktokAllowDuet: !(settings?.tiktokAllowDuet ?? false) })}
            hint="Выключено по умолчанию — требование ревью приложения TikTok."
            warning={creatorInfo?.duetDisabled ? "запрещено настройками аккаунта" : null}
          />
          <SwitchRow
            title="Разрешить стичи"
            on={settings?.tiktokAllowStitch ?? false}
            disabled={!!creatorInfo?.stitchDisabled}
            onToggle={() => updateSettings.mutate({ tiktokAllowStitch: !(settings?.tiktokAllowStitch ?? false) })}
            hint="Выключено по умолчанию — требование ревью приложения TikTok."
            warning={creatorInfo?.stitchDisabled ? "запрещено настройками аккаунта" : null}
          />

          <SwitchRow
            title="Коммерческий контент"
            on={brandMode !== "NONE"}
            onToggle={() => updateSettings.mutate({ tiktokBrandMode: brandMode === "NONE" ? "ORGANIC" : "NONE" })}
            hint="Выключено по умолчанию. Включайте, если ролик рекламирует товар/услугу — своё агентство или чужой бренд."
          />
          {brandMode !== "NONE" && (
            <div className="seg" role="group" aria-label="Тип коммерческого контента" style={{ marginTop: "var(--s2)" }}>
              <button type="button" aria-selected={brandMode === "ORGANIC"} onClick={() => updateSettings.mutate({ tiktokBrandMode: "ORGANIC" })}>
                Свой бренд
              </button>
              <button type="button" aria-selected={brandMode === "BRANDED"} onClick={() => updateSettings.mutate({ tiktokBrandMode: "BRANDED" })}>
                Брендированный контент
              </button>
            </div>
          )}
          {brandMode === "ORGANIC" && (
            <p className="msg" style={{ color: "var(--faint)" }}>
              Видео получит метку «Promotional content».
            </p>
          )}
          {brandMode === "BRANDED" && (
            <p className="msg" style={{ color: "var(--faint)" }}>
              Видео получит метку «Paid partnership».
            </p>
          )}

          <div className="quiet" style={{ marginTop: "var(--s3)" }}>
            <span className="dot" />
            <span className="txt">
              Публикуя, вы соглашаетесь с{" "}
              <a href="https://www.tiktok.com/legal/page/global/music-usage-confirmation/en" target="_blank" rel="noreferrer">
                TikTok Music Usage Confirmation
              </a>
              {brandMode === "BRANDED" && (
                <>
                  {" "}
                  и{" "}
                  <a href="https://www.tiktok.com/legal/page/global/bc-policy/en" target="_blank" rel="noreferrer">
                    Branded Content Policy
                  </a>
                </>
              )}
              . После публикации ролик появится в профиле через несколько минут.
            </span>
          </div>
        </>
      )}
    </>
  );
}

/**
 * Threads (Meta), 23.09.2026 — тот же рецепт разметки, что TikTokChannelSection
 * (SettingsSection -> .mod/.fld/.quiet), ничего нового не вводится. Проще
 * TikTok: нет privacy-level/allow-тумблеров и брендированного контента —
 * Threads их не спрашивает, договор задания это подтверждает.
 */
function ThreadsChannelSection() {
  const canChannels = useCan()("finance.manage");
  const { data: settings } = useSettings();
  const updateSettings = useUpdateSettings();
  const updateSecretKey = useUpdateSettings({ silent: true });
  const [searchParams, setSearchParams] = useSearchParams();
  const connectThreads = useConnectThreads();
  const disconnectThreads = useDisconnectThreads();
  const [confirmingDisconnect, setConfirmingDisconnect] = useState(false);
  const [confirmingRemoveId, setConfirmingRemoveId] = useState<string | null>(null);

  const connected = !!settings?.threadsConnectedAt;
  const { data: profile } = useThreadsProfile(connected);
  const { data: extraData, isError: extraFailed } = useThreadsAccounts(connected);
  const extraActions = useThreadsAccountActions();
  const extraAccounts = extraData?.accounts ?? [];

  /** Threads вернул человека сюда с результатом — показываем и стираем параметр
   *  из адреса, тот же приём, что у TikTok. */
  const threadsResult = searchParams.get("threads");
  useEffect(() => {
    if (!threadsResult) return;
    const next = new URLSearchParams(searchParams);
    next.delete("threads");
    next.delete("reason");
    setSearchParams(next, { replace: true });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [threadsResult]);
  const threadsNotice =
    threadsResult === "ok"
      ? { tone: "ok" as const, text: "Аккаунт Threads подключён." }
      : threadsResult === "added"
        ? { tone: "ok" as const, text: "Ещё один аккаунт Threads добавлен — его можно выбрать в «Свободных роликах»." }
      : threadsResult === "error"
        ? {
            tone: "error" as const,
            text:
              searchParams.get("reason") === "state"
                ? "Подтверждение устарело или подделано — нажмите «Подключить» ещё раз."
                : searchParams.get("reason") === "not-configured"
                  ? "Не заполнены App ID и App Secret Threads выше."
                  : searchParams.get("reason") === "cancelled"
                    ? "Подключение отменено — в Threads не подтвердили доступ."
                    : decodeURIComponent(searchParams.get("reason") || "Не удалось подключить аккаунт Threads."),
          }
        : null;

  const avatarUrl = profile?.avatarUrl ?? settings?.threadsAvatarUrl ?? null;
  const username = profile?.username ?? settings?.threadsUsername ?? null;
  const connectedAt = profile?.connectedAt ?? settings?.threadsConnectedAt ?? null;
  const tokenExpiresAt = profile?.tokenExpiresAt ?? settings?.threadsTokenExpiresAt ?? null;

  return (
    <>
      <div className="quiet">
        <span className="dot" />
        <span className="txt">
          App ID и секрет берутся в Meta App Dashboard → приложение → Threads API (это не Facebook App ID). Пока
          приложение не прошло App Review, публиковать можно только от аккаунтов, добавленных «Threads testers».
        </span>
      </div>
      <PlainSetting
        title="App ID"
        description="Идентификатор приложения из use case «Threads API». Не секрет."
        placeholder="App ID"
        value={settings?.threadsAppId ?? ""}
        pending={updateSettings.isPending}
        onSave={(v) => updateSettings.mutate({ threadsAppId: v })}
      />
      <SecretKeyEditor
        title="App Secret"
        description="Секрет того же приложения — из той же карточки в Meta App Dashboard."
        placeholder="App Secret"
        configured={settings ? !!settings.threadsAppSecretMasked : undefined}
        masked={settings?.threadsAppSecretMasked}
        source={settings?.threadsAppSecretSource ?? null}
        onSave={(v) => updateSecretKey.mutateAsync({ threadsAppSecret: v })}
        onClear={() => updateSecretKey.mutateAsync({ threadsAppSecret: "" })}
      />

      {threadsNotice && (
        <div className={threadsNotice.tone === "error" ? "quiet crit" : "quiet"} role="status" style={{ marginTop: "var(--s2)" }}>
          <span className={threadsNotice.tone === "error" ? "dot crit" : "dot ok"} />
          <span className="txt">{threadsNotice.text}</span>
        </div>
      )}
      {connectThreads.isError && (
        <div className="quiet crit" role="alert" style={{ marginTop: "var(--s2)" }}>
          <span className="dot crit" />
          <span className="txt">
            {connectThreads.error instanceof Error ? connectThreads.error.message : "Не удалось начать подключение"}
          </span>
        </div>
      )}

      {!connected ? (
        <div className="mod" style={{ marginTop: "var(--s3)" }}>
          <div className="t">
            <b>Аккаунт не подключён</b>
            <span style={{ whiteSpace: "normal" }}>Аккаунт Threads, привязанный к нашему Instagram.</span>
          </div>
          <div className="acts" style={hideUnlessDirector(canChannels)}>
            <button
              className="pill sm"
              type="button"
              onClick={() => connectThreads.mutate()}
              disabled={connectThreads.isPending || !settings?.threadsAppId || !settings?.threadsAppSecretMasked}
              title={
                !settings?.threadsAppId || !settings?.threadsAppSecretMasked
                  ? "Сначала заполните App ID и App Secret выше"
                  : undefined
              }
            >
              <AtSign className="i" aria-hidden="true" />
              Подключить аккаунт
            </button>
          </div>
        </div>
      ) : (
        <>
          <div className="mod" style={{ marginTop: "var(--s3)" }}>
            <div className="t">
              {avatarUrl && (
                <img src={avatarUrl} alt="" width={32} height={32} style={{ borderRadius: "50%", marginBottom: "var(--s2)" }} />
              )}
              <b>{username ? `@${username}` : "Аккаунт подключён"}</b>
              <span>
                Подключён {connectedAt ? new Date(connectedAt).toLocaleString("ru-RU", { timeZone: "Asia/Dushanbe", day: "numeric", month: "short", hour: "2-digit", minute: "2-digit" }) : ""}
                {tokenExpiresAt
                  ? ` · токен до ${new Date(tokenExpiresAt).toLocaleString("ru-RU", { timeZone: "Asia/Dushanbe", day: "numeric", month: "short" })}`
                  : ""}
              </span>
            </div>
            <div className="acts" style={hideUnlessDirector(canChannels)}>
              <button className="pill ghost sm" type="button" onClick={() => setConfirmingDisconnect(true)}>
                Отключить
              </button>
            </div>
          </div>

          {(extraFailed || extraActions.toggle.isError || extraActions.remove.isError || disconnectThreads.isError) && (
            <div className="quiet crit" role="alert" style={{ marginTop: "var(--s2)" }}>
              <span className="dot crit" />
              <span className="txt">
                {disconnectThreads.error instanceof Error
                  ? disconnectThreads.error.message
                  : "Не получилось загрузить или изменить аккаунты Threads — обновите страницу."}
              </span>
            </div>
          )}

          {extraAccounts.map((acc) => (
            <div className="mod" key={acc.id} style={{ marginTop: "var(--s2)" }}>
              <div className="t">
                <b>{acc.username ? `@${acc.username}` : acc.title}</b>
                <span>
                  Дополнительный аккаунт{acc.enabled ? "" : " · выключен"}
                  {acc.tokenExpiresAt ? ` · ключ до ${new Date(acc.tokenExpiresAt).toLocaleString("ru-RU", { timeZone: "Asia/Dushanbe", day: "numeric", month: "short" })}` : ""}
                </span>
              </div>
              <div className="acts" style={hideUnlessDirector(canChannels)}>
                <button className="pill ghost sm" type="button" onClick={() => extraActions.toggle.mutate({ id: acc.id, enabled: !acc.enabled })}>
                  {acc.enabled ? "Выключить" : "Включить"}
                </button>
                <button className="pill ghost sm" type="button" onClick={() => setConfirmingRemoveId(acc.id)}>
                  Убрать
                </button>
              </div>
            </div>
          ))}

          <div className="mod" style={{ marginTop: "var(--s2)" }}>
            <div className="t">
              <b>Добавить ещё аккаунт Threads</b>
              <span style={{ whiteSpace: "normal" }}>
                Сначала откройте threads.net в этом же браузере и войдите во второй аккаунт, потом нажмите кнопку: Threads подключит тот
                аккаунт, под которым вы вошли. Между аккаунтами CRM сама держит паузу 90–240 минут и дневной потолок.
              </span>
            </div>
            <div className="acts" style={hideUnlessDirector(canChannels)}>
              <button className="pill sm" type="button" onClick={() => connectThreads.mutate()} disabled={connectThreads.isPending}>
                <AtSign className="i" aria-hidden="true" />
                Добавить аккаунт
              </button>
            </div>
          </div>

          {confirmingRemoveId && (
            <ConfirmDialog
              title="Убрать этот аккаунт Threads?"
              description="Ключ аккаунта будет стёрт из CRM. Уже вышедшие посты остаются в Threads. Подключить его можно будет заново."
              confirmLabel="Убрать"
              onConfirm={() => {
                extraActions.remove.mutate(confirmingRemoveId);
                setConfirmingRemoveId(null);
              }}
              onCancel={() => setConfirmingRemoveId(null)}
            />
          )}

          {confirmingDisconnect && (
            <ConfirmDialog
              title="Отключить Threads?"
              description="Токен доступа будет забыт (Threads не даёт его отозвать программно). Публикация новых постов в Threads остановится, ключи приложения (App ID/App Secret) сохранятся — подключить можно будет заново одной кнопкой."
              confirmLabel="Отключить"
              onConfirm={() => {
                disconnectThreads.mutate();
                setConfirmingDisconnect(false);
              }}
              onCancel={() => setConfirmingDisconnect(false)}
            />
          )}
        </>
      )}
    </>
  );
}

/**
 * РУЧНАЯ ПЕРЕДАЧА ВИДЕО МОНТАЖЁРУ ЧЕРЕЗ TELEGRAM (01.09.2026, lib/videoHandoff.ts) —
 * единственный путь подготовки ролика с 04.09.2026: можно включить его или
 * ни одного. Тумблер стоит под двумя пикерами намеренно, как и остальные развилки
 * в этом файле — сначала «кому», потом «включать ли», чтобы владелец не включил
 * рубильник, глядя на пустой выбор монтажёра.
 */
function VideoHandoffFields() {
  const { data: settings } = useSettings();
  const { data: agents } = useAgents();
  const updateSettings = useUpdateSettings();

  const handoffOn = settings?.videoHandoffEnabled ?? false;
  const montajerId = settings?.videoMontajerAgentId ?? "";
  const rawReviewOn = settings?.rawReviewRequired ?? true;
  const clipReviewOn = settings?.clipReviewEnabled ?? false;
  const clipOwnerOn = settings?.clipOwnerApproveEnabled ?? false;
  const clipOwnerHours = settings?.clipOwnerAutoPublishHours ?? 3;
  const staffClipOn = settings?.staffClipIntakeEnabled !== false;
  const queueControlOn = settings?.montajerQueueControlEnabled !== false;
  const shortMessagesOn = settings?.montajerShortMessages !== false;

  return (
    <>
      <div className="mod">
        <div className="t">
          <b>Монтажёр ручной передачи</b>
          <span style={{ whiteSpace: "normal" }}>
            Единственный, кто получает сырые ролики в очереди (строго один объект в работе одновременно). Привязывает
            личный Telegram-чат сам, в своём Профиле.
          </span>
        </div>
        <div className="acts">
          <RoyalSelect label="Монтажёр ручной передачи" className="ry-picker-field" buttonProps={{ style: { maxWidth: 220 } }} value={montajerId} onChange={(v) => updateSettings.mutate({ videoMontajerAgentId: v || null })} disabled={updateSettings.isPending}>
            <option value="">Не назначен</option>
            {(agents ?? []).map((a) => (
              <option key={a.id} value={a.id}>
                {a.fullName}
              </option>
            ))}
          </RoyalSelect>
        </div>
      </div>

      <SwitchRow
        title="Передавать сырое видео монтажёру вручную через Telegram/CRM"
        on={handoffOn}
        onToggle={() => updateSettings.mutate({ videoHandoffEnabled: !handoffOn })}
        hint={
          handoffOn
            ? "После одобрения фото и видео CRM ставит объект в очередь и отправляет сырой ролик монтажёру. Ответ тем же чатом (или загрузка через карточку объекта) публикует пост без второй модерации."
            : "CRM не передаёт сырое видео монтажёру — объект просто ждёт в очереди монтажа, ролик забирают вручную."
        }
        warning={handoffOn && !montajerId ? "Монтажёр не выбран — объекты будут копиться в очереди без единой отправки." : null}
      />

      {/* 19.11.2026, владелец: «дай монтажёру пропускать очередь кнопкой или передвигать её».
          Сервер: lib/montajerQueueControl.ts. */}
      <SwitchRow
        title="Монтажёр управляет очередью из бота"
        on={queueControlOn}
        onToggle={() => updateSettings.mutate({ montajerQueueControlEnabled: !queueControlOn })}
        hint={
          queueControlOn
            ? "В Telegram у монтажёра кнопки: пропустить объект (сделает позже или уже сделан), взять другой из очереди, передвинуть. Паузу очереди и отложенные объекты он не обходит. Снятие «уже сделан» приходит вам уведомлением."
            : "Выключено — монтажёр только смотрит очередь, порядок меняет руководитель."
        }
      />

      {/* 28.11.2026, владелец: упростить автосообщения монтажёру. Сервер: lib/montajerTexts.ts. */}
      <SwitchRow
        title="Короткие сообщения монтажёру"
        on={shortMessagesOn}
        onToggle={() => updateSettings.mutate({ montajerShortMessages: !shortMessagesOn })}
        hint={
          shortMessagesOn
            ? "Данные объекта только под первым видео, один короткий итог с кнопками, про голос сказано один раз."
            : "Выключено: монтажёр получает сообщения в прежнем, подробном виде."
        }
      />

      {/* 12.11.2026, владелец: ролик снял СММщик или другой сотрудник — он присылает его Шабнам. */}
      <SwitchRow
        title="Ролики от сотрудников через Шабнам"
        on={staffClipOn}
        onToggle={() => updateSettings.mutate({ staffClipIntakeEnabled: !staffClipOn })}
        hint={
          staffClipOn
            ? "Сотрудник присылает видео Шабнам: оно само находит объект и уходит в выпуск или монтажёру."
            : "Видео от сотрудников Шабнам не принимает как ролики объектов."
        }
      />

      {/* 25.09.2026, владелец: «выключи временно одобрение роликов от агентов —
          пусть сразу идут монтажёру». Сервер: lib/propertyReview.ts::autoApproveIfRawReviewOff. */}
      <SwitchRow
        title="Проверять фото и видео агентов перед монтажом"
        on={rawReviewOn}
        onToggle={() => updateSettings.mutate({ rawReviewRequired: !rawReviewOn })}
        hint={
          rawReviewOn
            ? "Новый объект ждёт, пока модератор одобрит фото и видео, — только потом уходит монтажёру."
            : "Выключено — объект уходит монтажёру сразу после загрузки видео. Фото и видео одобряются автоматически, модераторам ничего не приходит."
        }
      />

      {/* 25.09.2026: ролик от монтажёра — модератору в Telegram (видео с кнопками)
          и в карточку объекта. Сервер: lib/clipReview.ts. */}
      <SwitchRow
        title="Готовый ролик проверяет модератор перед публикацией (в Telegram и в карточке)"
        on={clipReviewOn}
        onToggle={() => updateSettings.mutate({ clipReviewEnabled: !clipReviewOn })}
        hint={
          clipReviewOn
            ? "Ролик от монтажёра не встаёт в расписание, пока модератор не нажмёт «Одобрить». Кто получает ролики в Telegram — включается в Профиле («Готовые ролики на проверку»)."
            : "Принятый ролик сразу встаёт в расписание публикаций — монтажёр и есть последняя проверка."
        }
      />

      {/* 11.11.2026, владелец: «все ролики что от монтажера обратно идут после
          монтажа пусть идут к своим хозяином с кнопками подтвердить», страховка —
          «автоматически поститься но не ночью с 12 по 7 утра». Сервер: lib/clipReview.ts. */}
      <SwitchRow
        title="Готовый ролик подтверждает хозяин объекта (в Telegram)"
        on={clipOwnerOn}
        onToggle={() => updateSettings.mutate({ clipOwnerApproveEnabled: !clipOwnerOn })}
        hint={
          clipOwnerOn
            ? `Ролик от монтажёра приходит только агенту, за которым объект, с кнопками «Подтвердить» и «Вернуть монтажёру»; руководству и админу в Telegram он не приходит (в карточке объекта кнопки есть). ${
                clipOwnerHours > 0
                  ? `Не ответил за ${clipOwnerHours} ч — ролик публикуется сам, но не ночью: с 00:00 до 07:00 ждёт до 07:00.`
                  : "Сам ролик не опубликуется, пока агент не решит; раз в 6 часов ему придёт напоминание."
              }`
            : "Выключено — решение по готовому ролику за руководством (переключатель выше)."
        }
      />
      {clipOwnerOn && (
        <div className="mod">
          <div className="t">
            <b>Через сколько часов публиковать без ответа</b>
            <span style={{ whiteSpace: "normal" }}>Если хозяин объекта молчит, ролик уходит в публикацию сам. «Не публиковать сам» — ролик ждёт ответа хозяина.</span>
          </div>
          <div className="acts">
            <RoyalSelect label="Через сколько часов публиковать без ответа" className="ry-picker-field" buttonProps={{ style: { maxWidth: 200 } }} value={clipOwnerHours} onChange={(v) => updateSettings.mutate({ clipOwnerAutoPublishHours: Number(v) })} disabled={updateSettings.isPending}>
              {[0, 1, 2, 3, 4, 6, 8, 12, 24].map((h) => (
                <option key={h} value={h}>
                  {h === 0 ? "Не публиковать сам" : `${h} ч`}
                </option>
              ))}
            </RoyalSelect>
          </div>
        </div>
      )}
    </>
  );
}

/**
 * РАСПИСАНИЕ ВЫХОДА РОЛИКОВ (23.09.2026, владелец: «все это должно быть в
 * настройках в дашборде»).
 *
 * До этого дня сетка была вшита в код: окно 09:00–21:00, 90 минут между
 * публикациями, часы 12–14 и 19–21. Поменять их означало выпустить новую
 * версию, а объяснить, откуда они взялись, не мог никто — это были умолчания,
 * поставленные без решения владельца.
 *
 * НИЧЕГО НЕ СЧИТАЕТ САМ: пишет поля, по которым считает сервер
 * (lib/publishScheduleRules.ts). Как расписание сложилось на самом деле, видно
 * в кабинете маркетинга → «Расписание» — там причина у каждого ролика.
 */
function PublishScheduleSection() {
  const { data: settings } = useSettings();
  const updateSettings = useUpdateSettings();

  const scheduleOn = settings?.publishScheduleEnabled ?? true;

  return (
    <SettingsSection
      icon={CalendarClock}
      title="Расписание выхода роликов"
      badge={scheduleOn ? "по расписанию" : "выходят сразу"}
    >
      <SwitchRow
        title="Расставлять ролики по времени"
        on={scheduleOn}
        onToggle={() => updateSettings.mutate({ publishScheduleEnabled: !scheduleOn })}
        hint={
          scheduleOn
            ? "Принятый от монтажёра ролик встаёт в ближайший подходящий час, а не уходит сразу. Пачка из десяти роликов не уйдёт одним залпом."
            : "Каждый принятый ролик публикуется сразу по приёму. Десять роликов подряд уйдут один за другим."
        }
      />

      {/* Источник часов выхода (тепловая карта, статистика Instagram), постоянные
          часы 12:00–14:00 и 19:00–21:00, глубина карты и опережение пика — константы
          с 01.11.2026 (apps/api/src/lib/settingsConstants.ts). */}
      <PublishWindowFields />
    </SettingsSection>
  );
}

/** «09:00» ⇄ минуты от полуночи — формат <input type="time">. */
function minToTime(min: number): string {
  const h = Math.floor(min / 60) % 24;
  const m = min % 60;
  return `${String(h).padStart(2, "0")}:${String(m).padStart(2, "0")}`;
}
function timeToMin(value: string): number | null {
  const m = /^(\d{2}):(\d{2})$/.exec(value);
  if (!m) return null;
  const min = Number(m[1]) * 60 + Number(m[2]);
  return min >= 0 && min <= 24 * 60 ? min : null;
}

function PublishWindowFields() {
  const { data: settings } = useSettings();
  const updateSettings = useUpdateSettings();

  const startMin = settings?.publishScheduleWindowStartMin ?? 9 * 60;
  const endMin = settings?.publishScheduleWindowEndMin ?? 21 * 60;
  const gapMin = settings?.publishScheduleMinGapMin ?? 90;

  return (
    <>
      <div className="mod">
        <div className="t">
          <b>Рабочее окно публикаций</b>
          <span style={{ whiteSpace: "normal" }}>
            Раньше начала и позже конца ролики не выходят: ночной пост статистически мёртв. Слот, вышедший за конец
            окна, переносится на следующий день.
          </span>
        </div>
        <div className="acts">
          <RuTimeField
            className="inp"
            style={{ maxWidth: 120 }}
            aria-label="Начало окна публикаций"
            value={minToTime(startMin)}
            disabled={updateSettings.isPending}
            onChange={(e) => {
              const min = timeToMin(e.target.value);
              if (min !== null && min !== startMin) updateSettings.mutate({ publishScheduleWindowStartMin: min });
            }}
          />
          <RuTimeField
            className="inp"
            style={{ maxWidth: 120 }}
            aria-label="Конец окна публикаций"
            value={minToTime(endMin)}
            disabled={updateSettings.isPending}
            onChange={(e) => {
              const min = timeToMin(e.target.value);
              if (min !== null && min !== endMin) updateSettings.mutate({ publishScheduleWindowEndMin: min });
            }}
          />
        </div>
      </div>

      <div className="mod">
        <div className="t">
          <b>Минимум между публикациями</b>
          <span style={{ whiteSpace: "normal" }}>
            Ровно это и не даёт пачке роликов уйти залпом. Меньше часа лента читается как рассылка, и сами площадки
            начинают придерживать отправку (TikTok отвечает на это прямой ошибкой).
          </span>
        </div>
        <div className="acts">
          <span className="nf">
            <input
              type="number"
              min={5}
              max={480}
              inputMode="numeric"
              aria-label="Минут между публикациями"
              defaultValue={gapMin}
              disabled={updateSettings.isPending}
              onBlur={(e) => {
                const n = Number(e.target.value);
                if (Number.isInteger(n) && n >= 5 && n <= 480 && n !== gapMin) {
                  updateSettings.mutate({ publishScheduleMinGapMin: n });
                }
              }}
            />
            <span className="u">минут</span>
          </span>
        </div>
      </div>

    </>
  );
}

/** Куда станция звонит сотруднику перед соединением с клиентом. */
const AGENT_DIAL_MODES = TELEPHONY_OPTIONS.asteriskAgentDialMode; // подписи — в packages/shared/src/telephonyOptions.ts, их же читает текст сервера

function AgentDialModeSetting() {
  const { data: settings } = useSettings();
  const updateSettings = useUpdateSettings();
  const mode = settings?.asteriskAgentDialMode ?? "mobile";
  const current = AGENT_DIAL_MODES.find((m) => m.value === mode);

  return (
    <div className="mod" style={{ display: "block" }}>
      <div className="t">
        <b>Куда звонить сотруднику</b>
        <span style={{ whiteSpace: "normal" }}>
          При звонке из CRM станция сначала звонит самому сотруднику, а после ответа соединяет с клиентом. Клиент в
          обоих случаях видит номер агентства, личный номер сотрудника ему не показывается.
        </span>
      </div>
      <div className="hscroll" style={{ marginTop: "var(--s2)" }}>
        <div className="seg" role="group" aria-label="Куда звонить сотруднику">
          {AGENT_DIAL_MODES.map((option) => (
            <button
              key={option.value}
              type="button"
              title={option.hint}
              aria-selected={mode === option.value}
              onClick={() => updateSettings.mutate({ asteriskAgentDialMode: option.value })}
            >
              {option.title}
            </button>
          ))}
        </div>
      </div>
      <p className="msg" style={{ color: "var(--faint)" }}>
        {current?.hint}
      </p>
    </div>
  );
}

/**
 * КРОССПОСТИНГ НА ПАРТНЁРСКИЕ СТРАНИЦЫ FACEBOOK (28.09.2026, agent brief
 * docs/agent-briefs/facebook-crosspost-28-09.md, серверная часть —
 * lib/facebookCrosspost.ts). Список id — тем же приёмом, что «Откуда станция
 * отдаёт входящие» ниже: textarea по строке, весь список виден сразу.
 *
 * Сама связь Страниц настраивается не в CRM (владелец подтверждает её один раз
 * у партнёра в Settings → Crossposting) — «Проверить» лишь показывает, какие
 * из введённых id уже подтверждены, через GET /marketing/facebook-crosspost-check.
 */
const MAX_FACEBOOK_CROSSPOST_PAGES = 20;

/** Textarea → список id: по одному в строке, пустые строки и повторы отбрасываются. */
function parseFacebookCrosspostPageIds(text: string): string[] {
  const list = text
    .split("\n")
    .map((line) => line.trim())
    .filter(Boolean);
  return [...new Set(list)];
}

interface FacebookCrosspostCheckRow {
  id: string;
  name: string | null;
  confirmed: boolean;
}

function FacebookCrosspostSetting({
  value,
  pending,
  onSave,
}: {
  value: string[];
  pending: boolean;
  onSave: (list: string[]) => void;
}) {
  const [draft, setDraft] = useState(value.join("\n"));
  const parsed = parseFacebookCrosspostPageIds(draft);
  const changed = parsed.join("\n") !== value.join("\n");
  const tooMany = parsed.length > MAX_FACEBOOK_CROSSPOST_PAGES;
  const badId = parsed.find((id) => !/^\d{5,20}$/.test(id));
  const error = tooMany
    ? `Слишком много строк: не больше ${MAX_FACEBOOK_CROSSPOST_PAGES}.`
    : badId
      ? `Id Страницы — только цифры (не похоже: «${badId}»).`
      : null;

  const [checking, setChecking] = useState(false);
  const [checkResult, setCheckResult] = useState<FacebookCrosspostCheckRow[] | null>(null);
  const [checkError, setCheckError] = useState<string | null>(null);

  const runCheck = async () => {
    setChecking(true);
    setCheckError(null);
    try {
      const res = await api<{ pages: FacebookCrosspostCheckRow[] }>("/marketing/facebook-crosspost-check");
      setCheckResult(res.pages);
    } catch (err) {
      setCheckError(err instanceof Error ? err.message : "Не удалось проверить");
      setCheckResult(null);
    } finally {
      setChecking(false);
    }
  };

  return (
    <div className={error ? "fld bad" : "fld"} style={{ marginTop: "var(--s4)" }}>
      <span className="lab">Партнёрские Страницы для кросспостинга (id по одному в строке)</span>
      <textarea
        value={draft}
        onChange={(e) => setDraft(e.target.value)}
        rows={4}
        spellCheck={false}
        placeholder={"102929531407747"}
        aria-label="Id партнёрских Страниц Facebook для кросспостинга"
      />
      <span className="msg">
        {error ??
          "Партнёр один раз подтверждает связь у себя: Настройки Страницы → Crossposting. После публикации ролика он увидит его во вкладке Crossposted videos и опубликует одной кнопкой."}
      </span>
      <div className="wrap" style={{ marginTop: "var(--s2)" }}>
        <button className="pill" type="button" onClick={() => onSave(parsed)} disabled={!changed || !!error || pending}>
          Сохранить
        </button>
        <button className="pill ghost" type="button" onClick={runCheck} disabled={checking || value.length === 0}>
          {checking ? "Проверяю…" : "Проверить"}
        </button>
      </div>
      {checkError && (
        <div className="quiet crit">
          <span className="dot crit" />
          <span className="txt">{checkError}</span>
        </div>
      )}
      {checkResult && (
        <div className="acts" style={{ flexWrap: "wrap", marginTop: "var(--s2)" }}>
          {checkResult.length === 0 && <span className="chip mute">Список пуст</span>}
          {checkResult.map((row) => (
            <span key={row.id} className={row.confirmed ? "chip ok" : "chip crit"} title={row.id}>
              <span>{row.name ?? row.id}</span>
              <span>{row.confirmed ? "подтверждена" : "не подтверждена"}</span>
            </span>
          ))}
        </div>
      )}
    </div>
  );
}

/**
 * КОНТЕКСТЫ ВХОДЯЩИХ — единственная настройка телефонии, которую задаёт не CRM,
 * а чужая система: имя контекста диалплана живёт в FreePBX и меняется без выката.
 * Один такой случай уже стоил недели потерянных входящих (11.08.2026), после чего
 * список переехал из константы в Настройки — но до сих пор задавался только
 * запросом к API, то есть для владельца был недоступен.
 *
 * Копия встроенного списка ЗДЕСЬ — намеренно текстом, а не новым роутом ради
 * четырёх слов: человеку нужно видеть, что именно работает, когда поле пусто.
 * Источник правды — apps/api/src/lib/telephony/incomingCalls.ts
 * (DEFAULT_INBOUND_CONTEXT_PREFIXES + DEFAULT_INBOUND_CONTEXTS_EXACT).
 */
const DEFAULT_INBOUND_CONTEXTS_HINT = "from-trunk, from-pstn, from-did-direct, from-sip-external, ext-queues";

/** Пределы те же, что в Zod-схеме PATCH /settings: 50 строк, 100 символов на строку. */
const MAX_INBOUND_CONTEXTS = 50;
const MAX_INBOUND_CONTEXT_LENGTH = 100;

/** Один чат из ответа GET /marketing/telegram-chats-check. */
interface TelegramChatCheckResult {
  chatId: string;
  title: string | null;
  canWrite: boolean;
  error?: string;
}

/**
 * ДОПОЛНИТЕЛЬНЫЕ ЧАТЫ TELEGRAM (26.09.2026, «ролик уходит в несколько
 * Telegram-групп»). Текстом, по строке на чат — тот же формат, что у
 * InboundContextsSetting ниже: значение вводят один раз, но переносят его
 * глазами из чужого списка, textarea читается целиком. Сервер сам разбирает,
 * чистит и проверяет формат (lib/telegramChats.ts::parseTelegramChatIds) —
 * здесь дублировать регулярки незачем, только показать сохранённый текст и
 * кнопку «Проверить» (GET /marketing/telegram-chats-check — тот же
 * getChat/getChatMember, что суточная самопроверка).
 */
function TelegramExtraChatsSetting({
  value,
  pending,
  onSave,
}: {
  value: string;
  pending: boolean;
  onSave: (value: string | null) => void;
}) {
  const [draft, setDraft] = useState(value);
  // Тот же приём, что PlainSetting ниже (аудит 22.08.2026, раунд 6): черновик
  // догоняет сервер, пока человек не начал печатать, иначе пустой первый ответ
  // навсегда перекрывает то, что реально сохранено.
  const touched = useRef(false);
  useEffect(() => {
    if (!touched.current) setDraft(value);
  }, [value]);

  const [checking, setChecking] = useState(false);
  const [checkResult, setCheckResult] = useState<{ configured: boolean; chats: TelegramChatCheckResult[] } | null>(null);
  const [checkError, setCheckError] = useState<string | null>(null);

  const changed = draft !== value;

  async function handleCheck() {
    setChecking(true);
    setCheckError(null);
    try {
      setCheckResult(await api<{ configured: boolean; chats: TelegramChatCheckResult[] }>("/marketing/telegram-chats-check"));
    } catch (err) {
      setCheckError(err instanceof Error ? err.message : "Не удалось проверить");
    } finally {
      setChecking(false);
    }
  }

  return (
    <div className="fld" style={{ marginTop: "var(--s4)" }}>
      <span className="lab">Дополнительные группы и каналы</span>
      <textarea
        value={draft}
        onChange={(e) => {
          touched.current = true;
          setDraft(e.target.value);
        }}
        rows={4}
        spellCheck={false}
        placeholder={"-1001234567890\n@my_realty_group"}
        aria-label="Дополнительные чаты Telegram"
      />
      <span className="msg">
        Добавьте бота в группу с правом писать и вставьте номер чата (у групп он начинается с -100) или @имя, по одному в строке. Основной канал выше
        остаётся как есть.
      </span>
      <div className="wrap" style={{ marginTop: "var(--s2)" }}>
        <button
          className="pill"
          type="button"
          onClick={() => {
            touched.current = false;
            onSave(draft.trim() ? draft : null);
          }}
          disabled={!changed || pending}
        >
          Сохранить
        </button>
        <button className="pill ghost" type="button" onClick={handleCheck} disabled={checking}>
          {checking ? "Проверяем…" : "Проверить"}
        </button>
      </div>
      {checkError && (
        <div className="quiet warn">
          <span className="dot warn" />
          <span className="txt">{checkError}</span>
        </div>
      )}
      {checkResult && (
        <div className="quiet" style={{ marginTop: "var(--s2)" }}>
          <span className="txt">
            {checkResult.chats.length === 0
              ? "Дополнительных чатов не настроено — сохраните список выше и нажмите «Проверить» ещё раз."
              : checkResult.chats
                  .map(
                    (c) =>
                      `${c.title ?? c.chatId}: ${c.canWrite ? "бот может писать" : `не может писать (${c.error ?? "неизвестная причина"})`}`
                  )
                  .join("; ")}
          </span>
        </div>
      )}
    </div>
  );
}

/** Текст textarea → список контекстов: по одному в строке, пустые строки и повторы отбрасываются. */
function parseInboundContexts(text: string): string[] {
  const list = text
    .split("\n")
    .map((line) => line.trim())
    .filter(Boolean);
  return [...new Set(list)];
}


/**
 * ГРУППЫ FACEBOOK ДЛЯ РУЧНОЙ РАЗДАЧИ (28.09.2026, docs/agent-briefs/facebook-groups-share-28-09.md).
 * Тот же формат, что InboundContextsSetting — textarea по строке, «Сохранить» —
 * только строка вида «Название | ссылка», а не голый контекст. Пределы те же,
 * что в Zod-схеме PATCH /settings (routes/settings.ts): 50 строк, 300 символов.
 */
const MAX_SHARE_GROUPS = 50;
const MAX_SHARE_GROUP_LENGTH = 300;

function FacebookGroupsSetting({
  value,
  pending,
  onSave,
}: {
  value: string[];
  pending: boolean;
  onSave: (list: string[]) => void;
}) {
  const [draft, setDraft] = useState(value.join("\n"));
  const parsed = draft
    .split("\n")
    .map((line) => line.trim())
    .filter(Boolean);
  const changed = parsed.join("\n") !== value.join("\n");
  const tooMany = parsed.length > MAX_SHARE_GROUPS;
  const tooLong = parsed.find((entry) => entry.length > MAX_SHARE_GROUP_LENGTH);
  const badLine = parsed.find((entry) => !entry.includes("|") || entry.split("|")[1]?.trim().length === 0);
  const error = tooMany
    ? `Слишком много строк: не больше ${MAX_SHARE_GROUPS}.`
    : tooLong
      ? `Слишком длинная строка: не больше ${MAX_SHARE_GROUP_LENGTH} символов.`
      : badLine
        ? `Формат строки: «Название | ссылка». Не хватает разделителя «|» или ссылки: «${badLine}».`
        : null;

  return (
    <div className={error ? "fld bad" : "fld"} style={{ marginTop: "var(--s4)" }}>
      <span className="lab">Группы для раздачи</span>
      <textarea
        value={draft}
        onChange={(e) => setDraft(e.target.value)}
        rows={4}
        spellCheck={false}
        placeholder={"Недвижимость Душанбе | https://www.facebook.com/groups/123456789\nКупи-продай квартиры | https://www.facebook.com/groups/987654321"}
        aria-label="Группы Facebook для раздачи объектов"
      />
      <span className="msg">
        {error ??
          "Публикует человек: CRM копирует текст и открывает группу. Текст для каждой группы свой, чтобы Facebook не считал спамом. По одной группе в строке."}
      </span>
      <div className="wrap" style={{ marginTop: "var(--s2)" }}>
        <button className="pill" type="button" onClick={() => onSave(parsed)} disabled={!changed || !!error || pending}>
          Сохранить
        </button>
      </div>
      <div className="quiet">
        <span className="dot" />
        <span className="txt">
          {value.length === 0
            ? "Список пуст — блок «Раздать по группам Facebook» в карточке объекта и строка в утренней сводке директора не показываются."
            : `Групп в списке: ${value.length}.`}
        </span>
      </div>
    </div>
  );
}

/** Обычное (несекретное) поле настройки с кнопкой сохранения. Разметка — `.fld`
 *  эталона: подпись `.lab`, поле, пояснение `.msg`. */
export function PlainSetting({
  title,
  description,
  placeholder,
  value,
  pending,
  onSave,
}: {
  title: string;
  description: string;
  placeholder: string;
  value: string;
  pending: boolean;
  onSave: (value: string) => void;
}) {
  /**
   * ЧЕРНОВИК ДОГОНЯЕТ СЕРВЕР, ПОКА ЧЕЛОВЕК НЕ НАЧАЛ ПРАВИТЬ (аудит 22.08.2026,
   * раунд 6). Это была НАСТОЯЩАЯ ПОТЕРЯ НАСТРОЕК, а не только косметика.
   *
   * `useState(value)` берёт значение ОДИН раз при монтировании. Вкладка
   * рисуется раньше, чем приходит ответ `/settings`, то есть первым значением
   * почти всегда была пустая строка — и она оставалась в поле навсегда, даже
   * когда настройки приезжали. Дальше `changed` считался как «пусто ≠
   * act_751587752930155» → кнопка «Сохранить» АКТИВНА, и один клик записывал
   * пустую строку поверх рабочего идентификатора кабинета, адреса ARI, логина
   * AMI, номера страницы Facebook и так далее.
   *
   * Зависимость — на СТРОКУ `value`, а не на объект настроек: объект
   * пересоздаётся каждые 25 секунд опросом (queryClient.ts), и эффект по нему
   * стирал бы набранное посреди слова. Тот же приём уже стоит в BotTab.tsx.
   * `touched` дополнительно запирает синхронизацию, как только человек начал
   * печатать: пришедший в этот момент ответ сервера не должен трогать его текст.
   */
  const [draft, setDraft] = useState(value);
  const [touched, setTouched] = useState(false);
  useEffect(() => {
    if (!touched) setDraft(value);
  }, [value, touched]);
  const changed = draft.trim() !== value;
  return (
    <div className="fld" style={{ marginTop: "var(--s4)" }}>
      <span className="lab">{title}</span>
      <input
        value={draft}
        onChange={(e) => {
          setTouched(true);
          setDraft(e.target.value);
        }}
        placeholder={placeholder}
        aria-label={title}
      />
      <span className="msg">{description}</span>
      <div className="wrap" style={{ marginTop: "var(--s2)" }}>
        <button
          className="pill"
          type="button"
          onClick={() => {
            onSave(draft.trim());
            // Сохранили — снова следуем за сервером: ответ подтвердит записанное,
            // а чужая правка того же поля больше не будет заблокирована.
            setTouched(false);
          }}
          disabled={!touched || !changed || pending}
        >
          Сохранить
        </button>
      </div>
    </div>
  );
}

/**
 * «ЧЕРЕЗ СКОЛЬКО ЧАСОВ ПОСЛЕ ОДОБРЕНИЯ» — фото-посты (28.09.2026, agent-brief.md).
 * Тот же приём, что у «Минимум между публикациями» в PublishScheduleSection ниже:
 * обычный `<input type="number">` с фиксацией на `onBlur`, без черновика/кнопки —
 * значение маленькое и меняется редко, лишний «Сохранить» здесь не нужен.
 */
function PhotoPostAfterHoursField({ value, pending, onSave }: { value: number; pending: boolean; onSave: (hours: number) => void }) {
  return (
    <div className="mod" style={{ marginTop: "var(--s2)" }}>
      <div className="t">
        <b>Через сколько часов после одобрения</b>
        <span>Ролик обычно успевает за сутки — фото-пост не обгоняет его совсем свежим объектам.</span>
      </div>
      <div className="acts">
        <span className="nf">
          <input
            type="number"
            min={1}
            max={720}
            inputMode="numeric"
            aria-label="Часов после одобрения"
            defaultValue={value}
            disabled={pending}
            onBlur={(e) => {
              const n = Number(e.target.value);
              if (Number.isInteger(n) && n >= 1 && n <= 720 && n !== value) onSave(n);
            }}
          />
          <span className="u">часов</span>
        </span>
      </div>
    </div>
  );
}

/** «Через N дней» / «не больше N раз» — те же два числовых поля рядом, что
 *  просит задание §3 (28.09.2026, agent-brief.md reposts-digests). */
function RepostRulesFields({
  afterDays,
  maxRounds,
  pending,
  onSaveAfterDays,
  onSaveMaxRounds,
}: {
  afterDays: number;
  maxRounds: number;
  pending: boolean;
  onSaveAfterDays: (days: number) => void;
  onSaveMaxRounds: (rounds: number) => void;
}) {
  return (
    <div className="mod" style={{ marginTop: "var(--s2)" }}>
      <div className="t">
        <b>Через сколько дней и сколько раз</b>
        <span>Каждый круг — новый текст, а при снижении цены с прошлого показа — крючок про новую цену.</span>
      </div>
      <div className="acts">
        <span className="nf">
          <input
            type="number"
            min={1}
            max={180}
            inputMode="numeric"
            aria-label="Через сколько дней"
            defaultValue={afterDays}
            disabled={pending}
            onBlur={(e) => {
              const n = Number(e.target.value);
              if (Number.isInteger(n) && n >= 1 && n <= 180 && n !== afterDays) onSaveAfterDays(n);
            }}
          />
          <span className="u">дней</span>
        </span>
        <span className="nf">
          <input
            type="number"
            min={1}
            max={20}
            inputMode="numeric"
            aria-label="Не больше раз"
            defaultValue={maxRounds}
            disabled={pending}
            onBlur={(e) => {
              const n = Number(e.target.value);
              if (Number.isInteger(n) && n >= 1 && n <= 20 && n !== maxRounds) onSaveMaxRounds(n);
            }}
          />
          <span className="u">раз максимум</span>
        </span>
      </div>
    </div>
  );
}

const WEEKDAY_NAMES = ["воскресенье", "понедельник", "вторник", "среда", "четверг", "пятница", "суббота"];

/** День недели (0-6, как Date#getDay) и час по Душанбе — та же пара полей,
 *  что у ежедневной подборки сторис выше, плюс выбор дня. */
function DigestScheduleFields({
  weekday,
  hour,
  pending,
  onSaveWeekday,
  onSaveHour,
}: {
  weekday: number;
  hour: number;
  pending: boolean;
  onSaveWeekday: (weekday: number) => void;
  onSaveHour: (hour: number) => void;
}) {
  // Выбранный день виден сразу, не ждёт ответа сервера (как у родного списка с defaultValue); пришёл новый — берём его.
  const [day, setDay] = useState(weekday);
  useEffect(() => setDay(weekday), [weekday]);
  return (
    <div className="mod" style={{ marginTop: "var(--s2)" }}>
      <div className="t">
        <b>День и час публикации</b>
        <span>По времени Душанбе.</span>
      </div>
      <div className="acts">
        <span className="nf">
          <RoyalSelect
            label="День недели"
            value={day}
            disabled={pending}
            onChange={(v) => {
              const n = Number(v);
              setDay(n);
              if (n !== weekday) onSaveWeekday(n);
            }}
          >
            {WEEKDAY_NAMES.map((name, idx) => (
              <option key={idx} value={idx}>
                {name}
              </option>
            ))}
          </RoyalSelect>
        </span>
        <span className="nf">
          <input
            type="number"
            min={0}
            max={23}
            inputMode="numeric"
            aria-label="Час публикации (Душанбе)"
            defaultValue={hour}
            disabled={pending}
            onBlur={(e) => {
              const n = Number(e.target.value);
              if (Number.isInteger(n) && n >= 0 && n <= 23 && n !== hour) onSaveHour(n);
            }}
          />
          <span className="u">час (Душанбе)</span>
        </span>
      </div>
    </div>
  );
}

/**
 * ПРОВЕРКА СТАТИСТИКИ INSTAGRAM (21.09.2026). Права на статистику выдаются в
 * кабинете Meta, а видно ли их маркеру — знает только сервер: маркер хранится
 * зашифрованным, и с рабочего места его никто не читает. Кнопка спрашивает
 * сервер и показывает ответ словами, а не кодом ошибки Meta.
 */
function InstagramInsightsTestButton({ configured }: { configured: boolean }) {
  const test = useTestInstagramInsights();
  const result = test.data;
  return (
    <div className="wrap" style={{ marginTop: "var(--s4)" }}>
      <button className="pill ghost" type="button" onClick={() => test.mutate()} disabled={!configured || test.isPending}>
        {test.isPending ? "Проверяю…" : "Проверить статистику"}
      </button>
      {result && (
        <span className={result.ok ? "saved on" : "saved"} style={result.ok ? undefined : { color: "var(--crit)" }}>
          {result.ok
            ? `Статистика доступна${result.username ? ` для ${result.username}` : ""}: часов с числами — ${result.hours ?? 0}`
            : (result.error ?? "Статистика недоступна")}
        </span>
      )}
      {result?.source && (
        <span className="saved">
          Проверен маркер аккаунта «{result.source}» из списка выше — это поле сейчас запасное.
        </span>
      )}
      {!configured && (
        <span className="saved">Сначала добавьте аккаунт Instagram в список выше или сохраните маркер Instagram.</span>
      )}
    </div>
  );
}

/** Кнопка «Проверить связь» с сервером Asterisk ARI — использует уже СОХРАНЁННЫЕ
 *  креды (см. POST /settings/asterisk-test), не то, что сейчас в полях формы выше. */
function AsteriskTestButton({ configured }: { configured: boolean }) {
  const test = useTestAsteriskConnection();
  return (
    <>
      <div className="wrap" style={{ marginTop: "var(--s4)" }}>
        <button className="pill ghost" type="button" onClick={() => test.mutate()} disabled={!configured || test.isPending}>
          {test.isPending ? "Проверяю…" : "Проверить связь"}
        </button>
        {test.data && (
          <span className={test.data.ok ? "saved on" : "saved"} style={test.data.ok ? undefined : { color: "var(--crit)" }}>
            {test.data.ok ? `Связь есть, Asterisk ${test.data.version ?? ""}` : test.data.error}
          </span>
        )}
      </div>
      {!configured && (
        <div className="quiet">
          <span className="dot" />
          <span className="txt">Заполните и сохраните URL, логин и пароль выше.</span>
        </div>
      )}
      {test.isError && (
        <div className="quiet crit" role="alert">
          <span className="dot crit" />
          <span className="txt">Не удалось проверить связь</span>
        </div>
      )}
    </>
  );
}

/**
 * ФИД КАТАЛОГА META ДЛЯ РЕКЛАМЫ (Advantage+ catalog ads, home_listings, 28.09.2026).
 *
 * Реклама сама (кабинет, бюджет, включить показы) — дело владельца в Commerce
 * Manager, наша часть только фид: тумблер и одноразовая ссылка с ключом, тем же
 * приёмом, что и ключ станции подсказок ниже («показывается один раз, дальше
 * только маска» — CallWhisperSetting). Счётчик в бейдже — сколько объектов
 * реально уйдёт в CSV прямо сейчас (GET /marketing/meta-catalog-feed/status).
 */
function MetaCatalogFeedSection() {
  const { data: settings } = useSettings();
  const updateSettings = useUpdateSettings();
  const { data: status } = useMetaCatalogFeedStatus();
  const rotateKey = useRotateMetaCatalogFeedKey();
  const [issued, setIssued] = useState<{ key: string; url: string | null } | null>(null);
  const [copied, setCopied] = useState(false);

  const enabled = settings?.metaCatalogFeedEnabled ?? false;

  async function copy(text: string) {
    try {
      await navigator.clipboard.writeText(text);
      setCopied(true);
      setTimeout(() => setCopied(false), 2000);
    } catch {
      // Буфер обмена недоступен — ссылка всё равно видна текстом, можно скопировать руками.
    }
  }

  async function rotate() {
    const result = await rotateKey.mutateAsync();
    setIssued(result);
    if (result.url) void copy(result.url);
  }

  return (
    <SettingsSection
      icon={Megaphone}
      title="Фид каталога для рекламы Meta"
      badge={enabled ? `в фиде ${status?.count ?? "…"} объектов` : "выключено"}
    >
      <SwitchRow
        title="Отдавать фид каталога"
        on={enabled}
        hint={
          enabled
            ? "Meta забирает CSV по ссылке ниже раз в час — все объекты в продаже уходят в Advantage+ catalog ads."
            : "Ссылка ниже отвечает 404 всем, даже с верным ключом."
        }
        onToggle={() => updateSettings.mutate({ metaCatalogFeedEnabled: !enabled })}
      />

      {enabled && (
        <div className="card flat">
          <div className="sec-h stack">
            <h2>Ссылка на фид</h2>
            <span className="note">
              Commerce Manager → Каталоги → Недвижимость → Источники данных → Запланированный фид: вставьте ссылку,
              обновление раз в час.
            </span>
          </div>
          <div className="wrap" style={{ marginTop: "var(--s3)" }}>
            <button className="pill ghost sm" type="button" onClick={rotate} disabled={rotateKey.isPending}>
              {settings?.metaCatalogFeedKeyMasked ? "Обновить ключ" : "Сгенерировать ключ"}
            </button>
            {settings?.metaCatalogFeedKeyMasked && !issued && (
              <span className="saved">
                Ключ {settings.metaCatalogFeedKeyMasked}. Показать ссылку снова нельзя — только выпустить новую.
              </span>
            )}
          </div>
          {issued?.url && (
            <div className="quiet crit">
              <span className="dot crit" />
              <span className="txt">
                Скопируйте сейчас — второй раз ссылка не показывается.{" "}
                <code style={{ wordBreak: "break-all" }}>{issued.url}</code>
              </span>
              <button className="pill ghost sm" type="button" onClick={() => copy(issued.url as string)}>
                {copied ? "Скопировано" : "Скопировать"}
              </button>
            </div>
          )}
          {issued && !issued.url && (
            <div className="quiet crit">
              <span className="dot crit" />
              <span className="txt">
                Ключ выпущен, но на сервере не настроен CRM_PUBLIC_URL — полную ссылку собрать не удалось. Соберите
                вручную: .../api/v1/public/meta-catalog/home-listings.csv?key={issued.key}
              </span>
            </div>
          )}
        </div>
      )}
    </SettingsSection>
  );
}

/**
 * УПРАВЛЕНИЕ СТАНЦИЕЙ (AMI) — второй доступ к той же АТС, и это не дубль настройки.
 *
 * Через ARI (выше) CRM ЗВОНИТ: набирает, сбрасывает, слушает события. Менять
 * поведение станции он не умеет вовсе. Всё, ради чего заведён этот раздел, —
 * правило «если оператор не ответил», кнопка «отошёл» и чёрный список — делается
 * только через AMI. Без него телефония работает как раньше, но перечисленное
 * остаётся недоступным, и интерфейс обязан объяснять это, а не молчать.
 *
 * Адрес не спрашивается намеренно: станция одна, хост берётся из адреса ARI. Два
 * поля с одним адресом рано или поздно разъезжаются руками.
 */
function AmiSection() {
  const { data: settings } = useSettings();
  const updateSettings = useUpdateSettings();
  // silent: пароль ниже — SecretKeyEditor со своей плашкой, Логин/Порт рядом остаются на тосте.
  const updateSecretKey = useUpdateSettings({ silent: true });
  const test = useTestAsteriskAmi();
  const configured = !!settings?.asteriskAmiConfigured;

  return (
    <SettingsSection icon={Server} title="Управление станцией из CRM (AMI)" badge={configured ? "настроено" : "не настроено"}>
      <div className="quiet">
        <span className="dot" />
        <span className="txt">
          Отдельный доступ к той же АТС (интерфейс управления, порт 5038). Нужен, чтобы менять настройки телефонии
          отсюда: куда уводить непринятый звонок, кто из операторов сейчас на месте, какие номера считать спамом.
          Звонки работают и без него.
        </span>
      </div>
      <div className="quiet warn">
        <span className="dot warn" />
        <span className="txt">
          Пользователя для CRM заводят на станции с урезанными правами — без доступа к её командной строке. Иначе одна
          дыра в CRM означает угнанную телефонию агентства.
        </span>
      </div>

      <PlainSetting
        title="Логин"
        description="Пользователь из manager.conf на станции — тот, что заведён специально для CRM."
        placeholder="royalhome-crm"
        value={settings?.asteriskAmiUsername ?? ""}
        pending={updateSettings.isPending}
        onSave={(v) => updateSettings.mutate({ asteriskAmiUsername: v })}
      />

      <SecretKeyEditor
        title="Пароль"
        description="Пароль того же пользователя. Хранится в базе зашифрованным."
        placeholder="Пароль пользователя AMI"
        configured={settings ? !!settings.asteriskAmiPasswordMasked : undefined}
        masked={settings?.asteriskAmiPasswordMasked}
        source={settings?.asteriskAmiPasswordMasked ? "settings" : null}
        onSave={(v) => updateSecretKey.mutateAsync({ asteriskAmiPassword: v })}
        onClear={() => updateSecretKey.mutateAsync({ asteriskAmiPassword: "" })}
      />

      {/* Порт AMI (5038) — константа с 01.11.2026 (apps/api/src/lib/settingsConstants.ts). */}

      <div className="wrap" style={{ marginTop: "var(--s4)" }}>
        <button className="pill ghost" type="button" onClick={() => test.mutate()} disabled={!configured || test.isPending}>
          {test.isPending ? "Проверяю…" : "Проверить и применить"}
        </button>
        {test.data && (
          <span className={test.data.ok ? "saved on" : "saved"} style={test.data.ok ? undefined : { color: "var(--crit)" }}>
            {test.data.ok ? "Связь есть, настройки записаны в станцию" : test.data.error}
          </span>
        )}
      </div>
      {!configured && (
        <div className="quiet">
          <span className="dot" />
          <span className="txt">Заполните логин и пароль выше — адрес берётся из настроек ARI.</span>
        </div>
      )}
      {test.isError && (
        <div className="quiet crit" role="alert">
          <span className="dot crit" />
          <span className="txt">Не удалось проверить связь</span>
        </div>
      )}
    </SettingsSection>
  );
}

// LiveVoiceSection/LiveVoiceOutboundTestCall переехали в BotTab.tsx (13.09.2026,
// см. комментарий у места их прежнего рендера выше). PlainSetting ниже
// экспортирован — BotTab его импортирует, чтобы не заводить вторую копию.

/*
 * Раздела «Звонки прямо в браузере» здесь больше нет (владелец 18.08.2026).
 * Браузерный софтфон удалён целиком вместе с рабочим местом оператора входящих:
 * звонки уходят прямо агентам на мобильный, куда дозванивается станция. Настройки
 * адреса соединения и передатчика звука обслуживали только его, и без трубки в
 * браузере настраивать ими нечего.
 */


/**
 * «Входящие звонки» — рабочее место оператора, настраиваемое без правки кода.
 *
 * Владелец 10.08.2026: входящие принимает один админ (Нурмухаммад), позже операторов
 * станет больше. Поэтому здесь СПИСОК СОТРУДНИКОВ, а не роль: роль означает права в
 * CRM, а не то, у кого на столе звонит телефон, и наём оператора не должен требовать
 * выката кода.
 *
 * Переадресация тут только ЗАПИСЫВАЕТСЯ. Уводит звонок сама АТС (Fail Over очереди),
 * и это не упрощение, а замысел: правило обязано срабатывать именно тогда, когда CRM
 * недоступна — иначе лежащая CRM утащила бы за собой и телефонию.
 */
/** Три настройки рабочего места оператора — списком, с текстом на каждое положение. */
const INCOMING_TOGGLES = [
  {
    field: "incomingAutoCreateClient",
    title: "Заводить карточку по незнакомому номеру",
    onHint: "Звонок с номера, которого нет в базе, сразу становится карточкой клиента.",
    offHint: "Такие звонки остаются только в журнале входящих (курьеры, реклама).",
  },
  {
    field: "incomingAssignOnQualify",
    title: "Передавать агенту сразу после выбора типа обращения",
    onHint: "Как только оператор выбрал тип обращения, карточка уходит агенту очередью по KPI.",
    offHint: "Карточка ждёт, пока руководитель назначит ответственного сам.",
  },
  {
    field: "incomingPanelEnabled",
    title: "Показывать окно оператора во время разговора",
    onHint: "Пока идёт разговор, оператор видит звонящего и может записать обращение.",
    offHint: "Звонки по-прежнему записываются в журнал, но окна во время разговора не будет.",
  },
  {
    field: "incomingPushEnabled",
    title: "Присылать уведомление о звонке на телефон",
    onHint: "Оператор узнаёт о звонке, даже когда CRM закрыта: уведомление приходит на телефон и на компьютер.",
    offHint: "О звонке можно узнать только в открытой CRM или по звонящей трубке.",
  },
] as const;

/**
 * ЧАСЫ ПРИЁМА ВХОДЯЩИХ.
 *
 * Отдельно от «Рабочих часов» в разделе «Команда»: те решают, когда готовый лид
 * уходит агенту, эти — когда CRM вправе поднимать оператора уведомлением. Сведи их
 * в одну настройку — и сдвиг рабочего дня агентства молча переставил бы смену
 * оператора, а понять это по названию «рабочие часы» человек не может.
 *
 * Сохраняем ПО УХОДУ ИЗ ПОЛЯ, а не на каждое нажатие: у поля времени стрелки и
 * посегментный ввод, и сохранение на каждое изменение отправило бы «09:00 → 00:00 →
 * 04:00 → 04:30» — три запроса, из которых два записывают бессмыслицу.
 */
function IncomingHoursSetting() {
  const { data: settings } = useSettings();
  const updateSettings = useUpdateSettings();
  const on = settings?.incomingHoursEnabled ?? false;
  const start = settings?.incomingHoursStart ?? "09:00";
  const end = settings?.incomingHoursEnd ?? "21:00";

  const save = (field: "incomingHoursStart" | "incomingHoursEnd", value: string) => {
    // Пустое поле (человек стёр время и ушёл) не сохраняем: пустая граница
    // означала бы «неизвестно когда», а настройка обязана иметь ответ всегда.
    if (!/^([01]\d|2[0-3]):[0-5]\d$/.test(value)) return;
    if (value === (field === "incomingHoursStart" ? start : end)) return;
    updateSettings.mutate({ [field]: value });
  };

  return (
    <>
      <SwitchRow
        title="Часы уведомлений о пропущенных звонках"
        on={on}
        hint={
          on
            ? `Пуш о пропущенном звонке (агенту и руководителю) приходит с ${start} до ${end}. В остальное время звонок записывается в журнал молча. Сами звонки станция принимает круглосуточно.`
            : "Пуш о пропущенном звонке приходит круглосуточно. Сами звонки эта настройка не трогает."
        }
        onToggle={() => updateSettings.mutate({ incomingHoursEnabled: !on })}
      />
      {on && (
        <div className="mod">
          <div className="t">
            <b>Когда присылать уведомления</b>
            <span>Границы понимают окно через полночь.</span>
          </div>
          <div className="acts">
            {(
              [
                { field: "incomingHoursStart", label: "Уведомлять с", value: start },
                { field: "incomingHoursEnd", label: "Уведомлять до", value: end },
              ] as const
            ).map(({ field, label, value }) => (
              <span className="nf" key={field}>
                <RuTimeField
                  defaultValue={value}
                  key={value}
                  onBlur={(e) => save(field, e.target.value)}
                  disabled={updateSettings.isPending}
                  aria-label={label}
                  style={{ width: 112 }}
                />
              </span>
            ))}
          </div>
        </div>
      )}
      <div className="quiet">
        <span className="dot" />
        <span className="txt">
          Это не «Рабочие часы» из раздела «Сотрудники»: те определяют, когда заявка уходит агенту и когда консультант
          на телефоне отвечает сразу. Здесь — только когда CRM беспокоит пушем о пропущенном звонке. На станцию,
          очередь, ночное правило и консультанта эти часы не влияют. Журнал входящих ведётся круглосуточно, и задача
          перезвонить по пропущенному ставится в любое время.
        </span>
      </div>
    </>
  );
}

function IncomingCallsSection() {
  const { data: settings } = useSettings();
  const updateSettings = useUpdateSettings();
  return (
    <SettingsSection icon={PhoneIncoming} title="Входящие звонки">
      {/* Списка «Кто принимает входящие» здесь больше нет (владелец 18.08.2026):
          роль оператора входящих отменена целиком. Звонки уходят прямо агентам, а
          карточка и тип обращения заводятся автоматически из расшифровки разговора —
          отмечать, кому показывать окно разбора, стало нечего и незачем. Всё, что
          ниже, работает на самой станции и от оператора никогда не зависело. */}
      <div className="quiet">
        <span className="dot" />
        <span className="txt">
          Клиент, которого нет в базе, заводится карточкой в момент звонка. Тип обращения CRM определяет сама по
          расшифровке разговора, после чего клиент уходит агенту обычной очередью по KPI.
        </span>
      </div>

      {/* Тумблеры, а не галочки: настройка вступает в силу сразу, а галочка
          обещает «ещё где-то нажать Сохранить» — такой кнопки здесь нет. */}
      {INCOMING_TOGGLES.map(({ field, title, onHint, offHint }) => {
        const on = settings?.[field] ?? true;
        return (
          <SwitchRow
            key={field}
            title={title}
            on={on}
            hint={on ? onHint : offHint}
            onToggle={() => updateSettings.mutate({ [field]: !on })}
          />
        );
      })}

      {/*
        ВЫБОРА ЗДЕСЬ БОЛЬШЕ НЕТ — И ЭТО НАПИСАНО ВИДИМЫМ ТЕКСТОМ (разбор 30.08.2026).

        Раньше стояли переключатели «Другое / Покупатель». При значении «Покупатель»
        КАЖДЫЙ отвеченный звонок и каждое сообщение автоответчика становилось
        карточкой покупателя, то есть лидом в раздаче агентам ещё до всякой
        квалификации. Возможность убрана и на сервере: схема настроек принимает
        только «OTHER» (routes/settings.ts), а чтение отдаёт «OTHER» при любом
        содержимом колонки (lib/telephony/incomingSettings.ts).

        Серых переключателей вместо этого не оставляем: неактивный элемент управления
        читается как «у вас нет прав», а причина здесь совсем другая — так решено.
        Поэтому вместо выбора стоит строка, объясняющая, почему выбирать нечего.
      */}
      <div className="grp-lab">Тип карточки до разбора</div>
      <div className="quiet">
        <span className="dot" />
        <span className="txt">
          Входящий звонок всегда попадает в «Прочие обращения» — агенту он раздаётся только после разбора, когда
          понятно, покупатель это или продавец. Иначе заявкой становился бы каждый звонок, включая ошибочные и
          сообщения автоответчика.
        </span>
      </div>

      <IncomingHoursSetting />

      {/* Контексты диалплана входящих — константа с 01.11.2026 (встроенный набор,
          apps/api/src/lib/telephony/incomingCalls.ts). */}

      <PrimaryTargetSetting />

      <NoAnswerRuleSetting />

      <RouteToAgentSetting />

      <RoutingModeSetting />

      <MissedCallSetting />
    </SettingsSection>
  );
}




/**
 * ВЕСЬ КАТАЛОГ ГОЛОСОВ GEMINI (13.09.2026, «полный выбор голосов») — 30 штук.
 * С 02.10.2026 — из общей таблицы packages/shared/src/geminiVoices.ts вместе с
 * полом голоса: сервер по той же таблице велит роботу говорить о себе в роде
 * голоса, а здесь пол виден в выпадающем списке. Живой голос по телефону
 * выбирает из этого полного списка (BotTab.tsx), подсказка агенту — из
 * проверенной четвёрки выше.
 */
export const GEMINI_VOICE_CATALOG = GEMINI_VOICES.map((v) => ({
  value: v.value,
  title: `${v.value} — ${v.character}, ${voiceGenderLabel(v.gender)}`,
}));

interface CallWhisperStatus {
  hasStationToken: boolean;
  stationFetchedAt: string | null;
  ready: number;
  readyIncoming: number;
  readyOutgoing: number;
  longestMs: number | null;
  sample: { text: string; durationMs: number; direction: string; language: string } | null;
}

function CallWhisperSetting() {
  const { data: settings } = useSettings();
  const updateSettings = useUpdateSettings();
  const [issuedToken, setIssuedToken] = useState<string | null>(null);
  const [tokenPending, setTokenPending] = useState(false);

  const enabled = settings?.callWhisperEnabled ?? false;
  const onIncoming = settings?.callWhisperIncoming ?? true;
  const onOutgoing = settings?.callWhisperOutgoing ?? false;

  const { data: status } = useQuery<CallWhisperStatus>({
    queryKey: ["call-whisper"],
    queryFn: () => api<CallWhisperStatus>("/settings/call-whisper"),
    // Обновляется фоновой озвучкой и заходами станции — обе снаружи этого экрана.
    refetchInterval: enabled ? 30_000 : false,
  });

  const issueToken = async () => {
    setTokenPending(true);
    try {
      const result = await api<{ token: string }>("/settings/call-whisper/token", { method: "POST" });
      setIssuedToken(result.token);
    } finally {
      setTokenPending(false);
    }
  };

  return (
    <SettingsSection icon={Volume2} title="Подсказка агенту о звонящем" badge={enabled ? "звучит" : "выключена"}>
      <SwitchRow
        title="Подсказка агенту перед соединением"
        on={enabled}
        hint={
          enabled
            ? "Прежде чем соединить, станция говорит агенту в ухо, кто звонит. Клиент этого не слышит — он слушает гудки."
            : "Агент берёт трубку, не зная, с кем будет говорить."
        }
        onToggle={() => updateSettings.mutate({ callWhisperEnabled: !enabled })}
      />

      {enabled && (
        <>
          <SwitchRow
            title="На входящих звонках"
            on={onIncoming}
            hint={onIncoming ? "Клиент звонит — агент слышит, кто это, ещё до «алло»." : "На входящих подсказка не звучит."}
            onToggle={() => updateSettings.mutate({ callWhisperIncoming: !onIncoming })}
          />
          <SwitchRow
            title="На исходящих звонках"
            on={onOutgoing}
            hint={
              onOutgoing
                ? "Когда агент звонит сам — короткое напоминание, кому именно. Полезно при звонках по задачам."
                : "Агент сам выбрал, кому звонит, — подсказка не нужна. Требует отдельной правки на АТС."
            }
            onToggle={() => updateSettings.mutate({ callWhisperOutgoing: !onOutgoing })}
          />

          {/* Состав фразы, язык (русский) и голос (Achernar) — константы с 01.11.2026
              (apps/api/src/lib/settingsConstants.ts). Язык сотрудника — в его карточке. */}

          <div className="card flat">
            <div className="sec-h stack">
              <h2>Станция</h2>
              <span className="note">
                {status?.ready
                  ? `Готово подсказок: ${status.ready} (входящих ${status.readyIncoming}, исходящих ${status.readyOutgoing}).`
                  : "Подсказки ещё не озвучены — фоновая озвучка проходит раз в пять минут."}
                {status?.longestMs ? ` Самая длинная — ${(status.longestMs / 1000).toFixed(1)}\u00a0с.` : ""}
              </span>
            </div>
            <div className="quiet">
              <span className={status?.stationFetchedAt ? "dot ok" : "dot warn"} />
              <span className="txt">
                {status?.stationFetchedAt
                  ? `Станция забирала файлы ${new Date(status.stationFetchedAt).toLocaleString("ru-RU", { timeZone: "Asia/Dushanbe" })}.`
                  : "Станция за файлами ещё не приходила — проверьте скрипт и ключ на АТС (инструкция у администратора)."}
              </span>
            </div>
            <div className="wrap" style={{ marginTop: "var(--s3)" }}>
              <button className="pill ghost sm" type="button" onClick={issueToken} disabled={tokenPending}>
                {status?.hasStationToken ? "Выдать новый ключ станции" : "Выдать ключ станции"}
              </button>
              {status?.hasStationToken && !issuedToken && (
                <span className="saved">Ключ выдан. Показать его снова нельзя — только заменить.</span>
              )}
            </div>
            {issuedToken && (
              <div className="quiet crit">
                <span className="dot crit" />
                <span className="txt">
                  Скопируйте сейчас — второй раз ключ не показывается. Вставить в скрипт на АТС:{" "}
                  <code style={{ wordBreak: "break-all" }}>{issuedToken}</code>
                </span>
              </div>
            )}
          </div>
        </>
      )}
    </SettingsSection>
  );
}


/**
 * НОЧНОЙ РЕЖИМ (владелец 14.08.2026: «когда нас нет — звук автоответчика»).
 *
 * В нерабочее время очередь операторов пропускается вовсе: звонить в пустой офис —
 * значит заставить клиента слушать музыку впустую. Исполняет станция (правило
 * работает и при лежащей CRM), границы понимают окно через полночь.
 */
const NIGHT_ACTIONS = [
  { value: "none", title: "Как днём", hint: "Ночного режима нет — звонки идут в очередь круглосуточно." },
  {
    value: "forward",
    title: "Сразу дежурному",
    hint: "Без очереди — на номер дежурного из правила выше.",
  },
  {
    value: "voicemail",
    title: "Сразу автоответчик",
    hint: "Приветствие, сигнал, запись. Утром сообщение уже в CRM: карточка, расшифровка, задача перезвонить.",
  },
] as const;

/**
 * КОНСУЛЬТАНТ ПЕРЕКРЫВАЕТ ПРАВИЛА НИЖЕ (аудит роботов, Д23, 02.10.2026).
 *
 * Пока на входящих включён консультант (ИИ), станция читает режим консультанта
 * ПЕРЕД ночным правилом и правилом «если оператор не ответил» и уводит звонок к
 * нему (ops/asterisk/extensions_custom.conf, ветка `ai`): оба правила не
 * срабатывают, хотя в форме выглядят рабочими. Ночь для консультанта — не
 * «Нерабочее время» отсюда, а рабочие часы из «Сотрудники → Когда лиды уходят
 * агентам» (Settings.workHoursStart/End). Только подпись: поведение станции не
 * меняется. Не видно, если консультант выключен.
 */
function ConsultantOverridesNotice({ rule }: { rule: "night" | "noAnswer" }) {
  const { data: settings } = useSettings();
  const mode = settings?.liveVoiceInboundMode ?? "off";
  // Три состояния (lib/consultantInbound.ts): консультант не выбран — подписи нет;
  // выбран, но не может брать трубку (нет адреса/порта звука на сервере — аудит
  // 02.10.2026, п. 5 — или на станции старый диалплан без его ветки) — правила ниже
  // работают, и плашка «не действует» была бы ложью, поэтому честно говорим обратное.
  const state = consultantInboundState(settings);
  if (state === "off" || !settings) return null;
  if (state === "blocked") {
    return (
      <div className="quiet">
        <span className="dot" />
        <span className="txt">{CONSULTANT_BLOCKED_NOTE}</span>
      </div>
    );
  }
  const start = settings.workHoursStart;
  const end = settings.workHoursEnd;
  return (
    <div className="quiet warn" role="status">
      <span className="dot warn" />
      <span className="txt">
        {rule === "night"
          ? mode === "always"
            ? "Сейчас это правило не действует: на входящих включён консультант (ИИ), он отвечает на каждый звонок первым, в том числе ночью."
            : `Сейчас это правило не действует: на входящих включён консультант (ИИ), и звонок идёт к нему. Ночью он берёт трубку сразу — по рабочим часам из «Сотрудники → Когда заявки уходят агентам» (вне ${start}–${end}), а не по границам ниже.`
          : mode === "always"
            ? "Сейчас это правило не действует: на входящих включён консультант (ИИ), он отвечает на каждый звонок первым."
            : "Сейчас это правило не действует: на входящих включён консультант (ИИ). Оператору звонят столько секунд, сколько задано в «ИИ-ассистент → Живой голос по телефону», потом трубку берёт консультант."}{" "}
        Чтобы вернуть это правило, выберите «Не берёт» в «ИИ-ассистент → Живой голос по телефону».
      </span>
    </div>
  );
}

function NightModeSetting() {
  const { data: settings } = useSettings();
  const updateSettings = useUpdateSettings();
  const action = settings?.incomingNightAction ?? "none";
  const current = NIGHT_ACTIONS.find((o) => o.value === action);

  return (
    <SettingsSection icon={PhoneIncoming} title="Нерабочее время" badge={current?.title}>
      <ConsultantOverridesNotice rule="night" />
      <div className="quiet">
        <span className="dot" />
        <span className="txt">
          Ночью и в выходные часы операторов в офисе нет — звонок не ждёт очередь, а сразу идёт по этому правилу.
          Выполняет станция.
        </span>
      </div>

      <div className="seg" role="group" aria-label="Что делать в нерабочее время">
        {NIGHT_ACTIONS.map((option) => (
          <button
            key={option.value}
            type="button"
            title={option.hint}
            aria-selected={action === option.value}
            onClick={() => updateSettings.mutate({ incomingNightAction: option.value })}
          >
            {option.title}
          </button>
        ))}
      </div>
      <div className="quiet">
        <span className="dot" />
        <span className="txt">{current?.hint}</span>
      </div>

      {action !== "none" && (
        <div className="mod">
          <div className="t">
            <b>Границы нерабочего времени</b>
            <span>Окно через полночь считается правильно.</span>
          </div>
          <div className="acts">
            <TimeField
              label="Нерабочее время с"
              value={settings?.incomingNightStart ?? "21:00"}
              onSave={(v) => updateSettings.mutate({ incomingNightStart: v })}
            />
            <TimeField
              label="Нерабочее время до"
              value={settings?.incomingNightEnd ?? "09:00"}
              onSave={(v) => updateSettings.mutate({ incomingNightEnd: v })}
            />
          </div>
        </div>
      )}
      {action === "forward" && !(settings?.incomingForwardPhone ?? "").trim() && (
        <div className="quiet warn">
          <span className="dot warn" />
          <span className="txt">
            Не указан номер дежурного (правило «Если оператор не ответил») — ночью правило не действует, звонки пойдут
            как днём.
          </span>
        </div>
      )}
    </SettingsSection>
  );
}

/** Поле времени ЧЧ:ММ — сохраняет по уходу из поля, встроенная проверка браузера. */
function TimeField({ label, value, onSave }: { label: string; value: string; onSave: (v: string) => void }) {
  return (
    <span className="nf">
      <RuTimeField
        defaultValue={value}
        aria-label={label}
        onBlur={(e) => e.target.value && e.target.value !== value && onSave(e.target.value)}
        style={{ width: 112 }}
      />
    </span>
  );
}

/** «7,2 ГБ», «0,6 МБ», «10 ГБ»: десятичная запятая, лишний «,0» отброшен. */
function trafficVolumeLabel(mb: number): string {
  const inGb = mb >= 1024;
  const text = (inGb ? mb / 1024 : mb).toFixed(1).replace(/.0$/, "").replace(".", ",");
  return `${text} ${inGb ? "ГБ" : "МБ"}`;
}

/**
 * ТРАФИК СТАНЦИИ ЗА МЕСЯЦ. Станция ходит к CRM по платному каналу (≈100 сомони за
 * 10 ГБ), поэтому владелец видит расход здесь, а не узнаёт из счёта. Предупреждение
 * директору при 70 и 90 % уходит отдельно, в журнал (cron «telephony-station-traffic»).
 */
function StationTrafficRow() {
  const { data, isLoading } = useStationTraffic();
  const traffic = data?.stationTraffic ?? null;
  const pct = traffic ? Math.round(traffic.pct) : 0;
  const tone = traffic && traffic.pct >= 90 ? "crit" : traffic && traffic.pct >= 70 ? "warn" : null;
  return (
    <div className="quiet">
      <span className="dot" />
      <span className="txt">
        {isLoading
          ? "Трафик станции за месяц: загружаем…"
          : traffic
            ? `Трафик станции за месяц: ${trafficVolumeLabel(traffic.usedMb)} из ${trafficVolumeLabel(traffic.limitMb)} (${pct} %)`
            : "Трафик станции за месяц: нет данных"}
      </span>
      {tone && <span className={`chip ${tone}`}>{tone === "crit" ? "лимит почти исчерпан" : "больше 70 % лимита"}</span>}
    </div>
  );
}

/**
 * ЗВУКИ ТЕЛЕФОНИИ. Файл сохраняется в CRM, а станция забирает его сама в течение
 * пяти минут (у CRM нет записи на диск АТС, и не должно быть). Поэтому честная
 * подпись «заработает в течение 5 минут», а не мгновенное «готово».
 */
function TelephonyAudioSetting() {
  return (
    <SettingsSection icon={Volume2} title="Звуки телефонии">
      <div className="quiet">
        <span className="dot" />
        <span className="txt">mp3 или wav. Станция подхватывает новый файл в течение пяти минут.</span>
      </div>
      <AudioUploadRow kind="moh" title="Музыка ожидания" hint="Играет клиенту, пока он ждёт оператора в очереди." />
      <AudioUploadRow
        kind="queue"
        title="Приветствие очереди"
        hint="Играет до соединения с оператором. Например: «Оставайтесь на линии — соединяем вас с оператором»."
      />
      <AudioUploadRow
        kind="greeting"
        title="Приветствие автоответчика"
        hint="Например: «Вы позвонили в Royal Home. Оставьте сообщение после сигнала — мы перезвоним»."
      />
      <AudioUploadRow
        kind="agentDeclined"
        title="«Агент вам перезвонит»"
        hint="Играет клиенту, если его закреплённый агент явно отклонил звонок или занят (см. «Сколько звонить агенту»). Например: «Ваш агент сейчас не может ответить, он вам перезвонит». После этого звонок всё равно уходит в общую очередь — на всякий случай, если перезвонить не получится."
      />
    </SettingsSection>
  );
}

/*
 * Отсюда убраны «Звук и вибрация на входящий звонок» и «Кнопка „Позвонить через
 * мобильный“ при плохой связи» (18.08.2026): звонок играл в браузере на входящий
 * софтфона, а кнопка жила в панели управления браузерной трубкой. Софтфона больше
 * нет — включать и выключать было бы нечего. Звуки САМОЙ СТАНЦИИ (музыка ожидания,
 * приветствие автоответчика) остались выше, в TelephonyAudioSetting: они играют
 * клиенту на линии и к браузеру отношения не имеют.
 */

/** «сегодня в 14:05» — коротко, без даты, если файл свежий. Всё по Душанбе
 *  (lib/date.ts): экран директорский, открывается и из поездок — по поясу
 *  устройства подпись врала и про день, и про час (26.08.2026). */
function uploadedWhen(iso: string): string {
  const time = dushanbeTime(iso);
  const sameDay = dushanbeDayKey(iso) === dushanbeTodayKey();
  return sameDay ? `сегодня в ${time}` : `${dushanbeDate(iso)} в ${time}`;
}

function AudioUploadRow({
  kind,
  title,
  hint,
}: {
  kind: "moh" | "greeting" | "queue" | "agentDeclined";
  title: string;
  hint: string;
}) {
  const [state, setState] = useState<"idle" | "busy" | "done" | "error">("idle");
  const [message, setMessage] = useState<string | null>(null);
  const inputRef = useRef<HTMLInputElement>(null);
  const { data: status } = useTelephonyAudioStatus();
  const qc = useQueryClient();
  const current = status?.[kind] ?? null;

  async function handleFile(file: File) {
    setState("busy");
    setMessage(null);
    try {
      const form = new FormData();
      form.append("audio", file);
      await api(`/settings/telephony-audio/${kind}`, { method: "POST", body: form, isForm: true });
      // «Что сейчас лежит» обязано обновиться сразу — иначе видно только собственный
      // тост, а строка «сейчас: …» ниже осталась бы от предыдущей загрузки.
      await qc.invalidateQueries({ queryKey: ["telephony-audio"] });
      setState("done");
      setMessage("Загружено и приведено к формату станции — подхватит в течение 5 минут.");
    } catch (err) {
      setState("error");
      setMessage(err instanceof Error ? err.message : "Не удалось загрузить");
    }
  }

  return (
    <div className="mod">
      <div className="t">
        <b>{title}</b>
        <span style={{ whiteSpace: "normal" }}>{hint}</span>
      </div>
      <div className="acts">
        <input
          ref={inputRef}
          type="file"
          accept="audio/mpeg,audio/wav,.mp3,.wav"
          style={{ display: "none" }}
          onChange={(e) => {
            const f = e.target.files?.[0];
            if (f) void handleFile(f);
            e.target.value = "";
          }}
        />
        <button className="pill ghost sm" type="button" onClick={() => inputRef.current?.click()} disabled={state === "busy"}>
          {state === "busy" ? "Загружаю…" : "Загрузить файл"}
        </button>
      </div>
      {/* Честное состояние сервера, а не только память браузера: без него после
          перезагрузки страницы владелец не мог узнать, лежит ли файл вообще.
          Устаревший mp3 (загрузка до 15.08.2026) станции недоступен — она ходит
          только за .wav. Раньше строка ниже писала «файл загружен» и в этом
          случае, из-за чего поломку нельзя было увидеть с экрана вообще. */}
      {current?.stale ? (
        <p className="msg">Файл в устаревшем формате — станция его не забирает. Загрузите заново, чтобы заработало.</p>
      ) : (
        <p className="msg" style={{ color: "var(--faint)" }}>
          {current ? `Сейчас: файл загружен ${uploadedWhen(current.uploadedAt)}` : "Сейчас: играет штатная мелодия станции"}
        </p>
      )}
      {message && (
        <p className="msg" style={{ color: state === "error" ? "var(--crit)" : "var(--ok)" }}>
          {message}
        </p>
      )}
    </div>
  );
}

/**
 * ЕСЛИ ОПЕРАТОР НЕ ОТВЕТИЛ — главная дыра телефонии до 13.08.2026.
 *
 * Очередь на станции устроена так, что клиент попадает в неё, даже когда все
 * операторы офлайн (а вечером офлайн все), и не выходит оттуда никогда: слушает
 * музыку, пока не бросит трубку. Ни звонка дежурному, ни сообщения, ни следа —
 * потерянный клиент, о котором никто не узнал.
 *
 * Теперь правило выбирается здесь, а исполняет его САМА СТАНЦИЯ (CRM только
 * кладёт значения в её базу). Так и задумано: правило обязано работать именно
 * тогда, когда CRM недоступна — упал контейнер, оборвался туннель, идёт выкат.
 */
/**
 * КУДА ИДЁТ ВХОДЯЩИЙ В ПЕРВУЮ ОЧЕРЕДЬ (решение владельца 21.08.2026: «Нурмухаммаду
 * пусть ничего не идёт, звонок прямо на 44 650-14-14 идёт на SIP»).
 *
 * Исполняет станция, как и правило ниже: CRM кладёт внутренний номер в её базу,
 * диалплан читает значение на каждом звонке. Отдельного «выключателя» на станции
 * нет намеренно — режим задаётся самим номером, иначе появилось бы состояние
 * «режим включён, номера нет», в котором звонок уходит в тишину.
 */
const PRIMARY_TARGETS = TELEPHONY_OPTIONS.incomingPrimaryTarget;

function PrimaryTargetSetting() {
  const { data: settings } = useSettings();
  const updateSettings = useUpdateSettings();
  const target = settings?.incomingPrimaryTarget ?? "queue";
  const extension = settings?.incomingPrimaryExtension ?? "";
  const amiReady = !!settings?.asteriskAmiConfigured;
  const current = PRIMARY_TARGETS.find((o) => o.value === target);

  return (
    <>
      <div className="grp-lab">Куда идёт входящий звонок</div>
      <div className="quiet">
        <span className="dot" />
        <span className="txt">Решает станция, а не CRM: правило действует и тогда, когда CRM недоступна.</span>
      </div>
      {settings?.liveVoiceInboundMode === "always" && <ConsultantOverrideNote />}

      <div className="seg" role="group" aria-label="Куда идёт входящий звонок">
        {PRIMARY_TARGETS.map((option) => (
          <button
            key={option.value}
            type="button"
            title={option.hint}
            aria-selected={target === option.value}
            onClick={() => updateSettings.mutate({ incomingPrimaryTarget: option.value })}
          >
            {option.title}
          </button>
        ))}
      </div>
      <div className="quiet">
        <span className="dot" />
        <span className="txt">{current?.hint}</span>
      </div>

      {/* Условный рендер, а не hidden: класс flex перебивает [hidden] — грабля этого проекта. */}
      {target === "extension" && (
        <>
          <PlainSetting
            key={extension}
            title="Внутренний номер аппарата"
            description="Номер, заведённый на станции. Например, 1021 — софтфон в телефоне директора."
            placeholder="1021"
            value={extension}
            pending={updateSettings.isPending}
            onSave={(v) => updateSettings.mutate({ incomingPrimaryExtension: v.replace(/\D/g, "") })}
          />
          {!extension.trim() && (
            <div className="quiet warn">
              <span className="dot warn" />
              <span className="txt">
                Пока номер не указан, звонки идут операторам, как раньше: звонить некуда — это хуже прежнего поведения.
              </span>
            </div>
          )}
          {!amiReady && (
            <div className="quiet warn">
              <span className="dot warn" />
              <span className="txt">Правило не доедет до станции: не настроено управление станцией (раздел выше).</span>
            </div>
          )}
        </>
      )}
    </>
  );
}

const NO_ANSWER_ACTIONS = TELEPHONY_OPTIONS.incomingNoAnswerAction;

function NoAnswerRuleSetting() {
  const { data: settings } = useSettings();
  const updateSettings = useUpdateSettings();
  const action = settings?.incomingNoAnswerAction ?? "none";
  const seconds = settings?.incomingNoAnswerSeconds ?? 20;
  const phone = settings?.incomingForwardPhone ?? "";
  const needsPhone = action === "forward" || action === "both";
  const amiReady = !!settings?.asteriskAmiConfigured;
  const current = NO_ANSWER_ACTIONS.find((o) => o.value === action);

  return (
    <>
      <div className="grp-lab">Если оператор не ответил</div>
      <ConsultantOverridesNotice rule="noAnswer" />
      <div className="quiet">
        <span className="dot" />
        <span className="txt">
          Выполняет станция, а не CRM: правило должно срабатывать и тогда, когда CRM недоступна.
        </span>
      </div>

      <div className="hscroll">
        <div className="seg" role="group" aria-label="Если оператор не ответил">
          {NO_ANSWER_ACTIONS.map((option) => (
            <button
              key={option.value}
              type="button"
              title={option.hint}
              aria-selected={action === option.value}
              onClick={() => updateSettings.mutate({ incomingNoAnswerAction: option.value })}
            >
              {option.title}
            </button>
          ))}
        </div>
      </div>
      <div className="quiet">
        <span className="dot" />
        <span className="txt">{current?.hint}</span>
      </div>

      {/* Условный рендер, а не hidden: правило [hidden] лежит в слое base и класс
          flex его перебивает — блок остался бы видимым (грабля этого проекта). */}
      {action !== "none" && (
        <>
          <SecondsSetting
            key={seconds}
            value={seconds}
            pending={updateSettings.isPending}
            onSave={(v) => updateSettings.mutate({ incomingNoAnswerSeconds: v })}
          />
          {needsPhone && (
            <PlainSetting
              title="Кто принимает звонки, когда никто не взял"
              description="Номер этого человека, обычно мобильный. Станция переводит звонок на него. В CRM по этому номеру ищется работающий сотрудник с внутренним номером: ему идут просьбы клиентов «позвоните мне» и перезвоны по пропущенным. Не нашёлся: берётся «Дежурный оператор обратных звонков» из настроек бота."
              placeholder="+992 XX XXX XX XX"
              value={phone}
              pending={updateSettings.isPending}
              onSave={(v) => updateSettings.mutate({ incomingForwardPhone: v })}
            />
          )}
          {needsPhone && !phone.trim() && (
            <div className="quiet warn">
              <span className="dot warn" />
              <span className="txt">
                Пока номер не указан, правило не действует: станция оставит звонок в очереди, как раньше.
              </span>
            </div>
          )}
          {!amiReady && (
            <div className="quiet warn">
              <span className="dot warn" />
              <span className="txt">Правило не доедет до станции: не настроено управление станцией (раздел выше).</span>
            </div>
          )}
        </>
      )}
    </>
  );
}

/** Сколько секунд звонок ждёт оператора. Отдельным полем — у него свой предел и свой смысл. */
/**
 * «Звонок известного клиента — сразу его агенту» (решение владельца 16.08.2026,
 * прямая отмена правила «входящие только оператору» от 08.08.2026).
 *
 * ВЫКЛЮЧЕНО ПО УМОЛЧАНИЮ и включается здесь же, одним тумблером: возможность
 * трогает живую телефонию, по которой приходит каждый лид агентства, и владельцу
 * нужен способ выключить её в ту же секунду, если она поведёт себя не так.
 *
 * Про запасной путь сказано прямо: запись голосовой почты исполняет СТАНЦИЯ, а не
 * очередь операторов (владелец 29.08.2026 — звонок известного клиента в очередь не
 * уходит ни при каком исходе). Человек, читающий эту настройку, должен понимать,
 * что при выключенной CRM клиент всё равно попадёт к оператору по обычному приёму,
 * — иначе тумблер выглядит страшнее, чем он есть.
 */
function RouteToAgentSetting() {
  const { data: settings } = useSettings();
  const updateSettings = useUpdateSettings();
  const on = settings?.incomingRouteToAssignedAgent ?? false;
  const seconds = settings?.incomingRouteRingSeconds ?? 150;
  const amiReady = !!settings?.asteriskAmiConfigured;
  const consultant = consultantInboundState(settings) === "active";
  const fallbackWord = consultant ? "трубку берёт консультант" : "переходит на голосовую почту";

  return (
    <>
      <SwitchRow
        title="Звонок известного клиента — сразу его агенту"
        on={on}
        hint={
          on
            ? seconds === 0
              ? "Станция звонит ответственному, пока клиент сам не положит трубку — дальше звонок никуда не переходит."
              : `Станция звонит ответственному ${seconds} с; не взял — ${fallbackWord}, в очередь операторов не уходит.`
            : "Все входящие идут в общую очередь операторов, как раньше."
        }
        onToggle={() => updateSettings.mutate({ incomingRouteToAssignedAgent: !on })}
      />

      {/* Условный рендер, а не hidden: правило [hidden] лежит в слое base и класс
          flex его перебивает — блок остался бы видимым (грабля этого проекта). */}
      {on && (
        <>
          <SwitchRow
            title="Перезвон клиента из Корзины — тому, кто ему звонил"
            on={settings?.incomingArchiveCallbackEnabled ?? false}
            hint={
              settings?.incomingArchiveCallbackEnabled
                ? "Клиент, которому РОП звонила из Корзины, перезвонил в течение 3 суток: звонок идёт только ей. Занята — клиент ждёт; не взяла — её мобильный, потом автоответчик и пуш ей. Оператору не уходит."
                : "Такой звонок идёт оператору, как у незнакомого номера."
            }
            onToggle={() => updateSettings.mutate({ incomingArchiveCallbackEnabled: !(settings?.incomingArchiveCallbackEnabled ?? false) })}
          />
          <RingSecondsSetting
            key={seconds}
            value={seconds}
            consultant={consultant}
            pending={updateSettings.isPending}
            onSave={(v) => updateSettings.mutate({ incomingRouteRingSeconds: v })}
          />
          <div className="quiet">
            <span className="dot" />
            <span className="txt">
              Переводятся только звонки клиентов, которых агент уже принял в работу. Незнакомый номер, карточка без
              ответственного, карточка из Корзины и закрытая сделка идут в очередь как раньше. Нет связи с трубкой
              агента — звоним ему на мобильный, тем же путём, что и при звонке из карточки.
            </span>
          </div>
          {!amiReady && (
            <div className="quiet warn">
              <span className="dot warn" />
              <span className="txt">Перевод не заработает: не настроено управление станцией (раздел выше).</span>
            </div>
          )}
          <div className="quiet warn">
            <span className="dot warn" />
            <span className="txt">
              Требует настройки на самой АТС (контекст royalhome-agent-route). Пока её нет, CRM ничего не переводит и
              пишет об этом в «Здоровье системы» — звонки при этом не теряются.
            </span>
          </div>
        </>
      )}
    </>
  );
}

/**
 * КАК МАРШРУТИЗИРОВАТЬ НЕЗНАКОМЫЙ ЗВОНОК — ЗАГОТОВКА НА БУДУЩЕЕ (владелец 20.08.2026).
 *
 * Список вариантов, которые обсуждались: очередь по KPI (как у лидов из чата),
 * возврат отдельной роли оператора, голосовое меню («нажмите 1 для продажи, 2
 * для покупки…»). Каждый требует своей настройки диалплана на станции — работы,
 * которую делает не выкат CRM, а тот, у кого есть доступ к FreePBX (см.
 * ROUTE_CONTEXT в inboundRouting.ts — та же история).
 *
 * «Звонить сразу всем агентам» в списке НЕ БЫЛО и не будет: владелец предложил
 * это же 18.08.2026, но в тот же день 20.08.2026 передумал — агенты путают
 * такой звонок со своим собственным клиентом (телефон звонит у всех разом, и
 * непонятно, кому он на самом деле адресован, пока не возьмёшь трубку). Решение
 * не «пока не сделано», а «решили не делать» — не предлагать эту идею снова.
 *
 * Переключатель ЗДЕСЬ ничего не включает на линии сам по себе: он лишь
 * запоминает намерение и кладёт его в базу станции (AstDB, как и правило "если
 * оператор не ответил"), чтобы будущий диалплан мог его прочитать, не дожидаясь
 * ещё одного выката. `live: true` — варианты, которые станция реально исполняет
 * прямо сейчас. Честность подписи важнее удобства: тумблер, который выглядит
 * включённым, но ничего не делает, — хуже отсутствующего.
 *
 * "kpi_queue" И "dedicated_operator" ПОЛУЧИЛИ `live: true` 20.08.2026:
 * отдельная настройка станции им НЕ понадобилась — оба уводят незнакомый
 * звонок через ТОТ ЖЕ контекст `royalhome-agent-route` (AMI Redirect), которым
 * уже пользуется перевод известному клиенту, просто выбирают агента иначе:
 * "kpi_queue" — лучшим по Royal Score (lib/telephony/kpiQueueRouting.ts,
 * `pickAgentForLead`, тот же алгоритм, что у лидов из чата), "dedicated_operator"
 * — по календарной ротации списка ниже (lib/telephony/dutyRosterRouting.ts).
 * "ivr_menu" — единственный, кому диалплан правда нужен (DTMF-меню).
 */
const ROUTING_MODES = TELEPHONY_OPTIONS.incomingRoutingMode.map((o) => ({ ...o, live: o.value !== "ivr_menu" }));

function RoutingModeSetting() {
  const { data: settings } = useSettings();
  const updateSettings = useUpdateSettings();
  const mode = settings?.incomingRoutingMode ?? "assigned_then_forward";
  const amiReady = !!settings?.asteriskAmiConfigured;
  const current = ROUTING_MODES.find((o) => o.value === mode);

  return (
    <>
      <div className="grp-lab">Как маршрутизировать незнакомый звонок</div>
      <div className="quiet">
        <span className="dot" />
        <span className="txt">
          «Очередь по KPI» и «Дежурный по очереди» уже работают — переиспользуют тот же перевод, что и «своему
          агенту». «Голосовое меню» ждёт отдельной настройки станции.
        </span>
      </div>

      <div className="hscroll">
        <div className="seg" role="group" aria-label="Как маршрутизировать незнакомый звонок">
          {ROUTING_MODES.map((option) => (
            <button
              key={option.value}
              type="button"
              title={option.hint}
              aria-selected={mode === option.value}
              // «Скоро» — не выбирается: станция этот режим не исполняет, а выбор
              // уезжал в неё через AMI (routingModeSync.ts) как рабочий.
              disabled={!option.live && mode !== option.value}
              onClick={() => updateSettings.mutate({ incomingRoutingMode: option.value })}
            >
              {option.title}
              {!option.live && <span className="n">скоро</span>}
            </button>
          ))}
        </div>
      </div>
      <div className="quiet">
        <span className={current?.live ? "dot" : "dot warn"} />
        <span className="txt">
          {current?.hint}
          {current && !current.live ? " Пока не работает на линии: настройка станции ещё не сделана." : ""}
        </span>
      </div>

      {mode !== "assigned_then_forward" && !amiReady && (
        <div className="quiet warn">
          <span className="dot warn" />
          <span className="txt">Выбор не доедет до станции: не настроено управление станцией (раздел выше).</span>
        </div>
      )}

      {mode === "dedicated_operator" && <DutyRosterSetting />}
    </>
  );
}

/**
 * СПИСОК ДЕЖУРНЫХ — порядок в списке и есть порядок ротации (владелец 20.08.2026).
 * Кто дежурит сегодня, сервер считает сам по календарному дню (Душанбе) — здесь
 * только порядок; никакого «курсора» или «кто дежурил вчера» хранить не нужно.
 * Показываем только активных сотрудников — уволенного агента в списке дежурных
 * сервер тоже пропустит (agent_not_found в журнале), но заводить его туда заново
 * незачем.
 */
function DutyRosterSetting() {
  const { data: settings } = useSettings();
  const updateSettings = useUpdateSettings();
  const { data: agents } = useAgents();
  const roster = settings?.incomingDutyAgentIds ?? [];

  const byId = new Map((agents ?? []).map((a) => [a.id, a]));
  const available = (agents ?? []).filter((a) => a.isActive && !roster.includes(a.id));

  const save = (next: string[]) => updateSettings.mutate({ incomingDutyAgentIds: next });
  const move = (index: number, delta: number) => {
    const next = [...roster];
    const target = index + delta;
    if (target < 0 || target >= next.length) return;
    [next[index], next[target]] = [next[target], next[index]];
    save(next);
  };
  const remove = (index: number) => save(roster.filter((_, i) => i !== index));

  return (
    <>
      <div className="grp-lab">Список дежурных, по порядку</div>
      <div className="quiet">
        <span className="dot" />
        <span className="txt">
          Кто дежурит сегодня, считается по календарному дню — сам список только задаёт порядок ротации. Пустой список
          — дежурить некому, звонок остаётся на прежнем дежурном номере.
        </span>
      </div>

      {roster.length === 0 && (
        <div className="quiet warn">
          <span className="dot warn" />
          <span className="txt">Список пуст — добавьте хотя бы одного сотрудника.</span>
        </div>
      )}

      <div className="list">
        {roster.map((agentId, index) => {
          const agent = byId.get(agentId);
          return (
            <div className="row" key={agentId}>
              <span className="av">{index + 1}</span>
              <div className="t">
                <b>{agent?.fullName ?? "Сотрудник удалён"}</b>
                {agent && !agent.sipExtension && <span>Нет внутреннего номера, звонок пропустит его</span>}
              </div>
              <div className="act">
                <button
                  className="pill ghost sm"
                  type="button"
                  onClick={() => move(index, -1)}
                  disabled={index === 0}
                  aria-label={`Выше: ${agent?.fullName ?? "сотрудник"}`}
                >
                  Выше
                </button>
                <button
                  className="pill ghost sm"
                  type="button"
                  onClick={() => move(index, 1)}
                  disabled={index === roster.length - 1}
                  aria-label={`Ниже: ${agent?.fullName ?? "сотрудник"}`}
                >
                  Ниже
                </button>
                <button
                  className="pill ghost sm"
                  type="button"
                  onClick={() => remove(index)}
                  aria-label={`Убрать: ${agent?.fullName ?? "сотрудник"}`}
                >
                  Убрать
                </button>
              </div>
            </div>
          );
        })}
      </div>

      {available.length > 0 && (
        <label className="fld" style={{ marginTop: "var(--s3)" }}>
          <span className="lab">Добавить дежурного</span>
          <RoyalSelect label="Добавить дежурного" value="" onChange={(v) => {
              if (v) save([...roster, v]);
            }}>
            <option value="">Выберите сотрудника</option>
            {available.map((a) => (
              <option key={a.id} value={a.id}>
                {a.fullName}
              </option>
            ))}
          </RoyalSelect>
        </label>
      )}
    </>
  );
}

/** Сколько звонить агенту, прежде чем перейти на голосовую почту (владелец
 *  29.08.2026: «пусть ждёт много, 2-3 минуты, а потом уже голосовая почта» —
 *  звонок больше не возвращается в очередь операторов ни при каком исходе).
 *  0 — без ограничения (владелец 20.08.2026): звонить, пока клиент сам не
 *  положит трубку. */
function RingSecondsSetting({
  value,
  consultant,
  pending,
  onSave,
}: {
  value: number;
  /** Консультант на входящих действует (lib/consultantInbound.ts): не взял агент —
   *  трубку берёт он, а не голосовая почта. */
  consultant: boolean;
  pending: boolean;
  onSave: (value: number) => void;
}) {
  const [draft, setDraft] = useState(String(value));
  const parsed = Number(draft);
  const valid = Number.isInteger(parsed) && (parsed === 0 || (parsed >= 5 && parsed <= 300));
  const next = consultant ? "трубку берёт консультант" : "звонок переходит на голосовую почту";
  return (
    <div className={valid ? "mod" : "mod bad"}>
      <div className="t">
        <b>Сколько звонить агенту</b>
        <span style={{ whiteSpace: "normal" }}>
          {value === 0
            ? `Сейчас без ограничения: станция звонит агенту, пока клиент сам не положит трубку, дальше звонок никуда не переходит.`
            : `Сейчас ${value}\u00a0с. Не взял агент — ${next}, в очередь операторов звонок не возвращается.`}{" "}
          0 — без ограничения. Реальный потолок всё равно ставит оператор связи звонящего (обычно 30–60 секунд гудков
          до сброса неотвеченного звонка), а не CRM.
        </span>
      </div>
      <div className="acts">
        <span className="nf">
          <input
            value={draft}
            onChange={(e) => setDraft(e.target.value)}
            inputMode="numeric"
            aria-label="Сколько звонить агенту"
          />
          <span className="u">секунд</span>
        </span>
        <button className="pill sm" type="button" onClick={() => onSave(parsed)} disabled={!valid || parsed === value || pending}>
          Сохранить
        </button>
      </div>
      {!valid && <p className="msg">Допустимо 0 (без ограничения) либо от 5 до 300 секунд.</p>}
      {consultant && (value === 0 || value > 25) && (
        <p className="msg">
          Сеть звонящего обычно сбрасывает гудки через 30–60 секунд — при таком ожидании клиент может положить трубку
          раньше, чем до него дойдёт консультант. Меньше 25 секунд — консультант успеет наверняка.
        </p>
      )}
    </div>
  );
}

/**
 * ПОМЕТКА «ЭТО ПРАВИЛО СЕЙЧАС ЗАМЕНЯЕТ КОНСУЛЬТАНТ» (28.09.2026). Правила остаются
 * доступными: владелец может готовить их на случай, когда консультанта выключат, —
 * а сохранённые значения никто не трогает. Задача пометки — чтобы экран не
 * показывал рабочим правило, которое станция сейчас пропускает (см.
 * lib/consultantInbound.ts), и наоборот.
 */
function ConsultantOverrideNote() {
  const { data: settings } = useSettings();
  const state = consultantInboundState(settings);
  if (state === "off") return null;
  return (
    <div className={state === "active" ? "quiet warn" : "quiet"}>
      <span className={state === "active" ? "dot warn" : "dot"} />
      <span className="txt">{state === "active" ? CONSULTANT_OVERRIDES_NOTE : CONSULTANT_BLOCKED_NOTE}</span>
    </div>
  );
}

function SecondsSetting({
  value,
  pending,
  onSave,
}: {
  value: number;
  pending: boolean;
  onSave: (value: number) => void;
}) {
  const [draft, setDraft] = useState(String(value));
  const parsed = Number(draft);
  const valid = Number.isInteger(parsed) && parsed >= 5 && parsed <= 300;
  return (
    <div className={valid ? "mod" : "mod bad"}>
      <div className="t">
        <b>Сколько ждать оператора</b>
        <span>20 секунд — это примерно четыре гудка: дольше человек начинает класть трубку.</span>
      </div>
      <div className="acts">
        <span className="nf">
          <input
            value={draft}
            onChange={(e) => setDraft(e.target.value)}
            inputMode="numeric"
            aria-label="Сколько ждать оператора"
          />
          <span className="u">секунд</span>
        </span>
        <button className="pill sm" type="button" onClick={() => onSave(parsed)} disabled={!valid || parsed === value || pending}>
          Сохранить
        </button>
      </div>
      {!valid && <p className="msg">Допустимо от 5 до 300 секунд.</p>}
    </div>
  );
}
