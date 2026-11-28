// @vitest-environment jsdom
import { act, createElement } from "react";
import * as ReactDomClient from "react-dom/client";
import { MemoryRouter } from "react-router-dom";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { LessonItem, LessonsResponse } from "../../lib/lessons";
import { lessonNumbersForPath } from "../../lib/lessons";

const { apiMock } = vi.hoisted(() => ({ apiMock: vi.fn() }));
vi.mock("../../lib/api", async (importOriginal) => ({ ...(await importOriginal<typeof import("../../lib/api")>()), api: apiMock }));

import { Lessons } from "../../pages/Lessons";
import LessonPlayer from "./LessonPlayer";
import { LessonHelpButton } from "./LessonHelpButton";
import { LessonStartHint } from "./LessonStartHint";
import { useLessonPlayer } from "../../store/lessonPlayer";
import { useUiPrefs } from "../../store/uiPrefs";
import { useAuthStore } from "../../store/auth";

/** Вкладка «Уроки» (28.11.2026): карточки, плеер, «?» по маршрутам, строка новичка. */
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const lesson = (number: number, lang: "ru" | "tj", over: Partial<LessonItem> = {}): LessonItem => ({
  number, lang, title: `Урок про ${number}`, durationSec: 125, width: 720, height: 1280,
  coverUrl: `/c/${number}/${lang}`, videoUrl: `/v/${number}/${lang}`, watched: false, ...over,
});
const catalog: LessonsResponse = {
  lessons: [lesson(1, "ru", { watched: true }), lesson(2, "ru"), lesson(1, "tj", { title: "Дарси 1" })],
};

let root: ReactDomClient.Root | null = null;
let host: HTMLDivElement | null = null;
let postedWatched: unknown[] = [];

function respond(data: LessonsResponse | Error) {
  apiMock.mockImplementation(async (path: string, opts?: { method?: string; body?: unknown }) => {
    if (opts?.method === "POST") { postedWatched.push({ path, body: opts.body }); return { ok: true }; }
    if (data instanceof Error) throw data;
    return data;
  });
}
async function mount(node: ReturnType<typeof createElement>, path = "/lessons") {
  host = document.createElement("div");
  document.body.append(host);
  root = ReactDomClient.createRoot(host);
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  await act(async () => {
    root!.render(<QueryClientProvider client={qc}><MemoryRouter initialEntries={[path]}>{node}</MemoryRouter></QueryClientProvider>);
  });
  await act(async () => { await new Promise((r) => setTimeout(r, 0)); });
}

beforeEach(() => {
  postedWatched = [];
  localStorage.clear();
  apiMock.mockReset();
  useLessonPlayer.getState().close();
  useUiPrefs.setState({ dismissedHints: [] });
});
afterEach(() => { act(() => root?.unmount()); host?.remove(); root = null; host = null; document.body.innerHTML = ""; });

describe("таблица «экран → урок»", () => {
  it("номера уроков по маршрутам; экраны без урока — пусто", () => {
    expect(lessonNumbersForPath("/")).toEqual([2]);
    expect(lessonNumbersForPath("/clients/abc")).toEqual([5]);
    expect(lessonNumbersForPath("/clients/new")).toEqual([]);
    expect(lessonNumbersForPath("/clients")).toEqual([8]);
    expect(lessonNumbersForPath("/calls")).toEqual([4]);
    expect(lessonNumbersForPath("/messages")).toEqual([6]);
    expect(lessonNumbersForPath("/calendar")).toEqual([7, 16]);
    expect(lessonNumbersForPath("/properties/new")).toEqual([10]);
    expect(lessonNumbersForPath("/properties/map")).toEqual([13]);
    expect(lessonNumbersForPath("/properties/123")).toEqual([11]);
    expect(lessonNumbersForPath("/properties")).toEqual([12]);
    expect(lessonNumbersForPath("/deals")).toEqual([14]);
    expect(lessonNumbersForPath("/finance")).toEqual([]);
    expect(lessonNumbersForPath("/settings")).toEqual([]);
  });
});

describe("экран «Уроки»", () => {
  it("карточки выбранного языка, «Просмотрено», счётчик", async () => {
    respond(catalog);
    await mount(<Lessons />);
    const cards = host!.querySelectorAll(".lesson-card");
    expect(cards).toHaveLength(2);
    expect(host!.textContent).toContain("Просмотрено 1 из 2");
    expect(cards[0]!.textContent).toContain("Просмотрено");
    expect(cards[1]!.textContent).not.toContain("Просмотрено");
    expect(cards[0]!.textContent).toContain("2:05");
  });

  it("переключатель языка показывает другие уроки и запоминается", async () => {
    respond(catalog);
    await mount(<Lessons />);
    const tj = [...host!.querySelectorAll<HTMLButtonElement>(".lessons-lang button")].find((b) => b.textContent === "Тоҷикӣ")!;
    await act(async () => { tj.click(); });
    expect(host!.querySelectorAll(".lesson-card")).toHaveLength(1);
    expect(host!.textContent).toContain("Дарси 1");
    expect(localStorage.getItem("rh.lessons.lang")).toBe("tj");
  });

  it("пустой каталог — «Уроки пока не загружены»; ошибка — повтор", async () => {
    respond({ lessons: [], reason: "not_loaded" });
    await mount(<Lessons />);
    expect(host!.textContent).toContain("Уроки пока не загружены");
    act(() => root?.unmount()); host?.remove();
    respond(new Error("boom"));
    await mount(<Lessons />);
    expect(host!.textContent).toContain("Не удалось загрузить уроки");
    expect(host!.querySelector(".lp-btn")?.textContent).toBe("Повторить");
  });

  it("нажатие на карточку открывает урок в плеере", async () => {
    respond(catalog);
    await mount(<Lessons />);
    await act(async () => { host!.querySelectorAll<HTMLButtonElement>(".lesson-card")[1]!.click(); });
    expect(useLessonPlayer.getState().openNumber).toBe(2);
  });
});

