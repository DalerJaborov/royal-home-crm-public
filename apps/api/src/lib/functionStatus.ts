import {
  FUNCTION_REGISTRY,
  narrationConfigSchema,
  type FunctionCron,
  type FunctionDef,
  type FunctionState,
  type FunctionStatusItem,
  type FunctionStatusResponse,
} from "@royal-home/shared";
import { prisma } from "../db.js";
import { describeFunctionError } from "./functionErrorText.js";
import { decryptSecretSafe } from "../crypto.js";
import { customerAgentAnswerLiveChannels, customerAgentAnswerMode, customerAgentSayMode } from "./customerAgentFeaturePolicy.js";
import { customerAgentCoreChannels, customerAgentShadowChannels } from "./customerAgentChannelSwitch.js";
import { CUSTOMER_AGENT_OFF_LABELS, parseCustomerAgentChannelOff } from "./customerAgentChannelOff.js";
import { customerPropertyMediaExecutionMode } from "./customerPropertyMedia.js";
import { customerAgentMediaExecutionMode } from "./customerDeliveryMedia.js";
import { mediaExecutionMode } from "./mediaExecution.js";
import { newOwnerProbeMode } from "./ownerVerificationSources.js";
import { buyerCandidateLiveEnabled } from "./buyerCandidateControl.js";
import { objectInterestPullsQueueLead } from "./propertyInterestNotice.js";
import { customerPropertyContextEnabled } from "./customerPropertyContextFlag.js";
import { cronIntervalMs, nextCronRun } from "./cronHeartbeat.js";
import { narrationAutoEnabled } from "./narrationAutoFlow.js";
import { readLiveVoiceSpend } from "./liveVoiceSpend.js";
import { visibleCronWhere } from "./investigationOperations.js";
import { visibleErrorLogs } from "./systemErrorVisibility.js";
import { maskPhonesInFreeText } from "./clientPhone.js";
import { somonCrawlSchedule } from "./market/somonCrawlSchedule.js";
import { countMissedCallSmsSent } from "./telephony/missedCallFollowup.js";
import { countMissedCallRedialDialed } from "./telephony/missedCallRedial.js";
import { countOutboundRedialDialed } from "./telephony/outboundRedialQueue.js";
import { listMetaSendBlocksForStatus } from "./metaSendBlock.js";
import { dushanbeDateString, dushanbeDateTimeString } from "./dushanbeTime.js";
import { loadSomonStop } from "./somonLeads/sourceStop.js";

/**
 * «СОСТОЯНИЕ ФУНКЦИЙ» (14.11.2026) — расчёт состояния по реестру из packages/shared/src/functionStatus.ts.
 *
 * ЧИСТАЯ ЧАСТЬ (`evaluateFunctions`) получает уже прочитанные данные (Настройки, переменные окружения,
 * расход робота, пульс фоновых задач, ошибки) и ничего не читает сама — поэтому проверяется без базы.
 * Загрузка данных (`loadFunctionStatus`) — тонкая обёртка.
 *
 * ЗНАЧЕНИЯ ПЕРЕМЕННЫХ НЕ ВЫХОДЯТ НАРУЖУ: в ответ идут только имя переменной и вывод «задана / режим».
 * Расчёты состояния там, где у функции уже есть публичная проверка (`customerAgentSayMode`,
 * `mediaExecutionMode`, …), зовут именно её: вторая копия правила разошлась бы с боевой молча.
 * Для остальных (inline-проверки в cron.ts и маршрутах) условие повторено здесь с пометкой, откуда оно.
 */

const DAY_MS = 24 * 3600_000;
const MINUTE_MS = 60_000;

export interface FunctionStatusSettings {
  botPauseWatchEnabled: boolean;
  botPauseAlertHours: number;
  botPauseEscalateHours: number;
  botCanSendPhotos: boolean;
  botPhotosPerOffer: number;
  botCanSendVoiceReplies: boolean;
  botLeadOnlyMode: boolean;
  liveVoiceEnabled: boolean;
  liveVoiceInboundMode: string;
  liveVoiceProvider: string;
  telegramPortalAlertsPaused: boolean;
  groundedSearchEnabled: boolean;
  narrationAutoGenerate: boolean;
  alarmHoursStart: string;
  alarmHoursEnd: string;
  geminiSpareKeyInSettings: boolean;
  /** Рубильник OpenAI целиком (Settings.openaiEnabled, 14.11.2026). */
  openaiEnabled: boolean;
  /** Рубильник А: СМС со ссылкой на WhatsApp после пропущенного звонка (18.11.2026). */
  missedCallSmsEnabled: boolean;
  /** Непринятая заявка из очереди переезжает к хозяину объекта (Settings.objectInterestPullsQueueLeadEnabled, 27.11.2026). */
  objectInterestPullsQueueLeadEnabled?: boolean;
  /** Сколько таких СМС ушло за 7 дней (lib/telephony/missedCallFollowup.ts). */
  missedCallSmsSent7d: number;
  /** Рубильник Б: карточка и задача по пропущенному с незнакомого номера. */
  missedCallCallbackTaskEnabled: boolean;
  /** Автоперезвон пропущенным включён (lib/telephony/missedCallRedial.ts, 28.11.2026). */
  missedCallRedialEnabled: boolean;
  /** Сколько попыток автоперезвона набрано за 7 дней. */
  missedCallRedialDialed7d: number;
  /** Автодозвон агента по недозвонам включён (lib/telephony/outboundRedial.ts, 17.12.2026). Нет поля: выключен. */
  outboundRedialEnabled?: boolean;
  /** Сколько автодозвонов агента набрано за 7 дней. */
  outboundRedialDialed7d?: number;
  /** Рубильник «Шабнам ищет в базе знаний по смыслу» (29.11.2026). Нет поля — включён, как колонка в базе. */
  shabnamSemanticKnowledgeEnabled?: boolean;
}

