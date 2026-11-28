import { useEffect, type RefObject } from "react";
import { useLocation } from "react-router-dom";
import { toneFromStack, type NavTone } from "../lib/navTone";

/**
 * Ставит `data-nav-tone="light|dark"` на нижнюю капсулу телефона по цвету фона под её центром
 * (стили — theme-2026-clean-nav-tone.css). Один замер за кадр: прокрутка любого контейнера
 * (слушатель на захвате, пассивный), размер окна, смена маршрута и темы. Атрибут пишется
 * напрямую в DOM, а не через состояние React: перекраска не должна перерисовывать капсулу, а
 * серверная разметка (сторож BottomNav.test.tsx сверяет её хешем) остаётся прежней.
 */
export function useNavTone(ref: RefObject<HTMLElement | null>, enabled: boolean): void {
  const { pathname } = useLocation();

  useEffect(() => {
    const nav = ref.current;
    if (!enabled || !nav || typeof window === "undefined" || typeof document.elementsFromPoint !== "function") return;

    let frame = 0;
    let current: NavTone | null = null;

    const measure = () => {
      frame = 0;
      // Капсула скрыта (ПК, открыта переписка, клавиатура) — мерить нечего.
      if (!nav.isConnected || nav.getClientRects().length === 0) return;
      const rect = nav.getBoundingClientRect();
      const stack = document.elementsFromPoint(rect.left + rect.width / 2, rect.top + rect.height / 2);
      const page = getComputedStyle(document.documentElement).getPropertyValue("--rh-ui-bg");
      const next = toneFromStack(stack, window, { ignore: nav, prev: current, fallbackColor: page });
      if (next !== current) {
        current = next;
        nav.setAttribute("data-nav-tone", next);
      }
    };
    const schedule = () => {
      if (!frame) frame = requestAnimationFrame(measure);
    };

    schedule();
    // Данные и картинки экрана приезжают уже после маршрута: ещё два замера без прокрутки.
    const late = [window.setTimeout(schedule, 400), window.setTimeout(schedule, 1400)];
    document.addEventListener("scroll", schedule, { capture: true, passive: true });
    window.addEventListener("resize", schedule, { passive: true });
    const theme = new MutationObserver(schedule);
    theme.observe(document.documentElement, { attributes: true, attributeFilter: ["class", "data-theme", "data-ui-look"] });
    return () => {
      if (frame) cancelAnimationFrame(frame);
      late.forEach((t) => window.clearTimeout(t));
      document.removeEventListener("scroll", schedule, { capture: true });
      window.removeEventListener("resize", schedule);
      theme.disconnect();
      nav.removeAttribute("data-nav-tone");
    };
  }, [ref, enabled, pathname]);
}
