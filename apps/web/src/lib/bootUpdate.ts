import { applyAppUpdate } from "./appUpdateReload";
import { markUpdateApplied } from "./appUpdateNotice";

/**
 * ОБНОВЛЕНИЕ ПРЯМО НА ЭКРАНЕ ЗАПУСКА (28.11.2026, решение владельца: «обновление должно
 * проверяться во время заставки, на ней написано "Идёт обновление" со шкалой; посреди
 * работы приложение сбрасываться не должно»).
 *
 * КОГДА РАБОТАЕТ. Только при холодном запуске установленного приложения, пока на экране
 * блок #boot (index.html): человек ещё ничего не открыл и не ввёл, терять нечего. В
 * обычной вкладке и посреди рабочего дня этого модуля нет — там по-прежнему работает
 * UpdatePrompt (lib/appUpdateFlow.ts) со всеми его «не прерывать, пока печатает».
 *
 * ПОРЯДОК.
 *  1. Нет сети, или воркера ещё нет (первая установка — это и есть свежая сборка) —
 *     сразу открываемся как есть, ничего не ждём: приложение целиком лежит в кэше.
 *  2. Лёгкий /version.json (десятки байт) с потолком BOOT_UPDATE_CHECK_MS. Не ответил
 *     (плохая связь) — открываемся как есть, обновимся на следующем запуске или
 *     обычным путём. Совпала версия — открываемся.
 *  3. Версия другая — на заставке «Идёт обновление» и шкала; просим браузер перечитать
 *     sw.js и ждём, пока новая сборка скачается (потолок BOOT_UPDATE_WAIT_MS). Скачалась —
 *     applyAppUpdate (тот же путь и та же защита от вечной петли, что и в рабочее
 *     время): SKIP_WAITING + перезагрузка, интерфейс до этого НЕ рисуется.
 *     Не успела за потолок — шкалу убираем и открываемся как есть.
 *
 * ШКАЛА ЧЕСТНАЯ ПО СМЫСЛУ, НО НЕ ПО БАЙТАМ: воркер качает прекеш внутри браузера и
 * прогресса не сообщает, поэтому полоска плавно ползёт к 90 % по времени и достигает
 * 100 % только когда новая сборка реально готова.
 *
 * РУБИЛЬНИК (умолчание ВКЛ): сборка с VITE_BOOT_UPDATE=0 выключает целиком; на одном
 * устройстве — localStorage["rh:boot-update"]="0" (isBootUpdateEnabled).
 */
export const BOOT_UPDATE_CHECK_MS = 2_500;
export const BOOT_UPDATE_WAIT_MS = 20_000;
const POLL_MS = 250;
/** Время, за которое полоска доходит примерно до 63 % своего потолка в 90 %. */
const PROGRESS_TAU_MS = 6_000;
export const BOOT_UPDATE_OFF_KEY = "rh:boot-update";

export type BootUpdateOutcome =
  | "offline" // нет сети — открываемся из кэша
  | "no-worker" // воркера нет (первая установка) — ждать нечего
  | "unreachable" // /version.json не ответил за потолок
  | "current" // версия совпала
  | "timeout" // новая сборка не успела скачаться — открываемся как есть
  | "gave-up" // защита от петли не пускает — открываемся как есть
  | "applying"; // подмена начата, страница вот-вот перезагрузится

export interface BootUpdateUi {
  show(): void;
  progress(fraction: number): void;
  hide(): void;
}

export interface BootUpdateDeps {
  currentVersion: string;
  online: () => boolean;
  hasController: () => boolean;
  fetchServerVersion: (timeoutMs: number) => Promise<string | null>;
  getRegistration: () => Promise<ServiceWorkerRegistration | undefined>;
  ui: BootUpdateUi;
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
  /** Подмена: в тестах — заглушка. */
  apply?: (registration: ServiceWorkerRegistration, serverVersion: string) => Promise<"applying" | "gave-up">;
}

export function isBootUpdateEnabled(): boolean {
  const env = (import.meta as unknown as { env?: Record<string, string | undefined> }).env;
  if (env?.VITE_BOOT_UPDATE === "0") return false;
  try {
    if (localStorage.getItem(BOOT_UPDATE_OFF_KEY) === "0") return false;
  } catch {
    // хранилище закрыто — рубильник по умолчанию включён
  }
  return true;
}