export interface FunctionStatusSpend {
  dayUsed: number;
  dayCap: number;
  monthUsed: number;
  monthCap: number;
  held: "day" | "month" | null;
}

export interface FunctionStatusInput {
  now: Date;
  /** Копия process.env: читаем только нужные имена, значения не отдаём. */
  env: Readonly<Record<string, string | undefined>>;
  settings: FunctionStatusSettings;
  spend: FunctionStatusSpend | null;
  heartbeats: ReadonlyArray<{
    name: string;
    expr: string;
    lastRunAt: Date | null;
    lastOkAt: Date | null;
    lastError: string | null;
    lastSkippedAt: Date | null;
  }>;
  errors: ReadonlyArray<{ source: string; message: string; createdAt: Date }>;
  /** Метки «Meta не пропускает отправку» (lib/metaSendBlock.ts): действующие и снятые за трое суток. */
  metaSendBlocks?: ReadonlyArray<{
    label: string;
    surface: string;
    since: Date;
    liftedAt: Date | null;
    nextProbeAt: Date;
    lastCode: number;
    lastSubcode: number | null;
  }>;
  /** Срочные тревоги, которые не дошли ни пушем, ни в Telegram (countUndeliveredAlerts). */
  undeliveredAlerts?: number;
  /** Источник Somon остановлен после отказа сайта: с какого времени и почему (lib/somonLeads/sourceStop.ts). */
  somonStopped?: { at: Date | null; reason: string } | null;
}

/**
 * Срочные тревоги, не дошедшие до человека (25.12.2026, №3): ещё ждут повтора после трёх неудач или закрыты «не дошла»
 * за последнюю неделю. Нет ни пуша, ни Telegram: сказать об этом можно только здесь, на экране.
 */
export async function countUndeliveredAlerts(now: Date): Promise<number> {
  return prisma.pendingDirectorAlert.count({
    where: { urgent: true, OR: [{ sentAt: null, pushAttempts: { gte: 3 } }, { deliveredVia: "none", sentAt: { gte: new Date(now.getTime() - 7 * DAY_MS) } }] },
  });
}

type Verdict = { state: FunctionState; reason: string; detail?: string | null; attention?: boolean };
type Evaluator = (input: FunctionStatusInput, def: FunctionDef) => Verdict;

/** Имя переменной в текст не попадает: оно уходит директору в «Для разработчика» через envNames. */
const ENV_NOT_SET = (_name: string) => "эта настройка на сервере не включена";

/** Режим из трёх значений OFF/PREVIEW/LIVE → состояние (бот: фото, медиа). */
function threeWay(mode: "OFF" | "PREVIEW" | "LIVE", name: string, toggleOn: boolean, toggleLabel: string): Verdict {
  if (!toggleOn) return { state: "off", reason: `Выключено тумблером «${toggleLabel}» в Настройках.` };
  if (mode === "LIVE") return { state: "working", reason: `Тумблер «${toggleLabel}» включён, сервер разрешает отправку.` };
  if (mode === "PREVIEW") {
    return { state: "preview", reason: `Тумблер включён, но сервер в режиме «только проверка»: клиенту ничего не уходит.`, attention: true };
  }
  return {
    state: "off",
    reason: `Тумблер «${toggleLabel}» включён, но сервер не разрешает: ${ENV_NOT_SET(name)}. Клиенту ничего не уходит.`,
    attention: true,
  };
}

function windowMinutes(start: string, end: string): number | null {
  const parse = (s: string) => {
    const m = /^(\d{1,2}):(\d{2})$/.exec(s.trim());
    return m ? Number(m[1]) * 60 + Number(m[2]) : null;
  };
  const a = parse(start);
  const b = parse(end);
  if (a === null || b === null) return null;
  return b > a ? b - a : b + 24 * 60 - a;
}

function hoursText(minutes: number): string {
  const h = Math.floor(minutes / 60);
  const m = minutes % 60;
  return m ? `${h} ч ${m} мин` : `${h} ч`;
}

