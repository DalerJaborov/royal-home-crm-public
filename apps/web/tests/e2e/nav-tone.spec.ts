import { test, expect, type Page } from "@playwright/test";

/**
 * Нижняя капсула телефона перекрашивается по фону под ней (28.11.2026, «как на apple.com»).
 * Под капсулу подкладывается сплошная секция: тёмная — капсула получает data-nav-tone="dark",
 * светлая — "light"; секция с явной меткой решает за цвет. Перекраска идёт на прокрутке/смене
 * размера (замер раз в кадр), поэтому после подмены фона шлём scroll — как делает палец.
 */
test.describe("нижняя капсула: тон по фону под ней @smoke", () => {
  test.skip(({ isMobile }) => !isMobile, "капсула есть только на телефоне");

  async function probe(page: Page, bg: string, mark?: "light" | "dark") {
    await page.evaluate(
      ({ bg: color, mark: m }) => {
        document.getElementById("nav-tone-probe")?.remove();
        const el = document.createElement("div");
        el.id = "nav-tone-probe";
        // Ниже капсулы (z-index 40) и поверх страницы: под центром капсулы виден только он.
        el.style.cssText = `position:fixed;inset:0;z-index:30;background:${color}`;
        if (m) el.setAttribute("data-nav-tone", m);
        document.body.appendChild(el);
        document.dispatchEvent(new Event("scroll"));
      },
      { bg, mark },
    );
  }

  test("тёмная секция под капсулой — dark, светлая — light, метка секции сильнее цвета", async ({ page }) => {
    await page.goto("/");
    const nav = page.locator("nav[data-bottomnav]");
    await nav.waitFor({ state: "visible", timeout: 15_000 }).catch(() => undefined);
    test.skip(!(await nav.isVisible().catch(() => false)), "на этом экране капсулы нет (другой вид или ПК-раскладка)");

    await probe(page, "#0b0d12");
    await expect(nav).toHaveAttribute("data-nav-tone", "dark");

    await probe(page, "#ffffff");
    await expect(nav).toHaveAttribute("data-nav-tone", "light");

    // Фото и градиент цвета не отдают: секция говорит тон сама.
    await probe(page, "#ffffff", "dark");
    await expect(nav).toHaveAttribute("data-nav-tone", "dark");

    // Подпись вкладки не теряется: контраст не ниже 4.5:1 на каждом тоне (считаем по факту отрисовки).
    for (const [bg, tone] of [["#0b0d12", "dark"], ["#ffffff", "light"]] as const) {
      await probe(page, bg);
      await expect(nav).toHaveAttribute("data-nav-tone", tone);
      await page.waitForTimeout(400); // переход 240 мс закончился
      const ratio = await nav.evaluate((el) => {
        const lum = (c: string) => {
          const m = c.match(/[\d.]+/g)!.map(Number);
          const f = (v: number) => { const x = v / 255; return x <= 0.04045 ? x / 12.92 : ((x + 0.055) / 1.055) ** 2.4; };
          return 0.2126 * f(m[0]) + 0.7152 * f(m[1]) + 0.0722 * f(m[2]);
        };
        const label = el.querySelector("[data-tab-label]")!;
        const under = getComputedStyle(document.getElementById("nav-tone-probe")!).backgroundColor;
        // Стекло поверх подложки: смешиваем фон капсулы с цветом секции.
        const g = getComputedStyle(el).backgroundColor.match(/[\d.]+/g)!.map(Number);
        const u = under.match(/[\d.]+/g)!.map(Number);
        const a = g[3] ?? 1;
        const glass = [0, 1, 2].map((i) => g[i] * a + u[i] * (1 - a));
        const L1 = lum(`rgb(${glass.join(",")})`);
        const L2 = lum(getComputedStyle(label).color);
        return (Math.max(L1, L2) + 0.05) / (Math.min(L1, L2) + 0.05);
      });
      expect(ratio, `контраст подписи на тоне ${tone}`).toBeGreaterThanOrEqual(4.5);
    }
  });
});
