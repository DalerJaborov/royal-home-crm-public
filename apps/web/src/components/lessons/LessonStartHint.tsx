import { X } from "lucide-react";
import { useUiPrefs } from "../../store/uiPrefs";
import { useLessonPlayer } from "../../store/lessonPlayer";
import { useLessons } from "../../hooks/useLessons";
import "../../lessons.css";

export const LESSON_START_HINT_ID = "lessons-start";

/**
 * Строка новичка на «Главной»: «Новичок? Начните с урока 1». Закрывается крестиком и больше не показывается
 * (запоминается в настройках сотрудника — тот же `dismissedHints`, что у подсказки установки). Пока уроков
 * на сервере нет, строки нет: ссылка в пустоту хуже её отсутствия.
 */
export function LessonStartHint() {
  const dismissed = useUiPrefs((s) => s.dismissedHints.includes(LESSON_START_HINT_ID));
  const dismiss = useUiPrefs((s) => s.dismissHint);
  const open = useLessonPlayer((s) => s.open);
  const { data, isError } = useLessons(!dismissed);
  // Ошибка загрузки — строки нет: подсказка не стоит сообщения об ошибке на главной.
  // Урок 1 уже просмотрен (на любом языке) — «Новичок?» не нужно.
  const first = data?.lessons.filter((l) => l.number === 1) ?? [];
  if (dismissed || isError || first.length === 0 || first.some((l) => l.watched)) return null;
  return (
    <div className="lesson-start" role="region" aria-label="Подсказка для новичка" data-lesson-start>
      <span>Новичок? <button type="button" onClick={() => open(1)}>Начните с урока 1</button></span>
      <button type="button" className="lesson-start-x" aria-label="Закрыть подсказку" onClick={() => dismiss(LESSON_START_HINT_ID)}>
        <X size={18} aria-hidden="true" />
      </button>
    </div>
  );
}
