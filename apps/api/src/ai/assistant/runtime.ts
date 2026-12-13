import { ASSISTANT_DEADLINE_SEC, ASSISTANT_MAX_ROUNDS, clampAssistantLimit, isAutomationSwitchOn, type ShabnamRoleSwitchKey } from "@royal-home/shared";
import { prisma } from "../../db.js";
import { describeError } from "../../lib/describeError.js";
import { logSystemError } from "../../lib/systemError.js";
import { resolveGeminiRuntime, type GeminiRuntime } from "../geminiSettings.js";
import { SELF_ROLE_ITEMS, selfRolesBlock } from "./selfRoles.js";

/**
 * НАСТРОЙКИ ПОМОЩНИКА ОДНИМ ЧТЕНИЕМ И КЭШЕМ НА 15 СЕКУНД (31.10.2026, пачка П1
 * задача 1.3, docs/design/internal-assistant-architecture-2026-10-31.md §1.3–1.4).
 *
 * До этого один запрос к помощнику читал строку Settings пять–восемь раз:
 * рубильник на входе в роут, ключ Gemini, классификатор (внутри — ещё раз ключ и
 * модели), рубильник на старте цикла, рубильник и модели перед КАЖДЫМ раундом,
 * тумблер семантики внутри поиска. Каждое чтение — поход в базу на критическом
 * пути ответа. Теперь их два, и оба кэшированы:
 *   1) тумблеры помощника (aiAssistantEnabled, groundedSearchEnabled,
 *      semanticSearchEnabled) — один select;
 *   2) ключи и модели Gemini (resolveGeminiRuntime) — один select.
 *
 * ПОЧЕМУ 15 СЕКУНД. Тот же порядок, что ACCESS_TTL_MS у прав (auth/middleware.ts):
 * достаточно, чтобы серия раундов и соседние запросы шли без базы, и достаточно
 * мало, чтобы выключенный директором рубильник остановил помощника не позже чем
 * через 15 секунд (цикл раундов перечитывает его перед каждым раундом через этот
 * же кэш — см. runAssistant). Сменённый ключ Gemini подхватится с той же задержкой.
 *
 * КЭШИРУЕТСЯ ОБЕЩАНИЕ, А НЕ ЗНАЧЕНИЕ: десять одновременных запросов делят одно
 * чтение, а не делают десять. Отказ базы НЕ кэшируется — следующий запрос
 * пробует снова, а не живёт 15 секунд с ошибкой.
 */
export const ASSISTANT_RUNTIME_TTL_MS = 15_000;

export interface AssistantSettingsSnapshot {
  /** Рубильник Settings.aiAssistantEnabled (Настройки → ИИ). */
  enabled: boolean;
  /** Тумблер Settings.groundedSearchEnabled: справочные ответы с поиском Google. */
  groundedSearchEnabled: boolean;
  /** Тумблер Settings.semanticSearchEnabled: семантика в search_properties. */
  semanticSearchEnabled: boolean;
  /** Шагов (походов в модель) на один ответ — Settings.aiAssistantMaxRounds, в пределах. */
  maxRounds: number;
  /** Срок одного ответа, мс — Settings.aiAssistantDeadlineSec, в пределах. */
  deadlineMs: number;
  /** Рубильник реестра строек (Settings.constructionRegistryEnabled): раздел промта про реестр. Тот же кэш на 15 с: отдельного чтения Settings на ход нет. */
  registryEnabled: boolean;
  /**
   * Рубильник «Характер Шабнам» (Settings.shabnamPersonaEnabled, 28.11.2026) — тем же чтением и тем же кэшем на 15 с:
   * отдельный запрос Settings на каждый ход замедлял бы ответ (сторож — ai-assistant-speed-core.test.ts).
   * Значение по правилу одной двери рубильников (isAutomationSwitchOn): нет колонки или строки — умолчание из списка.
   */
  personaEnabled: boolean;
  /** Переписка как у обычного человека (06.12.2026, personaStyle.ts::CASUAL_CHAT_RULE). */
  casualChatEnabled: boolean;
  /** Блок промта «что я делаю сама» из рубильников ролей (12.12.2026, selfRoles.ts): тем же чтением и кэшем. */
  selfRolesBlock: string;
}

interface CacheEntry<T> {
  value: Promise<T>;
  at: number;
}

/** Кэш одного значения на ASSISTANT_RUNTIME_TTL_MS. */
function ttlCache<T>(load: () => Promise<T>) {
  let entry: CacheEntry<T> | null = null;
  return {
    get(): Promise<T> {
      const now = Date.now();
      if (entry && now - entry.at < ASSISTANT_RUNTIME_TTL_MS) return entry.value;
      const next: CacheEntry<T> = { value: load(), at: now };
      entry = next;
      // Отказ не кэшируем: снимаем запись, только если её за это время не заменили.
      next.value.catch(() => {
        if (entry === next) entry = null;
      });
      return next.value;
    },
    reset(): void {
      entry = null;
    },
  };
}

