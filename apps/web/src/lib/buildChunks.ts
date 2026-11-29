/**
 * Разбиение сборки на куски (`build.rollupOptions.output.manualChunks` в vite.config.ts).
 * Вынесено в отдельный модуль 29.11.2026, чтобы правило проверялось тестом
 * (buildChunks.test.ts), а не только комментарием. Почему куски именно такие — в
 * комментариях vite.config.ts над `manualChunks`.
 *
 * `@royal-home/shared` БОЛЬШЕ НЕ СОБИРАЕТСЯ В ОДИН КУСОК (29.11.2026).
 * Общий кусок «shared» тянул в стартовую загрузку схемы и таблицы ВСЕХ экранов,
 * включая ленивые: любой модуль пакета, нужный хоть одной странице, попадал в кусок,
 * который грузит вход. Замер: стартовый JS 379 → 316 КБ gzip (−17 %). Теперь каждый
 * модуль пакета едет с тем, кто его зовёт (Rolldown режет сам), а `"sideEffects": false`
 * в packages/shared/package.json даёт выбросить модули бочки, которые веб не зовёт
 * вовсе. Кэш между выкатами от этого только лучше: правка одного файла пакета меняет
 * хеш только его куска, а не всех 370 КБ.
 *
 * Правило класса: в ручной кусок кладём только то, что и так нужно на старте
 * (react, роутер, состояние, иконки оболочки). Общий кусок для «всего пакета X»
 * затаскивает в старт код ленивых экранов.
 */
export const REACT_VENDOR = ["react", "react-dom", "react-router", "react-router-dom", "scheduler", "@remix-run/router"];
export const STATE_VENDOR = ["@tanstack/react-query", "zustand", "use-sync-external-store"];

/**
 * Тела значков «Нового вида» (components/look/royalIconData.ts, ~77 КБ, gzip ~29 КБ) —
 * своим куском (30.11.2026). На старте они нужны всё равно: меню профиля, шапка и
 * круги главной рисуют значки сразу, а имена приходят переменными (адрес раздела,
 * тон строки), так что безопасно отложить часть набора нельзя — пустой значок на
 * первом кадре. Зато файл меняется раз в месяцы, а входной кусок — каждый выкат:
 * внутри входа эти 29 КБ скачивались заново после каждого обновления сайта.
 */
export const ROYAL_ICON_DATA = "/src/components/look/royalIconData.ts";

export function manualChunkFor(id: string): string | undefined {
  const path = id.replace(/\\/g, "/");
  if (path.endsWith(ROYAL_ICON_DATA)) return "royal-icons";
  const pkg = /\/node_modules\/((?:@[^/]+\/)?[^/]+)\//.exec(path)?.[1];
  if (!pkg) return undefined;
  if (REACT_VENDOR.includes(pkg)) return "react-vendor";
  if (pkg === "lucide-react") return "icons";
  if (STATE_VENDOR.includes(pkg)) return "state-vendor";
  return undefined;
}
