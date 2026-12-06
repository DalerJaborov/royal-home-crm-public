import { Suspense, useEffect, useRef, useState, type MouseEvent as ReactMouseEvent } from "react";
import { Link, NavLink, useLocation } from "react-router-dom";
import { ChevronDown, House, Plus, SlidersHorizontal, Sparkles } from "lucide-react";
import { useNavigation, type NavItem } from "../../lib/navigation";
import { ROYAL_PRIORITY, defaultCleanNavigation, navGroupsKey, partitionCleanNavigation, readOpenNavGroups, royalSideNavigation, type RoyalNavGroup } from "../../lib/cleanNavigationOrder";
import { useUiPrefs } from "../../store/uiPrefs";
export { partitionCleanNavigation } from "../../lib/cleanNavigationOrder";
import { useCan, useCanCreateProperty } from "../../lib/permissions";
import { useAuthStore } from "../../store/auth";
import { mcOk, useMissionControlLive } from "../../hooks/useMissionControl";
import { CleanCriticalNotice } from "./CleanCriticalNotice";
import { useShellStore } from "../../store/shell";
import { ASSISTANT_ENTRY_LABEL, ASSISTANT_ENTRY_TITLE, useAssistantEntry } from "../../hooks/useAssistantEntry";
import { Topbar } from "../Topbar";
import { CButton, CLink } from "./ui";
import { useTodayBadge } from "../look/shell/useTodayBadge";
import { lazyWithReload } from "../../lib/lazyWithReload";
import { permitsCleanChunkWarming, scheduleCleanRouteChunks, warmCleanRouteChunk, type WarmConnection } from "../../lib/cleanRouteChunks";

function warmOnIntent(path: string) {
  if (navigator.onLine === false) return;
  if (!permitsCleanChunkWarming((navigator as Navigator & { connection?: WarmConnection }).connection)) return;
  // Optional warming failure must not trigger the route's deployment recovery.
  void warmCleanRouteChunk(path).catch(() => {});
}


/** Редактор порядка меню открывают редко, а с ним ехала библиотека перетаскивания
 *  (@dnd-kit, ~42 КБ) в стартовом куске у всех. Своим куском — грузится по нажатию (29.11.2026). */
const CleanNavigationOrderSheet = lazyWithReload(() => import("./CleanNavigationOrderSheet").then((m) => ({ default: m.CleanNavigationOrderSheet })));

/** «Новый вид»: значки меню своим куском — тем, у кого вида нет, он не грузится. */
const RoyalNavIcon = lazyWithReload(() => import("../look/RoyalNavIcon"));

/** Точка «есть новое» вместо суммы чужих счётчиков (06.12.2026): названия разделов — для чтения с экрана. */
function NavDot({ sources }: { sources: string[] }) {
  return <><span className="ry-nav-dot" aria-hidden="true" /><span className="sr-only">Есть новое: {sources.join(", ")}</span></>;
}

function Tab({ item, royal }: { item: NavItem; royal?: boolean }) {
  return <NavLink to={item.to} end={item.end} className="clean-tab" title={royal ? item.label : undefined} onPointerEnter={() => warmOnIntent(item.to)} onPointerDown={() => warmOnIntent(item.to)} onFocus={() => warmOnIntent(item.to)}>
    {royal ? ({ isActive }) => <>
      <span className="ry-nav-glyph" aria-hidden="true"><Suspense fallback={null}><RoyalNavIcon to={item.to} active={isActive} /></Suspense></span>
      <span className="ry-nav-label">{item.label}</span>
      {item.badgeSources?.length ? <NavDot sources={item.badgeSources} /> : !!item.badge && <><span className="clean-nav-count" aria-hidden="true">{item.badge > 99 ? "99+" : item.badge}</span><span className="sr-only">{item.badgeQuiet ? "Всего" : "Новых"}: {item.badge}</span></>}
    </> : <>{item.label}
    {!!item.badge && <><span className="clean-nav-count" aria-hidden="true">{item.badge > 99 ? "99+" : item.badge}</span><span className="sr-only">{item.badgeQuiet ? "Всего" : "Новых"}: {item.badge}</span></>}
    </>}
  </NavLink>;
}

