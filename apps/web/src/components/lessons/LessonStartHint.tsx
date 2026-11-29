import { useEffect, useRef, useState } from "react";
import { Play, X } from "lucide-react";
import { useUiPrefs } from "../../store/uiPrefs";
import { useLessonPlayer } from "../../store/lessonPlayer";
import { useLessons } from "../../hooks/useLessons";
import { LESSON_START_TEXT, readLessonLang } from "../../lib/lessons";
import "../../lessons.css";
import "../../theme-2026-clean-lesson-start.css";

export const LESSON_START_HINT_ID = "lessons-start";

/** Длительность закрытия — равна transition в theme-2026-clean-lesson-start.css. */
const LEAVE_MS = 220;

function reducedMotion(): boolean {
  try {
    return typeof window.matchMedia !== "function" || window.matchMedia("(prefers-reduced-motion: reduce)").matches;
  } catch {
    return true;
  }
}

/**
 * Карточка новичка на «Главной»: «Новичок? Начните с урока 1». Нажимается вся целиком (открывает урок 1),
 * закрывается крестиком и больше не показывается (запоминается в настройках сотрудника — тот же
 * `dismissedHints`, что у подсказки установки). Пока уроков на сервере нет, карточки нет: ссылка в пустоту
 * хуже её отсутствия. Текст — на языке уроков (русский или таджикский), как выбрал сотрудник на вкладке «Уроки».
 */
export function LessonStartHint() {
  const dismissed = useUiPrefs((s) => s.dismissedHints.includes(LESSON_START_HINT_ID));
  const dismiss = useUiPrefs((s) => s.dismissHint);
  const open = useLessonPlayer((s) => s.open);
  const { data, isError } = useLessons(!dismissed);
  // «Закрывается»: выбор уже сохранён, карточка ещё доигрывает уход (без анимации — уходит сразу).
  const [leaving, setLeaving] = useState(false);
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);
  useEffect(() => () => { if (timer.current) clearTimeout(timer.current); }, []);

  // Ошибка загрузки — карточки нет: подсказка не стоит сообщения об ошибке на главной.
  // Урок 1 уже просмотрен (на любом языке) — «Новичок?» не нужно.
  const first = data?.lessons.filter((l) => l.number === 1) ?? [];
  const hidden = isError || first.length === 0 || first.some((l) => l.watched);
  if (!leaving && (dismissed || hidden)) return null;

  const t = LESSON_START_TEXT[readLessonLang()];
  const close = () => {
    dismiss(LESSON_START_HINT_ID);
    if (reducedMotion()) return;
    setLeaving(true);
    timer.current = setTimeout(() => setLeaving(false), LEAVE_MS);
  };

  return (
    <div className={`lesson-start${leaving ? " is-leaving" : ""}`} role="region" aria-label={t.region} data-lesson-start>
      <button type="button" className="lesson-start-main" onClick={() => open(1)}>
        <span className="lesson-start-ico" aria-hidden="true"><Play size={18} fill="currentColor" strokeWidth={2} /></span>
        <span className="lesson-start-text">
          <b>{t.title}</b>
          <small>{t.sub}</small>
        </span>
        <span className="lesson-start-go" aria-hidden="true">{t.watch}</span>
      </button>
      <button type="button" className="lesson-start-x" aria-label={t.close} onClick={close}>
        <X size={18} aria-hidden="true" />
      </button>
    </div>
  );
}