describe("плеер", () => {
  it("диалог с видео: controls, playsInline, preload=metadata, постер; «Следующий урок»; закрытие", async () => {
    respond(catalog);
    useLessonPlayer.getState().open(1);
    await mount(<LessonPlayer />);
    const dialog = document.querySelector('[role="dialog"]')!;
    expect(dialog.getAttribute("aria-modal")).toBe("true");
    const video = dialog.querySelector("video")!;
    expect(video.hasAttribute("controls")).toBe(true);
    expect(video.hasAttribute("playsinline")).toBe(true);
    expect(video.getAttribute("preload")).toBe("metadata");
    expect(video.getAttribute("poster")).toBe("/c/1/ru");
    expect(video.getAttribute("src")).toBe("/v/1/ru");
    const next = [...dialog.querySelectorAll("button")].find((b) => b.textContent?.includes("Следующий урок"))!;
    await act(async () => { next.click(); });
    expect(useLessonPlayer.getState().openNumber).toBe(2);
    await act(async () => { (document.querySelector(".lp-close") as HTMLButtonElement).click(); });
    expect(useLessonPlayer.getState().openNumber).toBeNull();
  });

  it("просмотр отмечается после 80% один раз", async () => {
    respond(catalog);
    useLessonPlayer.getState().open(2);
    await mount(<LessonPlayer />);
    const video = document.querySelector("video")!;
    Object.defineProperty(video, "duration", { value: 100, configurable: true });
    Object.defineProperty(video, "currentTime", { value: 50, configurable: true });
    await act(async () => { video.dispatchEvent(new Event("timeupdate")); });
    expect(postedWatched).toHaveLength(0);
    Object.defineProperty(video, "currentTime", { value: 81, configurable: true });
    await act(async () => { video.dispatchEvent(new Event("timeupdate")); video.dispatchEvent(new Event("timeupdate")); });
    expect(postedWatched).toEqual([{ path: "/lessons/2/watched", body: { lang: "ru" } }]);
  });

  it("режим просмотра (акционер): отметка «просмотрено» не отправляется", async () => {
    useAuthStore.setState({ agent: { id: "s", fullName: "A", phone: "+992000000000", role: "SHAREHOLDER" } });
    try {
      respond(catalog);
      useLessonPlayer.getState().open(2);
      await mount(<LessonPlayer />);
      const video = document.querySelector("video")!;
      Object.defineProperty(video, "duration", { value: 100, configurable: true });
      Object.defineProperty(video, "currentTime", { value: 95, configurable: true });
      await act(async () => { video.dispatchEvent(new Event("timeupdate")); video.dispatchEvent(new Event("ended")); });
      expect(postedWatched).toHaveLength(0);
    } finally {
      useAuthStore.setState({ agent: null });
    }
  });

  it("фокус возвращается на кнопку, открывшую плеер; Tab не выходит за окно", async () => {
    respond(catalog);
    await mount(<><button id="opener">Открыть</button><LessonPlayer /></>);
    const opener = host!.querySelector("#opener") as HTMLButtonElement;
    opener.focus();
    await act(async () => { useLessonPlayer.getState().open(2); });
    await act(async () => { await new Promise((r) => setTimeout(r, 0)); });
    const dialog = document.querySelector('[role="dialog"]') as HTMLElement;
    dialog.querySelector("video")!.tabIndex = 0; // jsdom не фокусирует <video> сам
    const items = [...dialog.querySelectorAll<HTMLElement>("button, video[controls]")];
    items[items.length - 1]!.focus();
    const tab = new KeyboardEvent("keydown", { key: "Tab", bubbles: true, cancelable: true });
    await act(async () => { document.dispatchEvent(tab); });
    expect(tab.defaultPrevented).toBe(true);
    expect(document.activeElement).toBe(items[0]);
    await act(async () => { useLessonPlayer.getState().close(); });
    expect(document.activeElement).toBe(opener);
  });

  it("у экрана два урока — второй предлагается как «Ещё по теме»", async () => {
    respond({ lessons: [lesson(7, "ru"), lesson(16, "ru")] });
    useLessonPlayer.getState().open(7, [16]);
    await mount(<LessonPlayer />);
    expect(document.body.textContent).toContain("Ещё по теме: урок 16");
  });

  it("видео не открылось — понятное сообщение и «Обновить»", async () => {
    respond(catalog);
    useLessonPlayer.getState().open(2);
    await mount(<LessonPlayer />);
    await act(async () => { document.querySelector("video")!.dispatchEvent(new Event("error")); });
    expect(document.body.textContent).toContain("Видео не открылось");
  });
});