const EVALUATORS: Record<string, Evaluator> = {
  "bot-pause-watch": ({ settings }) =>
    settings.botPauseWatchEnabled
      ? {
          state: "working",
          reason: "Включён: диалог, где бот молчит после ручного ответа, получает отметку через сутки и бота возвращают через трое суток.",
          detail: `Напоминание через ${settings.botPauseAlertHours} ч, возврат бота через ${settings.botPauseEscalateHours} ч.`,
        }
      : { state: "off", reason: "Выключен тумблером в Настройках → ИИ-ассистент. Бот, поставленный на паузу вручную, остаётся молчать бессрочно.", attention: true },

  "bot-say-mode": ({ env }) =>
    customerAgentSayMode(env) === "live"
      ? { state: "working", reason: "Свободные фразы уходят клиентам." }
      : {
          state: "preview",
          reason: "Бот проверяет свои свободные фразы, но клиенту их не отправляет: отвечает готовыми шаблонами. Чтобы включить, разработчик должен включить это на сервере.",
        },

  // «Один мозг», шаг 1 (#211): весь ответ своими словами вокруг проверенных фактов. Пусто — «тень».
  "bot-answer-mode": ({ env }) => {
    const mode = customerAgentAnswerMode(env);
    // Live is per channel (CUSTOMER_AGENT_ANSWER_LIVE_CHANNELS): the mode alone (no channel) is never "live" any more.
    if (env.CUSTOMER_AGENT_ANSWER_MODE === "live") {
      const channels = customerAgentAnswerLiveChannels(env);
      if (channels.length) return { state: "working", reason: `Бот отвечает клиентам своими словами вокруг проверенных фактов в каналах: ${channels.join(", ")}. Остальные каналы — только проверка.` };
      return { state: "preview", reason: "Ответы своими словами включены, но список каналов на сервере пуст или без известных имён: своими словами бот не отвечает нигде, клиенту уходит готовый шаблон. Запись об этом — в журнале ошибок." };
    }
    if (mode === "off") return { state: "off", reason: "Выключено на сервере: бот не пишет ответ своими словами, работают прежние короткие фразы." };
    return {
      state: "preview",
      reason: "Бот пишет ответ своими словами только для проверки, клиенту уходит готовый шаблон. Чтобы включить, разработчик должен включить это на сервере.",
    };
  },

  // «Один мозг», шаг 3а (#223): сайт, Telegram-бот, YouTube — старый бот, тень нового ядра или само ядро. По умолчанию — старый бот.
  "bot-channel-core": ({ env }) => {
    const names: Record<string, string> = { telegram: "Telegram-бот", telegram_direct: "личный Telegram", website: "сайт", youtube: "YouTube" };
    const label = (set: ReadonlySet<string>) => [...set].map(key => names[key] ?? key).join(", ");
    const core = customerAgentCoreChannels(env.CUSTOMER_AGENT_CHANNEL_CORE);
    const shadow = [...customerAgentShadowChannels(env.CUSTOMER_AGENT_CHANNEL_SHADOW)].filter(key => !core.has(key));
    if (core.size) return { state: "working", reason: `Новое ядро отвечает клиентам: ${label(core)}.${shadow.length ? ` Только проверка рядом со старым ботом: ${label(new Set(shadow))}.` : ""}` };
    if (shadow.length) return { state: "preview", reason: `Отвечает старый бот; новое ядро только проверяется рядом с ним: ${label(new Set(shadow))}. Клиенту его ответы не уходят.` };
    return { state: "off", reason: "На сайте, в Telegram и YouTube отвечает старый бот. Новое ядро там выключено на сервере." };
  },

  // Аварийный рубильник CUSTOMER_AGENT_CHANNEL_OFF (18.11.2026, lib/customerAgentChannelOff.ts). Пусто — бот отвечает как обычно.
  "bot-channel-off": ({ env }) => {
    const { off, unknown } = parseCustomerAgentChannelOff(env.CUSTOMER_AGENT_CHANNEL_OFF);
    const skipped = unknown.length ? ` Неизвестные имена пропущены: ${unknown.join(", ")}.` : "";
    if (!off.size) return { state: "working", reason: `Аварийный рубильник не включён: бот отвечает клиентам на всех каналах как обычно.${skipped}`,
      ...(unknown.length ? { attention: true } : {}) };
    const label = [...off].map(key => CUSTOMER_AGENT_OFF_LABELS[key]).join(", ");
    return { state: "off", reason: `Бот выключен на каналах: ${label}. Клиенту там уходит одна строка ` +
      `«передал сотруднику», отвечают сотрудники.${skipped}`, attention: true };
  },

  // Метки lib/metaSendBlock.ts: запрет Meta по правилам (код 368 и родня) на аккаунт и вид отправки.
  "meta-send-blocks": ({ metaSendBlocks, now }) => {
    const rows = metaSendBlocks ?? [];
    const active = rows.filter((r) => !r.liftedAt);
    const surface = (s: string) => (s === "comment" ? "ответы на комментарии" : "личные сообщения");
    const code = (r: (typeof rows)[number]) => `код ${r.lastCode}${r.lastSubcode !== null ? `/${r.lastSubcode}` : ""}`;
    const lifted = rows.filter((r) => r.liftedAt).map((r) =>
      `${r.label}, ${surface(r.surface)}: запрет снят ${dushanbeDateTimeString(r.liftedAt!)}`);
    if (!active.length) {
      return {
        state: "working",
        reason: "Meta пропускает отправку со всех аккаунтов.",
        ...(lifted.length ? { detail: `За трое суток: ${lifted.join("; ")}.` } : {}),
      };
    }
    const lines = active.map((r) => {
      const probe = r.nextProbeAt.getTime() <= now.getTime()
        ? "проба — при следующей отправке"
        : `следующая проба в ${dushanbeDateTimeString(r.nextProbeAt)}`;
      return `${r.label}, ${surface(r.surface)}: Meta ограничила отправку с ${dushanbeDateTimeString(r.since)} (${code(r)}), ${probe}`;
    });
    return {
      state: "working",
      reason: `${lines.join("; ")}. Бот туда не пишет, ждущих клиентов передаёт сотрудникам — ответ из приложения; остальные аккаунты работают.`,
      ...(lifted.length ? { detail: `Снято за трое суток: ${lifted.join("; ")}.` } : {}),
      attention: true,
    };
  },

  "bot-photos": ({ settings }) => {
    const base = threeWay(customerPropertyMediaExecutionMode(), "CUSTOMER_PROPERTY_MEDIA_EXECUTION_MODE", settings.botCanSendPhotos, "Бот шлёт фото");
    if (settings.botCanSendPhotos && settings.botLeadOnlyMode) {
      return { ...base, state: "off", reason: "Тумблер включён, но действует режим «только заявки»: в WhatsApp, Instagram и Facebook фото не отправляются.", attention: true };
    }
    return settings.botPhotosPerOffer > 5
      ? { ...base, detail: `В Настройках выбрано ${settings.botPhotosPerOffer} фото, бот отправляет не больше 5.` }
      : base;
  },

  "bot-media": ({ settings }) =>
    threeWay(customerAgentMediaExecutionMode(), "CUSTOMER_AGENT_MEDIA_EXECUTION_MODE", settings.botCanSendVoiceReplies, "Голосовые ответы"),

  "bot-lead-only": ({ settings }) =>
    settings.botLeadOnlyMode
      ? { state: "working", reason: "Включён: в WhatsApp, Instagram и Facebook бот собирает заявку и передаёт человеку, без ссылок, фото и подборок." }
      : { state: "off", reason: "Выключен: бот отвечает клиентам в полную силу, в рамках остальных тумблеров." },

  "bot-property-context": () =>
    customerPropertyContextEnabled()
      ? { state: "working", reason: "Бот видит карточку объекта, с которого пришёл клиент." }
      : { state: "off", reason: `Выключено: ${ENV_NOT_SET("BOT_PROPERTY_CONTEXT_ENABLED")}. Бот не видит карточку объекта, с которого пришёл клиент.` },

  "object-interest-pull": ({ settings, env }) =>
    objectInterestPullsQueueLead(settings.objectInterestPullsQueueLeadEnabled ?? true, env)
      ? { state: "working", reason: "Непринятая заявка из очереди переходит хозяину объекта, о котором спросил клиент." }
      : { state: "off", reason: env.OBJECT_INTEREST_PULLS_QUEUE_LEAD === "0"
          ? "Выключено переменной OBJECT_INTEREST_PULLS_QUEUE_LEAD=0 на сервере: заявка остаётся у агента из очереди."
          : "Выключено рубильником «Непринятая заявка переходит хозяину объекта» в Настройках: заявка остаётся у агента из очереди." },

  "live-voice": ({ settings, spend }) => {
    if (!settings.liveVoiceEnabled) {
      return { state: "off", reason: "Выключен тумблером «Живой голос» в Настройках: робот не звонит и не отвечает на звонки." };
    }
    const inbound =
      settings.liveVoiceInboundMode === "always"
        ? "входящие первым берёт робот"
        : settings.liveVoiceInboundMode === "no_answer"
          ? "входящие робот берёт, если оператор не снял трубку"
          : "входящие робот не берёт";
    const detail = spend
      ? `Сегодня ${spend.dayUsed} из ${spend.dayCap || "∞"} мин, за месяц ${spend.monthUsed} из ${spend.monthCap || "∞"} мин; ${inbound}.`
      : `Входящие: ${inbound}.`;
    if (spend?.held) {
      return {
        state: "working",
        reason: `Потолок минут ${spend.held === "day" ? "на сегодня" : "на месяц"} достигнут: новые звонки робот не делает, входящие уходят на автоответчик.`,
        detail,
        attention: true,
      };
    }
    return { state: "working", reason: "Включён: робот звонит по сценариям и отвечает на звонки.", detail };
  },

  "assistant-semantic-search": ({ env, settings }) => {
    // 29.11.2026 (журнал 2026-11-29-embeddings-stage2): переменная сервера — принудительно; без неё решает рубильник.
    const flag = (value: string | undefined) => {
      const v = value?.trim().toLowerCase();
      return v === "true" ? true : v && ["false", "0", "off", "no"].includes(v) ? false : null;
    };
    const search = flag(env.ASSISTANT_KNOWLEDGE_SEMANTIC_ENABLED) ?? settings.shabnamSemanticKnowledgeEnabled ?? true;
    const index = flag(env.ASSISTANT_KNOWLEDGE_SEMANTIC_INDEX_ENABLED) ?? true;
    if (search && index) return { state: "working", reason: "Умный поиск включён, одобренные правила компании попадают в индекс сами (фон раз в минуту)." };
    if (search) return { state: "working", reason: "Умный поиск включён, но новые материалы в индекс не попадают: запись в индекс выключена на сервере (ASSISTANT_KNOWLEDGE_SEMANTIC_INDEX_ENABLED=false).", attention: true };
    return { state: "off", reason: "Выключено рубильником «Шабнам ищет в базе знаний по смыслу» (или на сервере). Шабнам ищет по базе знаний по словам и темам." };
  },

  "social-trends-search": ({ env }) =>
    ["false", "0", "off", "no"].includes(env.SOCIAL_TRENDS_SEARCH_ENABLED?.trim().toLowerCase() ?? "")
      ? { state: "off", reason: "Выключено рубильником SOCIAL_TRENDS_SEARCH_ENABLED на сервере: обложки рисуются по вечным правилам, платный поиск Google не идёт." }
      : { state: "working", reason: "Включено: тренды обложек ищутся в Google не чаще раза в сутки; расход входит в денежный предел помощницы." },

  "assistant-grounded-search": ({ settings }) =>
    settings.groundedSearchEnabled
      ? { state: "working", reason: "Включено: на вопросы про законы, налоги и рынок Таджикистана Шабнам ищет в интернете (Google) и отвечает с источниками. Платно: 14 $ за 1 000 поисковых запросов, учитывается в денежном пределе хода и дня. В группах не работает." }
      : { state: "off", reason: "Выключено тумблером в Настройках (бот): вопросы про законы и налоги Шабнам оставляет без ответа." },

  "missed-call-sms": ({ settings }) =>
    settings.missedCallSmsEnabled
      ? { state: "working", reason: `Включено: неотвеченному звонящему через 15 минут уходит СМС, если за это время не поговорили и не написали. Отправлено за 7 дней: ${settings.missedCallSmsSent7d}.` }
      : { state: "off", reason: "Выключено тумблером в Настройках, Каналы связи, Входящие: после пропущенного звонка клиенту ничего не уходит." },

  "missed-call-callback-task": ({ settings }) =>
    settings.missedCallCallbackTaskEnabled
      ? { state: "working", reason: "Включено: пропущенный с незнакомого номера получает карточку и общую задачу «перезвонить»." }
      : { state: "off", reason: "Выключено тумблером в Настройках, Каналы связи, Входящие: по незнакомому пропущенному задачи нет, руководство получает только пуш." },

  "missed-call-redial": ({ settings }) =>
    settings.missedCallRedialEnabled
      ? { state: "working", reason: `Включено: пропущенному клиенту перезванивает дежурный через станцию, несколько попыток в рабочие часы. Набрано за 7 дней: ${settings.missedCallRedialDialed7d}.` }
      : { state: "off", reason: "Выключено тумблером в Настройках, Каналы связи, Входящие: пропущенному клиенту никто не перезванивает сам." },

  "outbound-redial": ({ settings }) =>
    settings.outboundRedialEnabled
      ? { state: "working", reason: `Включено: клиенту, который не ответил агенту, станция перезванивает сама в рабочие часы. Набрано за 7 дней: ${settings.outboundRedialDialed7d ?? 0}.` }
      : { state: "off", reason: "Выключено тумблером в Настройках, Каналы связи, Телефон: после недозвона агент перезванивает сам («попытка N из 3»)." },

  openai: ({ settings }) =>
    settings.openaiEnabled
      ? { state: "working", reason: "Включено: обложки может рисовать ChatGPT, если он выбран в Настройках." }
      : { state: "off", reason: "Выключено решением владельца 14.11: CRM не обращается к ChatGPT, обложки рисует наш шаблон, напоминаний об оплате OpenAI нет." },

  narration: ({ settings }) => {
    const mode = mediaExecutionMode("NARRATION");
    if (mode !== "LIVE") {
      return {
        state: "preview",
        reason: `CRM готовит озвучку, но монтажёру не отправляет: ${ENV_NOT_SET("CRM_NARRATION_EXECUTION_MODE")} (нужен боевой режим).`,
        attention: true,
      };
    }
    return settings.narrationAutoGenerate
      ? { state: "working", reason: "Автоозвучка включена, готовое отправляется монтажёру." }
      : { state: "off", reason: "Сервер разрешает отправку, но автоозвучка выключена в настройках озвучки: версии готовятся только вручную.", attention: true };
  },

  "owner-reports": () =>
    mediaExecutionMode("OWNER_REPORT") === "LIVE"
      ? { state: "working", reason: "Отчёты собственникам отправляются." }
      : { state: "preview", reason: `Отчёты готовятся, но собственникам не уходят: ${ENV_NOT_SET("CRM_OWNER_REPORT_EXECUTION_MODE")} (нужен боевой режим).` },

  // Условие из publicationMetadataSync.ts / publicationMetadataAdapter.ts: без LIVE — EXECUTION_DISABLED.
  "publication-metadata": ({ env }) =>
    env.PUBLICATION_METADATA_EXECUTION === "LIVE"
      ? { state: "working", reason: "Синхронизация разрешена сервером. Запускается только вручную из кода, расписания нет." }
      : { state: "off", reason: `Выключено: ${ENV_NOT_SET("PUBLICATION_METADATA_EXECUTION")} (нужен боевой режим). Выложенные публикации не обновляются после правки объекта.` },

  // Условия из sellerControlEpisodes.ts (runSellerControlTick, enrollDueSellerIntakes).
  "seller-control": ({ env }) => {
    if (env.SELLER_CONTROL_INTERNAL_LIVE !== "explicitly-approved") {
      return {
        state: "preview",
        reason: "Только проверка: боевой режим не разрешён сервером, задача раз в минуту ничего не делает.",
        attention: true,
      };
    }
    return Number.isFinite(Date.parse(env.SELLER_CONTROL_LIVE_FROM ?? ""))
      ? { state: "working", reason: "Боевой режим разрешён, новые приёмы продавцов берутся в контроль." }
      : { state: "preview", reason: `Боевой режим разрешён, но новые продавцы не берутся: ${ENV_NOT_SET("SELLER_CONTROL_LIVE_FROM")} (дата начала).`, attention: true };
  },

  "buyer-candidates": ({ env }) => {
    if (!buyerCandidateLiveEnabled()) {
      return {
        state: "preview",
        reason: "Только проверка: нужно, чтобы сервер разрешил боевой режим и для кандидатов-покупателей, и для продавцов.",
        attention: true,
      };
    }
    return Number.isFinite(Date.parse(env.BUYER_CANDIDATE_LIVE_FROM ?? ""))
      ? { state: "working", reason: "Боевой режим разрешён, новые кандидаты берутся в контроль." }
      : { state: "preview", reason: `Боевой режим разрешён, но новые кандидаты не берутся: ${ENV_NOT_SET("BUYER_CANDIDATE_LIVE_FROM")} (дата начала).`, attention: true };
  },

  "owner-verification": () =>
    newOwnerProbeMode() === "LIVE"
      ? { state: "working", reason: "Проверка собственников выполняется по-настоящему." }
      : { state: "preview", reason: `Проверки только планируются, звонков и сообщений собственникам нет: ${ENV_NOT_SET("CRM_OWNER_VERIFICATION_EXECUTION_MODE")} (нужен боевой режим).` },

  // Условие из routes/manualDataCorrections.ts.
  "manual-corrections": ({ env }) =>
    env.MANUAL_DATA_CORRECTIONS_LIVE === "explicitly-approved"
      ? { state: "working", reason: "Применение проверенных планов правки данных разрешено." }
      : { state: "preview", reason: `Доступен только план правки, применить его нельзя: ${ENV_NOT_SET("MANUAL_DATA_CORRECTIONS_LIVE")}.` },

  "director-alert-window": ({ settings, undeliveredAlerts }) => {
    const minutes = windowMinutes(settings.alarmHoursStart, settings.alarmHoursEnd);
    if (undeliveredAlerts) return {
      state: "working",
      reason: `Не дошло срочных тревог: ${undeliveredAlerts}. Уведомления на телефоне директора не принимаются, а Telegram не привязан или не ответил. Что случилось, видно в колокольчике.`,
      detail: "Откройте CRM на телефоне и включите уведомления (Профиль), привяжите Telegram.",
      attention: true,
    };
    if (minutes === null) return { state: "working", reason: "Окно доставки задано, но не читается: проверьте часы в Настройках.", attention: true };
    const text = `с ${settings.alarmHoursStart} до ${settings.alarmHoursEnd} по Душанбе`;
    if (minutes >= 20 * 60) return { state: "working", reason: `Тревоги доходят почти круглые сутки (${text}).`, detail: `Окно: ${hoursText(minutes)}.` };
    return {
      state: "working",
      reason: `Обычные тревоги директору и администратору доходят только ${text}, остальное ждёт до следующего утра. Срочные уходят сразу, ночью в 08:00.`,
      detail: `Окно: ${hoursText(minutes)} из 24.`,
      attention: true,
    };
  },

  // Читается тем же путём, что lib/telegramPortalPause.ts: по умолчанию — пауза.
  "telegram-portal-pause": ({ settings }) =>
    settings.telegramPortalAlertsPaused
      ? { state: "off", reason: "На паузе: заявки собственников с Somon не разбираются и агентам не уходят — ни в Telegram, ни в CRM (сбор рынка при этом идёт). Снять паузу можно только на сервере, кнопки в Настройках нет.", attention: true }
      : { state: "working", reason: "Сообщения в Telegram по заявкам с площадок отправляются." },

  "market-crawl": ({ env, somonStopped }) =>
    env.MARKET_CRAWL_ENABLED === "1" && somonStopped
      ? { state: "off", reason: `Somon не собирается${somonStopped.at ? ` с ${dushanbeDateString(somonStopped.at).split("-").reverse().join(".")}` : ""}: ${somonStopped.reason}. Цены Somon устаревают. Возобновить: Настройки, «Кому назначать клиентов», «Очередь Somon.tj».`, attention: true }
      : env.MARKET_CRAWL_ENABLED === "1"
      ? { state: "working", reason: `Сбор включён: полный обход Somon ${somonCrawlSchedule(env).mode === "nightly" ? "каждую ночь" : "раз в неделю"} и по минутам, Paydo ночью и частями.` }
      : { state: "off", reason: `Выключено: ${ENV_NOT_SET("MARKET_CRAWL_ENABLED")} . Свежих объявлений рынка нет.`, attention: true },

  "gemini-spare-key": ({ env, settings }) =>
    settings.geminiSpareKeyInSettings || !!env.GEMINI_API_KEY_2
      ? { state: "working", reason: "Запасной ключ задан: если основной откажет, ИИ переключится на него." }
      : { state: "off", reason: "Запасного ключа нет: если основной ключ Gemini перестанет работать, бот и помощник остановятся.", attention: true },

  "bot-turn-trace": ({ env }) => {
    const on = /^(1|true)$/.test(env.BOT_TURN_TRACE_ENABLED ?? "");
    return on
      ? { state: "working", reason: env.BOT_TURN_TRACE_TEXT_ENABLED === "1" ? "Запись включена, вместе с текстом сообщений." : "Запись включена, тексты сообщений в неё не попадают." }
      : { state: "off", reason: `Выключено: ${ENV_NOT_SET("BOT_TURN_TRACE_ENABLED")}. Разбирать решения бота по ходам не по чему.` };
  },
};