/**
 * Главные пункты бокового меню «Нового вида». Своим компонентом: метка «Сегодня» (useTodayBadge — сколько
 * пунктов «Требует внимания сейчас», макет «Сегодня 3») запрашивает данные только в новом виде и только
 * при праве `dashboard.analytics`.
 */
function RoyalPrimaryTabs({ items }: { items: NavItem[] }) {
  const todayBadge = useTodayBadge(true);
  return <>{items.map((item) => <Tab key={item.to} item={item.to === "/" && todayBadge && !item.badge ? { ...item, badge: todayBadge } : item} royal />)}</>;
}

/** Ключ запомненного раскрытия «Ещё» (тот же список раскрытых групп на устройстве). */
const ROYAL_MORE_KEY = "more";

/**
 * «ЕЩЁ» БОКОВОГО МЕНЮ «Нового вида» (макет 27.11.2026, пачка shell2): шесть главных
 * пунктов сверху, всё остальное — одной раскрывающейся группой. Внутри разделы
 * идут прежними группами (Работа, Команда и контроль, Отчёты, Маркетинг, Система)
 * под тихими подзаголовками: ни один раздел не потерян, каждый путь — один раз.
 * Свёрнута, пока человек сам её не открыл (запоминается на этом устройстве) или
 * пока в ней открытый сейчас раздел. Непрочитанное внутри видно на свёрнутом заголовке точкой.
 */
function RoyalNavMore({ groups, active }: { groups: RoyalNavGroup[]; active: boolean }) {
  const agentId = useAuthStore((state) => state.agent?.id);
  const [open, setOpen] = useState(() => active || readOpenNavGroups(agentId).includes(ROYAL_MORE_KEY));
  useEffect(() => { if (active) setOpen(true); }, [active]);
  // Раньше здесь была сумма всех счётчиков внутри «Ещё» — число, которое ничего не говорит. Теперь свёрнутая
  // «Ещё» показывает точку и называет разделы, где есть новое; у раскрытой счётчики стоят у самих пунктов.
  const lit = groups.flatMap((group) => group.items).filter((item) => !item.badgeQuiet && (item.badge ?? 0) > 0).map((item) => item.label);
  // Запоминается только нажатие человека: раскрытие из-за открытого раздела — нет.
  const toggle = (event: ReactMouseEvent) => {
    event.preventDefault();
    const next = !open;
    setOpen(next);
    try {
      const keys = new Set(readOpenNavGroups(agentId));
      if (next) keys.add(ROYAL_MORE_KEY); else keys.delete(ROYAL_MORE_KEY);
      window.localStorage.setItem(navGroupsKey(agentId), JSON.stringify([...keys]));
    } catch { /* Без хранилища «Ещё» просто не запомнит положение. */ }
  };
  return <details className="ry-nav-group ry-nav-more" open={open}>
    <summary className="ry-nav-group-title" onClick={toggle}>
      <span className="ry-nav-glyph" aria-hidden="true"><Suspense fallback={null}><RoyalNavIcon to="/more" active={open} /></Suspense></span>
      <span className="ry-nav-label">Ещё</span>
      {!open && lit.length > 0 && <NavDot sources={lit} />}
      <ChevronDown aria-hidden="true" className="ry-nav-group-chev" />
    </summary>
    {groups.map((group) => <div key={group.key} className="ry-nav-sub" role="group" aria-label={group.title}>
      <span className="ry-nav-sub-title" aria-hidden="true">{group.title}</span>
      {group.items.map((item) => <Tab key={item.to} item={item} royal />)}
    </div>)}
  </details>;
}

