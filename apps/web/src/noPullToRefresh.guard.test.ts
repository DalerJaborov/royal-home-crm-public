import { existsSync, readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

/**
 * «ПОТЯНИ ДЛЯ ОБНОВЛЕНИЯ» УБРАН (30.11.2026, задача «как настоящее приложение»).
 *
 * Жест растягивал страницу под пальцем и на отпускании перезапрашивал все данные CRM разом.
 * Свежесть держат поток событий, возврат в приложение и тихие интервалы хуков. Сторож держит
 * обе половины: жест не вернулся, а экраны, где он был единственным ручным способом, обновляются сами.
 */
const read = (path: string) => readFileSync(new URL(path, import.meta.url), "utf8");

describe("без жеста «потяни для обновления»", () => {
  it("компонента и обёртки в раскладке больше нет", () => {
    expect(existsSync(new URL("./components/PullToRefresh.tsx", import.meta.url))).toBe(false);
    expect(read("./layouts/AppLayout.tsx")).not.toMatch(/PullToRefresh/);
  });

  it.each([
    ["./hooks/useClients.ts", "useClients"],
    ["./hooks/useProperties.ts", "useProperties"],
  ])("%s: список обновляется сам и без потока событий", (path, hook) => {
    const src = read(path);
    const body = src.slice(src.indexOf(`export function ${hook}(`));
    const query = body.slice(0, body.indexOf("\n}\n"));
    expect(query).toMatch(/refetchInterval: LIST_FALLBACK_REFETCH_MS/);
  });

  it.each([
    ["./hooks/useConversations.ts", /refetchInterval: 300_000/],
    ["./hooks/useNotifications.ts", /refetchInterval: 300_000/],
    ["./hooks/useMissionControl.ts", /refetchInterval: enabled \? 60_000/],
  ])("%s: свой тихий интервал на месте", (path, re) => {
    expect(read(path)).toMatch(re);
  });

  it("поток событий освежает эти списки при возврате в приложение", () => {
    const live = read("./lib/liveEvents.ts");
    const resume = live.slice(live.indexOf("const ON_RESUME"), live.indexOf("];", live.indexOf("const ON_RESUME")));
    for (const key of ["clients", "conversations", "notifications", "mission-control", "properties"]) {
      expect(resume).toContain(`["${key}"]`);
    }
  });
});
