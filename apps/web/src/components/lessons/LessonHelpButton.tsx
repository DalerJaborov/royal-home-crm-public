import { CircleHelp } from "lucide-react";
import { useLocation } from "react-router-dom";
import { lessonNumbersForPath } from "../../lib/lessons";
import { useLessonPlayer } from "../../store/lessonPlayer";

/** «?» в шапке: открывает урок про этот экран. На экранах без урока ничего не рисует. */
export function LessonHelpButton({ className }: { className?: string }) {
  const { pathname } = useLocation();
  const open = useLessonPlayer((s) => s.open);
  const numbers = lessonNumbersForPath(pathname);
  if (numbers.length === 0) return null;
  return (
    <button
      type="button"
      data-lesson-help
      className={className ?? "sh-btn ry-top-btn flex items-center justify-center"}
      aria-label="Урок по этому экрану"
      title="Урок по этому экрану"
      onClick={() => open(numbers[0]!, numbers.slice(1))}
    >
      <CircleHelp className="w-[20px] h-[20px]" strokeWidth={1.8} aria-hidden="true" />
    </button>
  );
}