/**
 * `royal` — «Новый вид» (AppLayout решает по ответу сервера). Разметка та же,
 * меняются три вещи: у вкладок значок, на ПК вкладки встают боковым меню
 * (theme-look-royal.css), а остальные разделы — свёрнутыми группами под чертой
 * (пачка B, 20.11.2026: было 33 строки подряд), а не в выпадающем «Ещё»: из
 * бокового меню по-прежнему достижим ВЕСЬ реестр навигации, каждый путь — один раз.
 */
export function CleanShell({ royal = false }: { royal?: boolean }) {
  const { main, all } = useNavigation();
  const [tabCapacity, setTabCapacity] = useState(6);
  const actorId = useAuthStore((state) => state.agent?.id);
  const epoch = useAuthStore((state) => state.sessionEpoch);
  const storedOwner = useUiPrefs((state) => state.navigationOwnerId);
  const storedOrder = useUiPrefs((state) => state.desktopNavigationOrder);
  const savedOrder = storedOwner === actorId ? storedOrder : [];
  const saveOrder = useUiPrefs((state) => state.saveDesktopNavigationOrder);
  const prefsHydrated = useUiPrefs((state) => state.serverHydrated);
  const [navigationEditor, setNavigationEditor] = useState<{ actorId: string; epoch: number } | null>(null);
  const { tabs, overflow } = partitionCleanNavigation(main, all, tabCapacity, savedOrder);
  const side = royalSideNavigation(main, all, savedOrder);
  const permittedPaths = [...new Set([...main, ...all].map((item) => item.to))].sort().join("\n");
  useEffect(() => {
    if (!actorId) return;
    const permitted = permittedPaths.split("\n");
    const mobile = !window.matchMedia("(min-width: 820px)").matches;
    const paths = mobile ? ["/messages", "/clients", "/properties"].filter((path) => permitted.includes(path)) : permitted;
    return scheduleCleanRouteChunks(paths, { isActive: () => {
      const current = useAuthStore.getState();
      return current.agent?.id === actorId && current.sessionEpoch === epoch;
    } });
  }, [actorId, epoch, permittedPaths]);
  const overflowUnread = overflow.reduce((total, item) => total + (item.badgeQuiet ? 0 : item.badge ?? 0), 0);
  const canCreate = useCanCreateProperty();
  const { pathname } = useLocation();
  // `all` is rebuilt on every counter refresh; only a route change may move focus.
  const routeLabel = defaultCleanNavigation(main, all).sort((a, b) => b.to.length - a.to.length).find((item) => pathname === item.to || item.to !== "/" && pathname.startsWith(`${item.to}/`))?.label;
  useEffect(() => {
    document.title = `${routeLabel ?? "Royal Home"} · Royal Home CRM`;
  }, [routeLabel]);
  useEffect(() => {
    if (document.activeElement === document.body || document.activeElement?.closest(".clean-tabs, .clean-more-panel")) document.getElementById("main")?.focus({ preventScroll: true });
  }, [pathname]);
  const back = useShellStore((s) => s.back);
  const ownHeader = useShellStore((s) => s.ownHeader);
  const title = useShellStore((s) => s.title);
  // Панель помощника одна на все входы и монтируется в AssistantHost (AppLayout).
  const assistantEntry = useAssistantEntry();
  const menu = useRef<HTMLDetailsElement>(null);
  const header = useRef<HTMLElement>(null);
  const menuButton = useRef<HTMLElement>(null);
  const openNavigationEditor = () => {
    if (!actorId || !prefsHydrated) return;
    if (menu.current) menu.current.open = false;
    menuButton.current?.focus();
    setNavigationEditor({ actorId, epoch });
  };
  const context = !!back || ownHeader || pathname === "/messages";
  const activeOverflow = overflow.find((item) => pathname === item.to || (!item.end && pathname.startsWith(`${item.to}/`)));
  useEffect(() => { if (menu.current) menu.current.open = false; }, [pathname]);
  useEffect(() => {
    const node = header.current;
    const frame = node?.parentElement;
    if (!node || !frame) return;
    // ШАПКА НЕ ДВИГАЕТ СТРАНИЦУ ПРИ СВЁРТЫВАНИИ (28.11.2026, «Календарь», кадры 138→111).
    // Крупное название экрана (RoyalTopbarRow) на узком телефоне стоит второй строкой и при
    // прокрутке (> 12 px) уходит в одну строку с кнопками: липкая шапка худеет на 27 px, всё
    // ниже подпрыгивает вверх под пальцем (iOS Safari не умеет якорить прокрутку). Теперь
    // убавку отдаём обратно полем ПОД шапкой: сумма «шапка + поле» не меняется, шапка наверху
    // остаётся компактной, а поле уезжает вместе со страницей. Высоту «развёрнутой» шапки
    // запоминаем, пока страница наверху.
    let restHeight = 0;
    const measure = () => {
      const bounds = node.getBoundingClientRect();
      const collapsed = !!node.querySelector("[data-ry-top][data-scrolled]");
      if (!collapsed) restHeight = bounds.height;
      const gap = collapsed && restHeight > bounds.height ? Math.round(restHeight - bounds.height) : 0;
      node.style.marginBottom = gap ? `${gap}px` : "";
      frame.style.setProperty("--clean-header-height", `${bounds.height + 8}px`);
      setTabCapacity(window.matchMedia("(min-width: 820px)").matches ? 6 : 4);
    };
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(node);
    return () => { observer.disconnect(); node.style.marginBottom = ""; frame.style.removeProperty("--clean-header-height"); };
  }, []);
  useEffect(() => {
    const closeOutside = (event: PointerEvent) => {
      if (menu.current?.open && event.target instanceof Node && !menu.current.contains(event.target)) menu.current.open = false;
    };
    document.addEventListener("pointerdown", closeOutside);
    return () => document.removeEventListener("pointerdown", closeOutside);
  }, []);

  return <>
    <header ref={header} className={`clean-header${context ? " clean-header-context" : ""}${ownHeader || pathname === "/messages" ? " clean-header-own" : ""}`}>
      <Link to="/" className="clean-brand" aria-label="Royal Home CRM · Главная">
        {/* «Новый вид»: знак Royal Home (герб с сайта, как в макете) вместо синего домика. */}
        {royal ? <img className="ry-brand-crest" src="/brand/royal-home-crest.png" alt="" width={36} height={36} /> : <span><House aria-hidden="true" /></span>}
        <b className="clean-brand-desktop">{royal ? "Royal Home" : "Royal Home CRM"}</b>
        <b className="clean-brand-mobile">{title ?? "Royal Home"}</b>
      </Link>
      <nav className="clean-tabs" aria-label="Основные разделы">
        {royal ? <>
          <RoyalPrimaryTabs items={side.primary} />
          {side.groups.length > 0 && <RoyalNavMore groups={side.groups}
            active={side.groups.some((group) => group.items.some((item) => pathname === item.to || (!item.end && item.to !== "/" && pathname.startsWith(`${item.to}/`))))} />}
        </> : tabs.map((item) => <Tab key={item.to} item={item} />)}
      </nav>
      {!royal && overflow.length > 0 && <details ref={menu} className="clean-more" data-active={!!activeOverflow || undefined} onBlur={(event) => {
        if (event.relatedTarget instanceof Node && !event.currentTarget.contains(event.relatedTarget)) event.currentTarget.open = false;
      }} onKeyDown={(event) => {
        if (event.key === "Escape" && menu.current) { menu.current.open = false; menuButton.current?.focus(); }
      }}>
        <summary ref={menuButton} aria-label={`${activeOverflow?.label ?? "Ещё"} — все разделы${overflowUnread ? `. Новых: ${overflowUnread}` : ""}`}><span>{activeOverflow?.label ?? "Ещё"}</span>{!!overflowUnread && <span className="clean-nav-count" aria-hidden="true">{overflowUnread > 99 ? "99+" : overflowUnread}</span>}<ChevronDown aria-hidden="true" /></summary>
        <nav aria-label="Остальные разделы" className="clean-more-panel">
          {overflow.map((item) => <NavLink key={item.to} to={item.to} end={item.end} onPointerEnter={() => warmOnIntent(item.to)} onFocus={() => warmOnIntent(item.to)} onClick={() => { if (menu.current) menu.current.open = false; }}>
            <item.icon aria-hidden="true" /><span>{item.label}</span>{!!item.badge && <><span className="clean-nav-count" aria-hidden="true">{item.badge > 99 ? "99+" : item.badge}</span><span className="sr-only">{item.badgeQuiet ? "Всего" : "Новых"}: {item.badge}</span></>}
          </NavLink>)}
          {actorId && <CButton variant="soft" className="mt-2 w-full justify-start" disabled={!prefsHydrated} aria-label="Настроить порядок вкладок" onClick={openNavigationEditor}><SlidersHorizontal /><span>Порядок вкладок</span></CButton>}
        </nav>
      </details>}
      {/* «Новый вид»: порядок вкладок, ИИ-помощник и тема — в меню профиля, «+» — круглой кнопкой
          у колокола (Topbar → RoyalTopbarRow). Здесь у него инструментов нет. */}
      {!royal && <div className="clean-header-tools">
        {actorId && (royal || overflow.length === 0) && <CButton variant="soft" size="icon-md" disabled={!prefsHydrated} aria-label="Настроить порядок вкладок" onClick={openNavigationEditor}><SlidersHorizontal /></CButton>}
        {assistantEntry.visible && <CButton variant="soft" size="icon-md" className="clean-ai" aria-label={ASSISTANT_ENTRY_LABEL} title={ASSISTANT_ENTRY_TITLE} onClick={assistantEntry.open} {...assistantEntry.preloadProps}><Sparkles /></CButton>}
        {canCreate && <CLink to="/properties/new" className="clean-create" variant="soft" size="icon-md" aria-label="Создать объект"><Plus /></CLink>}
      </div>}
      <div className="clean-existing-topbar"><Topbar clean royal={royal} profileExtras={royal ? {
        orderTabs: actorId ? { disabled: !prefsHydrated, open: openNavigationEditor } : undefined,
        assistant: assistantEntry.visible ? { open: assistantEntry.open, preload: assistantEntry.preloadProps } : undefined,
      } : undefined} /></div>
    </header>
    {navigationEditor && navigationEditor.actorId === actorId && navigationEditor.epoch === epoch && <Suspense fallback={null}><CleanNavigationOrderSheet key={`${actorId}:${epoch}`} items={defaultCleanNavigation(main, all, royal ? ROYAL_PRIORITY : undefined)} savedOrder={savedOrder} onSave={saveOrder} onClose={() => setNavigationEditor(null)} /></Suspense>}
    <CleanCriticalHost />
  </>;
}

/** Live events remain visible across sections, independently of slow/error zones. */
function CleanCriticalHost() {
  const { pathname } = useLocation();
  const agent = useAuthStore((state) => state.agent);
  const can = useCan();
  const enabled = !!agent && (agent.role === "DIRECTOR" || agent.role === "ADMIN") && can("dashboard.analytics");
  const { data, isError, refetch } = useMissionControlLive(enabled);
  const firstLine = data?.firstLine;
  if (enabled && (isError || firstLine && !mcOk(firstLine))) return <aside className="clean-critical-notice" role="status"><p>Критические события не загрузились. Отсутствие событий не подтверждено.</p><CButton variant="soft" onClick={() => void refetch()}>Повторить</CButton></aside>;
  return enabled && agent && mcOk(firstLine)
    ? <CleanCriticalNotice agentId={agent.id} items={firstLine.items} compact={pathname.startsWith("/messages")} />
    : null;
}
