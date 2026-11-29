import { AUTOMATION_SWITCH_LABELS, SELLER_SWITCH_LABELS } from "@royal-home/shared";
import { prisma } from "../db.js";
import { isForbiddenSwitchKey, SETTINGS_SWITCHES, writeSettingsBoolean } from "./settingsSwitches.js";
import { isSecretSettingsField, isSystemSettingsField } from "./settingsSnapshots.js";

/**
 * ВСЕ РУБИЛЬНИКИ НАСТРОЕК ДЛЯ ДИРЕКТОРА ЧЕРЕЗ ШАБНАМ (29.11.2026, владелец: «рубильники — отдать ВСЕ»).
 *
 * Список берётся из самой схемы (каждое булево поле Settings), а не руками: новое поле само попадает
 * в реестр с классом опасности по имени. Подписи — из реестров экрана (белый список Шабнам,
 * «Автоматика ИИ», рубильники продавцов); у остальных — ключ, модель объясняет его словами.
 *
 * Классы:
 *  - "safe"      — внутреннее (сторожа, уведомления сотрудникам, отчёты): карточка, одна кнопка, отмена 15 мин.
 *  - "dangerous" — касается клиентов, денег, публикаций, бота клиентов (FORBIDDEN_SWITCH_PATTERNS старого белого
 *                  списка): карточка с пометкой «необратимо» и риском, идёт в часовой лимит опасных.
 *  - "blocked"   — никогда через Шабнам: общий рубильник её же управления, вход и подтверждение личности,
 *                  приватные поля расследований, системные и секретные поля. Только экран CRM.
 */

export type SwitchTier = "safe" | "dangerous" | "blocked";

export interface RegistrySwitch {
  key: string;
  label: string;
  hint: string;
  tier: SwitchTier;
}

const BLOCKED_PATTERNS: readonly RegExp[] = [
  /shabnamAdmin/i,
  /totp|stepUp|twoFactor|2fa|elevation|passkey|login/i,
  /key|token|secret|password/i,
];
const BLOCKED_KEYS = new Set(["securityAutomationEnabled", "postShowingCallEnabled"]);

export function switchTier(key: string): SwitchTier {
  if (BLOCKED_KEYS.has(key) || BLOCKED_PATTERNS.some((re) => re.test(key))) return "blocked";
  if (isSecretSettingsField(key) || isSystemSettingsField(key)) return "blocked";
  return isForbiddenSwitchKey(key) ? "dangerous" : "safe";
}

type RuntimeField = { name: string; type: string; isList?: boolean };
type WithRuntimeDataModel = { _runtimeDataModel?: { models?: Record<string, { fields?: RuntimeField[] }> } };

/** Булевы поля Settings из описания схемы в клиенте Prisma (тот же источник, что lib/settingsSnapshots.ts). */
export function settingsBooleanFields(): string[] {
  const model = (prisma as unknown as WithRuntimeDataModel)._runtimeDataModel?.models?.Settings;
  const names = (model?.fields ?? []).filter((f) => f.type === "Boolean" && !f.isList).map((f) => f.name);
  if (names.length === 0) throw new Error("не удалось прочитать булевы поля Settings из клиента Prisma");
  return names;
}

function labelOf(key: string): { label: string; hint: string } {
  const white = SETTINGS_SWITCHES.find((s) => s.key === key);
  if (white) return { label: white.label, hint: white.hint };
  const auto = (AUTOMATION_SWITCH_LABELS as Record<string, { title: string; on: string; off: string }>)[key];
  if (auto) return { label: auto.title, hint: `Вкл: ${auto.on} Выкл: ${auto.off}` };
  const seller = (SELLER_SWITCH_LABELS as Record<string, { title: string; on: string; off?: string }>)[key];
  if (seller) return { label: seller.title, hint: seller.off ? `Вкл: ${seller.on} Выкл: ${seller.off}` : seller.on };
  // camelCase → слова: «weeklyReportEnabled» → «weekly report».
  const words = key.replace(/Enabled$/, "").replace(/([a-z0-9])([A-Z])/g, "$1 $2").toLowerCase();
  return { label: words, hint: "" };
}

let cache: RegistrySwitch[] | null = null;

