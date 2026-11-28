/**
 * ВИДЕОУРОКИ ПО CRM (28.11.2026): типы ответа API, таблица «экран → урок» для кнопки «?» и выбор языка.
 * Сервер: apps/api/src/routes/lessons.ts (каталог — lib/lessons/catalog.ts, тот же, что у Шабнам).
 */
export type LessonLang = "ru" | "tj";

export interface LessonItem {
  number: number;
  lang: LessonLang;
  title: string;
  durationSec: number | null;
  width: number | null;
  height: number | null;
  coverUrl: string | null;
  videoUrl: string | null;
  watched: boolean;
}

export interface LessonsResponse {
  lessons: LessonItem[];
  /** not_loaded — каталога на сервере ещё нет; unavailable — каталог не читается. */
  reason?: "not_loaded" | "unavailable";
}

export const LESSON_LANG_LABELS: Record<LessonLang, string> = { ru: "Русский", tj: "Тоҷикӣ" };

/** Тексты карточки новичка на «Главной» на языке уроков (язык видео = язык подсказки). */
export const LESSON_START_TEXT: Record<LessonLang, { region: string; title: string; sub: string; watch: string; close: string }> = {
  ru: { region: "Подсказка для новичка", title: "Новичок? Начните с урока 1", sub: "Покажем главное, коротко и по делу", watch: "Смотреть", close: "Закрыть подсказку" },
  tj: { region: "Маслиҳат барои навкор", title: "Нав омадед? Аз дарси 1 сар кунед", sub: "Чизи асосиро кӯтоҳ ва фаҳмо нишон медиҳем", watch: "Тамошо", close: "Пӯшидани маслиҳат" },
};

/** Часть просмотра, после которой урок считается просмотренным. */
export const LESSON_WATCHED_FRACTION = 0.8;

/**
 * Таблица «маршрут → номера уроков» — ЕДИНСТВЕННОЕ место. Первый номер открывает кнопка «?», остальные
 * предлагает плеер как «Ещё по теме». Совпадение по самому длинному подходящему маршруту.
 * Экраны без записи кнопки не получают.
 */
export const LESSONS_BY_ROUTE: { match: (path: string) => boolean; numbers: number[] }[] = [
  { match: (p) => p === "/", numbers: [2] },
  { match: (p) => /^\/clients\/(?!new$)[^/]+$/.test(p), numbers: [5] },
  // Список клиентов: урок про молчащего клиента (что делать, если не отвечает).
  { match: (p) => p === "/clients" || p === "/sellers", numbers: [8] },
  { match: (p) => p === "/calls", numbers: [4] },
  { match: (p) => p === "/messages", numbers: [6] },
  { match: (p) => p === "/calendar", numbers: [7, 16] },
  { match: (p) => p === "/properties/new", numbers: [10] },
  { match: (p) => p === "/properties/map", numbers: [13] },
  { match: (p) => /^\/properties\/(?!new$|map$)[^/]+$/.test(p), numbers: [11] },
  // Список объектов: подбор объектов под запрос клиента.
  { match: (p) => p === "/properties", numbers: [12] },
  { match: (p) => p === "/deals", numbers: [14] },
];

/** Номера уроков для экрана; пусто — кнопки «?» нет. */
export function lessonNumbersForPath(pathname: string): number[] {
  const path = pathname.length > 1 ? pathname.replace(/\/+$/, "") : pathname;
  return LESSONS_BY_ROUTE.find((r) => r.match(path))?.numbers ?? [];
}

const LANG_KEY = "rh.lessons.lang";

export function readLessonLang(): LessonLang {
  try {
    const v = localStorage.getItem(LANG_KEY);
    return v === "tj" ? "tj" : "ru";
  } catch {
    return "ru";
  }
}

export function saveLessonLang(lang: LessonLang): void {
  try {
    localStorage.setItem(LANG_KEY, lang);
  } catch {
    // хранилище закрыто (приватный режим) — язык просто не запомнится
  }
}

/** «2:05» / «0:45»; нет длительности — null. */
export function formatLessonDuration(sec: number | null): string | null {
  if (sec === null || !Number.isFinite(sec) || sec <= 0) return null;
  const total = Math.round(sec);
  return `${Math.floor(total / 60)}:${String(total % 60).padStart(2, "0")}`;
}