/** Ключи, для которых есть расчёт (тест сверяет с реестром в обе стороны). */
export const EVALUATED_FUNCTION_KEYS = Object.keys(EVALUATORS);

// ─── Фоновые задачи ───

/** Запас на задержку запуска (как SLACK_MS у сторожа пульса). */
const CRON_SLACK_MS = 10 * MINUTE_MS;

export function cronHealth(row: FunctionStatusInput["heartbeats"][number], now: Date): FunctionCron["health"] {
  const lastSeen = Math.max(row.lastRunAt?.getTime() ?? 0, row.lastSkippedAt?.getTime() ?? 0);
  if (!lastSeen) return "never";
  if (row.lastError && (!row.lastOkAt || row.lastOkAt.getTime() < (row.lastRunAt?.getTime() ?? 0))) return "failing";
  const interval = cronIntervalMs(row.expr);
  let limit: number;
  if (interval >= 7 * DAY_MS) {
    // Недельные и месячные: честная дата следующего запуска, а не кратное интервала.
    try {
      limit = nextCronRun(row.expr, new Date(lastSeen)).getTime() + DAY_MS;
    } catch {
      limit = lastSeen + interval * 2;
    }
  } else {
    limit = lastSeen + interval * 3 + CRON_SLACK_MS;
  }
  return now.getTime() > limit ? "stale" : "ok";
}

