import { create } from "zustand";

/** Какой урок открыт в плеере поверх экрана (null — закрыт). Открывают карточки «Уроков», кнопка «?» и строка новичка. */
interface LessonPlayerState {
  openNumber: number | null;
  /** Остальные уроки по теме экрана — плеер предлагает их как «Ещё по теме». */
  related: number[];
  open: (number: number, related?: number[]) => void;
  close: () => void;
}

export const useLessonPlayer = create<LessonPlayerState>((set) => ({
  openNumber: null,
  related: [],
  open: (number, related = []) => set({ openNumber: number, related: related.filter((n) => n !== number) }),
  close: () => set({ openNumber: null, related: [] }),
}));
