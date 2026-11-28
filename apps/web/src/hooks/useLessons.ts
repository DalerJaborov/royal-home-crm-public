import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { api } from "../lib/api";
import type { LessonLang, LessonsResponse } from "../lib/lessons";

export const LESSONS_KEY = ["lessons"] as const;

/** Список уроков со ссылками на видео. Ссылки подписаны на 2–4 часа: держим данные свежими минуту, повторно — при возврате на вкладку. */
export function useLessons(enabled = true) {
  return useQuery({
    queryKey: LESSONS_KEY,
    queryFn: () => api<LessonsResponse>("/lessons"),
    enabled,
    staleTime: 60_000,
  });
}

/** Отметка «просмотрено»: идемпотентна на сервере, список обновляем сразу, без ожидания ответа. */
export function useMarkLessonWatched() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: ({ number, lang }: { number: number; lang: LessonLang }) =>
      api<{ ok: true }>(`/lessons/${number}/watched`, { method: "POST", body: { lang } }),
    onMutate: ({ number, lang }) => {
      qc.setQueryData<LessonsResponse>(LESSONS_KEY, (old) =>
        old ? { ...old, lessons: old.lessons.map((l) => (l.number === number && l.lang === lang ? { ...l, watched: true } : l)) } : old,
      );
    },
    onError: () => void qc.invalidateQueries({ queryKey: LESSONS_KEY }),
  });
}