/** 0 → 0, дальше плавно к 0,9 и не выше: 100 % ставит только готовая сборка. */
export function bootProgressAt(elapsedMs: number): number {
  return 0.9 * (1 - Math.exp(-Math.max(0, elapsedMs) / PROGRESS_TAU_MS));
}

async function defaultApply(registration: ServiceWorkerRegistration, serverVersion: string): Promise<"applying" | "gave-up"> {
  markUpdateApplied(__APP_VERSION__);
  const branch = await applyAppUpdate({
    needRefresh: true,
    currentVersion: __APP_VERSION__,
    targetVersion: serverVersion,
    updateServiceWorker: async () => {
      registration.waiting?.postMessage({ type: "SKIP_WAITING" });
    },
  });
  return branch === "gave-up" ? "gave-up" : "applying";
}

export async function runBootUpdate(deps: BootUpdateDeps): Promise<BootUpdateOutcome> {
  const now = deps.now ?? Date.now;
  const sleep = deps.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
  const apply = deps.apply ?? defaultApply;

  if (!deps.online()) return "offline";
  if (!deps.hasController()) return "no-worker";

  const server = await deps.fetchServerVersion(BOOT_UPDATE_CHECK_MS).catch(() => null);
  if (!server) return "unreachable";
  if (server === deps.currentVersion) return "current";

  deps.ui.show();
  const startedAt = now();
  const deadline = startedAt + BOOT_UPDATE_WAIT_MS;

  const registration = await deps.getRegistration().catch(() => undefined);
  if (!registration) {
    deps.ui.hide();
    return "no-worker";
  }

  if (!registration.waiting) {
    // update() сам может зависнуть на плохой сети — не дольше потолка.
    await Promise.race([registration.update().catch(() => undefined), sleep(BOOT_UPDATE_WAIT_MS)]);
    while (!registration.waiting && now() < deadline) {
      deps.ui.progress(bootProgressAt(now() - startedAt));
      await sleep(POLL_MS);
    }
  }

  if (!registration.waiting) {
    deps.ui.hide();
    return "timeout";
  }

  deps.ui.progress(1);
  const result = await apply(registration, server);
  if (result === "gave-up") {
    deps.ui.hide();
    return "gave-up";
  }
  return "applying";
}

/** /version.json без кэша, с потолком; null — не ответил или ответ непонятен. */
export async function fetchServerVersionWithTimeout(timeoutMs: number): Promise<string | null> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetch(`/version.json?t=${Date.now()}`, { cache: "no-store", signal: controller.signal });
    if (!res.ok) return null;
    const data = (await res.json()) as { version?: unknown };
    return typeof data.version === "string" && data.version ? data.version : null;
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

/** Заставка из index.html: режим «Идёт обновление» + полоска. Нет блока — всё молча no-op. */
export function bootSplashUpdateUi(): BootUpdateUi {
  const el = () => document.getElementById("boot");
  return {
    show() {
      el()?.classList.add("upd");
    },
    progress(fraction) {
      el()?.style.setProperty("--p", `${Math.round(Math.min(1, Math.max(0, fraction)) * 100)}%`);
    },
    hide() {
      el()?.classList.remove("upd");
    },
  };
}

/** Для main.tsx: запускается только пока есть #boot (установленное приложение). */
export function startBootUpdate(): Promise<BootUpdateOutcome | "skipped"> {
  if (!document.getElementById("boot") || !document.documentElement.hasAttribute("data-boot")) {
    return Promise.resolve("skipped");
  }
  if (!isBootUpdateEnabled()) return Promise.resolve("skipped");
  const hasSw = "serviceWorker" in navigator;
  return runBootUpdate({
    currentVersion: __APP_VERSION__,
    online: () => navigator.onLine !== false,
    hasController: () => hasSw && !!navigator.serviceWorker.controller,
    fetchServerVersion: fetchServerVersionWithTimeout,
    getRegistration: async () => (hasSw ? navigator.serviceWorker.getRegistration() : undefined),
    ui: bootSplashUpdateUi(),
  }).catch(() => "unreachable" as const);
}
