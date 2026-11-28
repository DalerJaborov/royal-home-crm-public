import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { ChevronRight, X } from "lucide-react";
import { useLessons, useMarkLessonWatched } from "../../hooks/useLessons";
import {
  LESSON_LANG_LABELS, LESSON_WATCHED_FRACTION, readLessonLang, type LessonItem, type LessonLang,
} from "../../lib/lessons";
import { useIsReadOnly } from "../../lib/permissions";
import { useLessonPlayer } from "../../store/lessonPlayer";
import "../../lessons.css";

/**
 * ПЛЕЕР УРОКА ПОВЕРХ ЭКРАНА (28.11.2026): одно окно для вкладки «Уроки» и кнопки «?» в шапке.
 * Телефон: шторка снизу почти на весь экран; ПК: окно по центру. Видео — обычный `<video controls>` по подписанной
 * ссылке с Range (перемотка работает), `playsInline`, загрузка только метаданных. Просмотр отмечается на 80% или в конце.
 */
export default function LessonPlayer() {
  const openNumber = useLessonPlayer((s) => s.openNumber);
  const related = useLessonPlayer((s) => s.related);
  const open = useLessonPlayer((s) => s.open);
  const close = useLessonPlayer((s) => s.close);
  const { data, isLoading, isError, refetch } = useLessons(openNumber !== null);
  const mark = useMarkLessonWatched();
  // Акционер (режим просмотра): сервер закрывает любую запись, поэтому отметку «просмотрено» не шлём.
  const readOnly = useIsReadOnly();
  const [lang] = useState<LessonLang>(readLessonLang);
  const [videoFailed, setVideoFailed] = useState(false);
  const marked = useRef<string | null>(null);
  const dialog = useRef<HTMLDivElement>(null);

  const lessons = useMemo(() => data?.lessons ?? [], [data]);
  const lesson: LessonItem | undefined = useMemo(
    () => lessons.find((l) => l.number === openNumber && l.lang === lang) ?? lessons.find((l) => l.number === openNumber),
    [lessons, openNumber, lang],
  );
  const next = useMemo(() => {
    if (!lesson) return undefined;
    return lessons.filter((l) => l.lang === lesson.lang && l.number > lesson.number).sort((a, b) => a.number - b.number)[0];
  }, [lessons, lesson]);
  const relatedLessons = related
    .map((n) => lessons.find((l) => l.number === n && l.lang === (lesson?.lang ?? lang)))
    .filter((l): l is LessonItem => !!l);

  useEffect(() => { setVideoFailed(false); marked.current = null; }, [openNumber, lesson?.lang]);

  const opener = useRef<HTMLElement | null>(null);
  const isOpen = openNumber !== null;
  useEffect(() => {
    if (!isOpen) return;
    // Кнопка, открывшая плеер: после закрытия фокус возвращается на неё.
    opener.current = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    const prev = document.body.style.overflow;
    document.body.style.overflow = "hidden";
    dialog.current?.focus();
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") { close(); return; }
      if (e.key !== "Tab" || !dialog.current) return;
      // Ловушка фокуса: Tab ходит по кругу внутри окна.
      const items = [...dialog.current.querySelectorAll<HTMLElement>('button:not([disabled]), [href], video[controls], [tabindex]:not([tabindex="-1"])')];
      if (items.length === 0) { e.preventDefault(); return; }
      const first = items[0]!;
      const last = items[items.length - 1]!;
      const active = document.activeElement;
      if (e.shiftKey && (active === first || active === dialog.current)) { e.preventDefault(); last.focus(); }
      else if (!e.shiftKey && active === last) { e.preventDefault(); first.focus(); }
      else if (!dialog.current.contains(active)) { e.preventDefault(); first.focus(); }
    };
    document.addEventListener("keydown", onKey);
    return () => {
      document.removeEventListener("keydown", onKey);
      document.body.style.overflow = prev;
      const back = opener.current;
      if (back?.isConnected) back.focus();
    };
  }, [isOpen, close]);

  const markWatched = useCallback(() => {
    if (!lesson) return;
    const key = `${lesson.number}:${lesson.lang}`;
    if (readOnly || marked.current === key || lesson.watched) return;
    marked.current = key;
    mark.mutate({ number: lesson.number, lang: lesson.lang });
  }, [lesson, mark, readOnly]);

  if (openNumber === null) return null;

  const body = (() => {
    if (isLoading) return <p className="lp-state" role="status">Загружаем урок…</p>;
    if (isError) {
      return (
        <div className="lp-state" role="alert">
          <p>Не удалось загрузить урок.</p>
          <button type="button" className="lp-btn" onClick={() => void refetch()}>Повторить</button>
        </div>
      );
    }
    if (!lesson?.videoUrl) {
      return <p className="lp-state" role="status">{lessons.length === 0 ? "Уроки пока не загружены" : "Этого урока пока нет"}</p>;
    }
    const ratio = lesson.width && lesson.height ? `${lesson.width} / ${lesson.height}` : "9 / 16";
    return (
      <>
        <div className="lp-stage">
          {videoFailed ? (
            <div className="lp-state" role="alert">
              <p>Видео не открылось. Ссылка могла устареть.</p>
              <button type="button" className="lp-btn" onClick={() => { setVideoFailed(false); void refetch(); }}>Обновить</button>
            </div>
          ) : (
            <video
              key={`${lesson.number}:${lesson.lang}`}
              className="lp-video"
              style={{ aspectRatio: ratio }}
              src={lesson.videoUrl}
              poster={lesson.coverUrl ?? undefined}
              controls
              playsInline
              preload="metadata"
              onTimeUpdate={(e) => {
                const v = e.currentTarget;
                if (v.duration > 0 && v.currentTime / v.duration >= LESSON_WATCHED_FRACTION) markWatched();
              }}
              onEnded={markWatched}
              onError={() => setVideoFailed(true)}
            />
          )}
        </div>
        <div className="lp-actions">
          {relatedLessons.map((l) => (
            <button key={l.number} type="button" className="lp-btn lp-btn-quiet" onClick={() => open(l.number, [lesson.number])}>
              Ещё по теме: урок {l.number}
            </button>
          ))}
          {next && (
            <button type="button" className="lp-btn" onClick={() => open(next.number)}>
              Следующий урок <ChevronRight aria-hidden="true" size={18} />
            </button>
          )}
        </div>
      </>
    );
  })();

  return createPortal(
    <div className="lp-overlay" onMouseDown={(e) => { if (e.target === e.currentTarget) close(); }}>
      <div ref={dialog} className="lp-dialog" role="dialog" aria-modal="true" aria-labelledby="lp-title" tabIndex={-1}>
        <header className="lp-head">
          <div className="lp-head-text">
            <small>Урок {openNumber}{lesson ? ` · ${LESSON_LANG_LABELS[lesson.lang]}` : ""}</small>
            <h2 id="lp-title">{lesson?.title ?? "Урок"}</h2>
          </div>
          <button type="button" className="lp-close" onClick={close} aria-label="Закрыть урок"><X aria-hidden="true" size={22} /></button>
        </header>
        {body}
      </div>
    </div>,
    document.body,
  );
}
