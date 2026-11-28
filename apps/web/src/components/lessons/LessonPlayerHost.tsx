import { Suspense } from "react";
import { lazyWithReload } from "../../lib/lazyWithReload";
import { useLessonPlayer } from "../../store/lessonPlayer";

const LessonPlayer = lazyWithReload(() => import("./LessonPlayer"));

/** Один плеер на всё приложение: грузится только при первом открытии урока (видео и стили не тяжелят вход). */
export function LessonPlayerHost() {
  const open = useLessonPlayer((s) => s.openNumber !== null);
  if (!open) return null;
  return <Suspense fallback={null}><LessonPlayer /></Suspense>;
}