function toCron(row: FunctionStatusInput["heartbeats"][number], now: Date): FunctionCron {
  return {
    name: row.name,
    lastRunAt: row.lastRunAt?.toISOString() ?? null,
    lastOkAt: row.lastOkAt?.toISOString() ?? null,
    lastError: row.lastError ? maskPhonesInFreeText(row.lastError).slice(0, 200) : null,
    humanError: describeFunctionError(row.lastError),
    health: cronHealth(row, now),
  };
}

// ─── Чистая часть ───

export function evaluateFunctions(input: FunctionStatusInput): FunctionStatusResponse {
  const crons = input.heartbeats.map((row) => toCron(row, input.now)).sort((a, b) => a.name.localeCompare(b.name));
  const cronByName = new Map(crons.map((c) => [c.name, c]));

  const items: FunctionStatusItem[] = FUNCTION_REGISTRY.map((def) => {
    const evaluator = EVALUATORS[def.key];
    const verdict: Verdict = evaluator
      ? evaluator(input, def)
      : { state: "off", reason: "Состояние этой функции не удалось определить.", attention: true };
    const own = (def.cron ?? []).map((name) => cronByName.get(name)).filter((c): c is FunctionCron => !!c);
    const cronBroken = own.some((c) => c.health === "failing" || c.health === "stale");
    const lastError = (def.errorSources?.length
      ? input.errors.find((e) => def.errorSources!.includes(e.source))
      : undefined) ?? null;
    return {
      key: def.key,
      title: def.title,
      what: def.what,
      group: def.group,
      state: verdict.state,
      reason: verdict.reason,
      detail: verdict.detail ?? null,
      attention: (verdict.attention ?? false) || (verdict.state !== "off" && cronBroken),
      envNames: [...(def.env ?? [])],
      settingsTab: def.settingsTab ?? null,
      crons: own,
      lastError: lastError ? { at: lastError.createdAt.toISOString(), message: maskPhonesInFreeText(lastError.message).slice(0, 200), humanMessage: describeFunctionError(lastError.message) } : null,
    };
  });

  return {
    generatedAt: input.now.toISOString(),
    summary: {
      working: items.filter((i) => i.state === "working").length,
      preview: items.filter((i) => i.state === "preview").length,
      off: items.filter((i) => i.state === "off").length,
      attention: items.filter((i) => i.attention).length,
    },
    items,
    crons,
  };
}