/** Колонки шагов и срока (миграция 20261108090000) — новее остальных полей помощницы. */
function isMissingLimitColumn(err: unknown): boolean {
  const code = (err as { code?: unknown } | null)?.code;
  const text = err instanceof Error ? err.message : String(err);
  // Только НАШИ колонки: P2022 про любую другую колонку — не повод молча брать умолчания.
  return (code === "P2022" || /does not exist|не существует/iu.test(text)) && /aiAssistant(?:MaxRounds|DeadlineSec)|shabnamDailyTipEnabled/.test(text);
}

const SELF_ROLE_SELECT = Object.fromEntries(SELF_ROLE_ITEMS.map((item) => [item.key, true])) as Record<string, true>;

async function readAssistantSettings(): Promise<AssistantSettingsSnapshot> {
  const base = { aiAssistantEnabled: true, groundedSearchEnabled: true, semanticSearchEnabled: true } as const;
  let row: {
    aiAssistantEnabled: boolean; groundedSearchEnabled: boolean; semanticSearchEnabled: boolean;
    aiAssistantMaxRounds?: number; aiAssistantDeadlineSec?: number; constructionRegistryEnabled?: boolean;
    shabnamPersonaEnabled?: boolean; shabnamCasualChatEnabled?: boolean;
  } & Partial<Record<ShabnamRoleSwitchKey, boolean>> & { shabnamTeamGroupChatId?: string | null } | null;
  try {
    row = await prisma.settings.findUnique({
      where: { id: "singleton" },
      select: { ...base, aiAssistantMaxRounds: true, aiAssistantDeadlineSec: true, constructionRegistryEnabled: true, shabnamPersonaEnabled: true, shabnamCasualChatEnabled: true, ...SELF_ROLE_SELECT, shabnamTeamGroupChatId: true },
    });
  } catch (err) {
    // Код выкачен раньше миграции (или она не дошла): ответ не роняем — шаги и срок по умолчанию,
    // а сбой виден в «Здоровье системы». Любой другой отказ базы бросается, как раньше.
    if (!isMissingLimitColumn(err)) throw err;
    void logSystemError(
      "ai",
      `Помощница: нет колонок шагов/срока в Settings (миграция 20261108090000?) — беру значения по умолчанию: ${describeError(err)}`,
      // Один ключ: настройки читаются каждые 15 с, журнал не должен множить одну и ту же запись.
      { dedupKey: "assistant-settings-limit-columns-missing" },
    );
    row = await prisma.settings.findUnique({ where: { id: "singleton" }, select: base });
  }
  return {
    enabled: row?.aiAssistantEnabled === true,
    groundedSearchEnabled: row?.groundedSearchEnabled ?? false,
    semanticSearchEnabled: row?.semanticSearchEnabled ?? false,
    maxRounds: clampAssistantLimit(row?.aiAssistantMaxRounds, ASSISTANT_MAX_ROUNDS),
    deadlineMs: clampAssistantLimit(row?.aiAssistantDeadlineSec, ASSISTANT_DEADLINE_SEC) * 1000,
    registryEnabled: row?.constructionRegistryEnabled !== false,
    personaEnabled: isAutomationSwitchOn(row, "shabnamPersonaEnabled"),
    casualChatEnabled: isAutomationSwitchOn(row, "shabnamCasualChatEnabled"),
    selfRolesBlock: selfRolesBlock((key) => isAutomationSwitchOn(row, key), { teamGroup: Boolean(row?.shabnamTeamGroupChatId) }),
  };
}

const settingsCache = ttlCache(readAssistantSettings);
const geminiCache = ttlCache(() => resolveGeminiRuntime());

/** Тумблеры помощника — одно чтение Settings на 15 секунд. Отказ базы бросается. */
export function loadAssistantSettings(): Promise<AssistantSettingsSnapshot> {
  return settingsCache.get();
}

/**
 * Ключи и модели Gemini — одно чтение Settings на 15 секунд. Сам
 * resolveGeminiRuntime отказ базы не бросает, а откатывается на .env (там это
 * осознанное решение: ИИ не должен падать от недоступной базы).
 */
export function loadAssistantGeminiRuntime(): Promise<GeminiRuntime> {
  return geminiCache.get();
}

/** Сбросить кэш: тесты, переключающие тумблеры в базе между проверками. */
export function resetAssistantRuntimeCache(): void {
  settingsCache.reset();
  geminiCache.reset();
}