export function switchRegistry(): RegistrySwitch[] {
  if (cache) return cache;
  cache = settingsBooleanFields().map((key) => ({ key, ...labelOf(key), tier: switchTier(key) }));
  return cache;
}

export function findRegistrySwitch(key: string): RegistrySwitch | null {
  return switchRegistry().find((s) => s.key === key) ?? null;
}

const norm = (text: string) => text.toLowerCase().replace(/ё/g, "е").replace(/[^\p{L}\p{N}\s]/gu, " ");
const STOP = new Set(["включи", "выключи", "включить", "выключить", "рубильник", "рубильники", "отключи", "отключить", "и", "в", "на", "по", "про", "для", "не", "фаъол", "хомуш", "кун"]);

/**
 * Поиск рубильника по смыслу просьбы: слова запроса против подписи, пояснения и ключа.
 * Совпадение основ по первым 5 буквам — кириллица без морфологии («уведомления» ≈ «уведомлений»).
 */
export function searchSwitches(query: string, limit = 5): (RegistrySwitch & { score: number })[] {
  const words = norm(query).split(/\s+/).filter((w) => w.length >= 3 && !STOP.has(w));
  if (words.length === 0) return [];
  const scored = switchRegistry().map((s) => {
    const label = norm(s.label);
    const hay = `${label} ${norm(s.hint)} ${norm(s.key.replace(/([a-z])([A-Z])/g, "$1 $2"))}`;
    let score = 0;
    for (const w of words) {
      const stem = w.slice(0, Math.min(5, w.length));
      if (s.key.toLowerCase() === w) score += 10;
      if (label.includes(stem)) score += 3;
      else if (hay.includes(stem)) score += 1;
    }
    return { ...s, score };
  });
  return scored.filter((s) => s.score > 0).sort((a, b) => b.score - a.score).slice(0, limit);
}

export async function readRegistrySwitch(key: string): Promise<boolean | null> {
  const row = (await prisma.settings.findUnique({ where: { id: "singleton" } })) as unknown as Record<string, unknown> | null;
  const value = row?.[key];
  return typeof value === "boolean" ? value : null;
}

/** Переключить рубильник реестра (кроме "blocked"). Запись — общей дверью writeSettingsBoolean. */
export async function setRegistrySwitch(input: {
  key: string;
  on: boolean;
  actor: { id: string; name: string };
  meta?: Record<string, string>;
}): Promise<{ ok: true; changed: boolean; before: boolean | null; after: boolean } | { ok: false; error: string }> {
  const def = findRegistrySwitch(input.key);
  if (!def) return { ok: false, error: "Такого рубильника в Настройках нет" };
  if (def.tier === "blocked") return { ok: false, error: "Этот рубильник через Шабнам не переключается — только в Настройках CRM" };
  const before = await readRegistrySwitch(def.key);
  if (before === input.on) return { ok: true, changed: false, before, after: input.on };
  await writeSettingsBoolean(def.key, input.on, input.actor, input.meta);
  return { ok: true, changed: true, before, after: input.on };
}

/** «Что менялось в Настройках» — из журнала SETTINGS_UPDATE: кто, когда, через что, какие поля. */
export async function recentSettingsChanges(days: number, limit = 10) {
  const since = new Date(Date.now() - Math.min(Math.max(days, 1), 90) * 86_400_000);
  const rows = await prisma.auditLog.findMany({
    where: { action: "SETTINGS_UPDATE", createdAt: { gte: since } },
    orderBy: { createdAt: "desc" },
    take: limit,
    select: { createdAt: true, meta: true, agentName: true },
  });
  return rows.map((r) => {
    const meta = (r.meta ?? {}) as Record<string, unknown>;
    const fields = Array.isArray(meta.fields) ? (meta.fields as string[]).slice(0, 10) : [];
    return {
      at: r.createdAt,
      who: r.agentName || "—",
      via: meta.source === "assistant" || meta.source === "assistant-undo" ? "Шабнам" : "CRM",
      // Секретные поля — только имя, без значения.
      changes: fields.map((f) => ({
        key: f,
        label: findRegistrySwitch(f)?.label ?? f,
        value: isSecretSettingsField(f) ? "(скрыто)" : typeof meta[f] === "boolean" ? (meta[f] ? "включён" : "выключен") : undefined,
      })),
    };
  });
}