describe("кнопка «?»", () => {
  it("каталог пуст — кнопки нет", async () => {
    respond({ lessons: [], reason: "not_loaded" });
    await mount(<LessonHelpButton />, "/clients/abc");
    expect(host!.querySelector("[data-lesson-help]")).toBeNull();
  });

  it("есть на экранах с уроком, с подписью для скринридера; на остальных нет", async () => {
    respond(catalog);
    await mount(<LessonHelpButton />, "/clients/abc");
    const btn = host!.querySelector("[data-lesson-help]")!;
    expect(btn.getAttribute("aria-label")).toBe("Урок по этому экрану");
    await act(async () => { (btn as HTMLButtonElement).click(); });
    expect(useLessonPlayer.getState().openNumber).toBe(5);
    act(() => root?.unmount()); host?.remove();
    await mount(<LessonHelpButton />, "/finance");
    expect(host!.querySelector("[data-lesson-help]")).toBeNull();
  });

  it("календарь: открывает урок 7, урок 16 — «по теме»", async () => {
    respond({ lessons: [lesson(7, "ru"), lesson(16, "ru")] });
    await mount(<LessonHelpButton />, "/calendar");
    await act(async () => { (host!.querySelector("[data-lesson-help]") as HTMLButtonElement).click(); });
    expect(useLessonPlayer.getState().openNumber).toBe(7);
    expect(useLessonPlayer.getState().related).toEqual([16]);
  });
});

describe("строка новичка", () => {
  it("урок 1 уже просмотрен — строки нет", async () => {
    respond(catalog);
    await mount(<LessonStartHint />, "/");
    expect(host!.querySelector("[data-lesson-start]")).toBeNull();
  });

  it("видна при наличии урока 1, закрывается крестиком и больше не показывается", async () => {
    respond({ lessons: [lesson(1, "ru"), lesson(2, "ru")] });
    await mount(<LessonStartHint />, "/");
    expect(host!.querySelector("[data-lesson-start]")?.textContent).toContain("Новичок? Начните с урока 1");
    await act(async () => { (host!.querySelector(".lesson-start-x") as HTMLButtonElement).click(); });
    expect(host!.querySelector("[data-lesson-start]")).toBeNull();
    expect(useUiPrefs.getState().dismissedHints).toContain("lessons-start");
    act(() => root?.unmount()); host?.remove();
    await mount(<LessonStartHint />, "/");
    expect(host!.querySelector("[data-lesson-start]")).toBeNull();
  });

  it("карточка: вся нажимается, есть пояснение и кнопка «Смотреть»", async () => {
    respond({ lessons: [lesson(1, "ru")] });
    await mount(<LessonStartHint />, "/");
    const card = host!.querySelector("[data-lesson-start]")!;
    expect(card.textContent).toContain("Смотреть");
    expect(card.querySelector("small")?.textContent).toBeTruthy();
    await act(async () => { (card.querySelector(".lesson-start-main") as HTMLButtonElement).click(); });
    expect(useLessonPlayer.getState().openNumber).toBe(1);
    expect(card.querySelector(".lesson-start-x")?.getAttribute("aria-label")).toBe("Закрыть подсказку");
  });

  it("язык урока таджикский — текст карточки таджикский", async () => {
    localStorage.setItem("rh.lessons.lang", "tj");
    respond({ lessons: [lesson(1, "tj")] });
    await mount(<LessonStartHint />, "/");
    const card = host!.querySelector("[data-lesson-start]")!;
    expect(card.textContent).toContain("Аз дарси 1");
    expect(card.textContent).toContain("Тамошо");
    expect(card.textContent).not.toContain("Смотреть");
  });

  it("при включённой анимации закрытие доигрывается, выбор сохраняется сразу", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    const mm = vi.fn().mockReturnValue({ matches: false });
    vi.stubGlobal("matchMedia", mm);
    try {
      respond({ lessons: [lesson(1, "ru")] });
      await mount(<LessonStartHint />, "/");
      await act(async () => { (host!.querySelector(".lesson-start-x") as HTMLButtonElement).click(); });
      expect(useUiPrefs.getState().dismissedHints).toContain("lessons-start");
      expect(host!.querySelector(".lesson-start.is-leaving")).not.toBeNull();
      await act(async () => { vi.advanceTimersByTime(400); });
      expect(host!.querySelector("[data-lesson-start]")).toBeNull();
    } finally {
      vi.unstubAllGlobals();
      vi.useRealTimers();
    }
  });

  it("уроков нет — строки нет", async () => {
    respond({ lessons: [], reason: "not_loaded" });
    await mount(<LessonStartHint />, "/");
    expect(host!.querySelector("[data-lesson-start]")).toBeNull();
  });
});