// ─── Загрузка данных ───

const ERRORS_WINDOW_MS = 7 * DAY_MS;
const ERRORS_TAKE = 300;

export async function loadFunctionStatus(viewerRole: string | undefined, now: Date = new Date()): Promise<FunctionStatusResponse> {
  const errorSources = [...new Set(FUNCTION_REGISTRY.flatMap((f) => f.errorSources ?? []))];
  const [row, missedCallSmsSent7d, missedCallRedialDialed7d, outboundRedialDialed7d, heartbeats, errors, spend, metaSendBlocks, undeliveredAlerts, somonStopped] = await Promise.all([
    prisma.settings.findUnique({
      where: { id: "singleton" },
      select: {
        shabnamSemanticKnowledgeEnabled: true,
        botPauseWatchEnabled: true,
        botPauseAlertHours: true,
        botPauseEscalateHours: true,
        botCanSendPhotos: true,
        botPhotosPerOffer: true,
        botCanSendVoiceReplies: true,
        botLeadOnlyMode: true,
        liveVoiceEnabled: true,
        liveVoiceInboundMode: true,
        liveVoiceProvider: true,
        telegramPortalAlertsPaused: true,
        groundedSearchEnabled: true,
        propertyNarrationConfig: true,
        alarmHoursStart: true,
        alarmHoursEnd: true,
        geminiApiKey2: true,
        openaiEnabled: true,
        missedCallSmsEnabled: true,
        missedCallCallbackTaskEnabled: true,
        missedCallRedialEnabled: true,
        outboundRedialEnabled: true,
        objectInterestPullsQueueLeadEnabled: true,
      },
    }),
    countMissedCallSmsSent(7, now).catch(() => 0),
    countMissedCallRedialDialed(7, now).catch(() => 0),
    countOutboundRedialDialed(7, now).catch(() => 0),
    prisma.cronHeartbeat.findMany({
      where: visibleCronWhere(viewerRole),
      orderBy: { name: "asc" },
      take: 300,
      select: { name: true, expr: true, lastRunAt: true, lastOkAt: true, lastError: true, lastSkippedAt: true },
    }),
    visibleErrorLogs(viewerRole).findMany({
      where: { source: { in: errorSources }, resolvedAt: null, createdAt: { gte: new Date(now.getTime() - ERRORS_WINDOW_MS) } },
      orderBy: { createdAt: "desc" },
      take: ERRORS_TAKE,
      select: { source: true, message: true, createdAt: true },
    }),
    readLiveVoiceSpend(now).catch(() => null),
    listMetaSendBlocksForStatus(now).catch(() => []),
    countUndeliveredAlerts(now).catch(() => 0),
    loadSomonStop().catch(() => null),
  ]);

  const narration = narrationConfigSchema.safeParse(row?.propertyNarrationConfig ?? {});
  const settings: FunctionStatusSettings = {
    // Умолчания — те же, что в схеме Prisma: строки Settings может не быть (чистая база).
    botPauseWatchEnabled: row?.botPauseWatchEnabled ?? true,
    botPauseAlertHours: row?.botPauseAlertHours ?? 24,
    botPauseEscalateHours: row?.botPauseEscalateHours ?? 72,
    botCanSendPhotos: row?.botCanSendPhotos ?? true,
    botPhotosPerOffer: row?.botPhotosPerOffer ?? 3,
    botCanSendVoiceReplies: row?.botCanSendVoiceReplies ?? false,
    botLeadOnlyMode: row?.botLeadOnlyMode ?? false,
    liveVoiceEnabled: row?.liveVoiceEnabled ?? false,
    liveVoiceInboundMode: row?.liveVoiceInboundMode ?? "off",
    liveVoiceProvider: row?.liveVoiceProvider ?? "google",
    telegramPortalAlertsPaused: row?.telegramPortalAlertsPaused ?? true,
    groundedSearchEnabled: row?.groundedSearchEnabled ?? false,
    narrationAutoGenerate: narration.success && narrationAutoEnabled(narration.data),
    alarmHoursStart: row?.alarmHoursStart ?? "09:50",
    alarmHoursEnd: row?.alarmHoursEnd ?? "14:45",
    geminiSpareKeyInSettings: !!decryptSecretSafe(row?.geminiApiKey2 ?? null),
    openaiEnabled: row?.openaiEnabled ?? false,
    missedCallSmsEnabled: row?.missedCallSmsEnabled ?? false,
    objectInterestPullsQueueLeadEnabled: row?.objectInterestPullsQueueLeadEnabled ?? true,
    missedCallSmsSent7d,
    missedCallCallbackTaskEnabled: row?.missedCallCallbackTaskEnabled ?? false,
    missedCallRedialEnabled: row?.missedCallRedialEnabled ?? false,
    missedCallRedialDialed7d,
    outboundRedialEnabled: row?.outboundRedialEnabled ?? false,
    outboundRedialDialed7d,
    shabnamSemanticKnowledgeEnabled: row?.shabnamSemanticKnowledgeEnabled ?? true,
  };

  return evaluateFunctions({
    now,
    env: process.env,
    settings,
    spend: spend
      ? {
          dayUsed: spend.day.usedMinutes,
          dayCap: spend.day.capMinutes,
          monthUsed: spend.month.usedMinutes,
          monthCap: spend.month.capMinutes,
          held: spend.held,
        }
      : null,
    heartbeats,
    errors,
    metaSendBlocks,
    undeliveredAlerts,
    somonStopped,
  });
}
