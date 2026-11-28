import { z } from "zod";

/**
 * ДЕНЬ РОЖДЕНИЯ СОТРУДНИКА (владелец 28.11.2026: «Шабнам поздравляет команду»).
 *
 * ХРАНЕНИЕ. Одна колонка `Agent.birthDate` (timestamp, полночь UTC дня рождения: без часового
 * пояса, день не плывёт). Год необязателен: когда человек его не назвал, ставим условный год
 * `BIRTH_YEAR_UNKNOWN`. Это високосный год, поэтому 29 февраля без года возможно (1900-й
 * високосным не был). Отдельного флага нет: «год известен» значит «год не равен условному».
 * Коллегам и Шабнам нужны только день и месяц, год наружу из списка людей не отдаётся.
 *
 * ВОПРОС. Новичка анкета встречает при первом входе (`kind: "onboarding"`). Старым сотрудникам
 * окно приходит через 1–3 дня после выката, у каждого свой случайный срок, чтобы не вылезло у
 * всех в одну минуту (`kind: "reminder"`). «Позже» откладывает на неделю, не больше трёх раз;
 * «Не хочу указывать» гасит вопрос навсегда. Решение «спрашивать ли сейчас» — чистая функция
 * `birthdayPromptDecision`, её же гоняют тесты-сторожа.
 */

/** Условный год «год не указан» (високосный, чтобы 29 февраля без года было возможно). */
export const BIRTH_YEAR_UNKNOWN = 1904;
export const BIRTH_AGE_MIN = 14;
export const BIRTH_AGE_MAX = 90;

/** Сколько раз максимум нажимают «Позже», прежде чем вопрос больше не приходит. */
export const BIRTHDAY_PROMPT_MAX_ASKS = 3;
/** Через сколько дней вопрос приходит снова после «Позже». */
export const BIRTHDAY_PROMPT_LATER_DAYS = 7;
/** Окно случайного срока первого вопроса старым сотрудникам, в днях. */
export const BIRTHDAY_PROMPT_FIRST_MIN_DAYS = 1;
export const BIRTHDAY_PROMPT_FIRST_MAX_DAYS = 3;
/** Кто заведён с этого момента, тот «новичок» и получает анкету. По умолчанию 29.11.2026 00:00 по Душанбе; у компании своё значение в `Settings.birthdayNewcomerSince`. */
export const BIRTHDAY_ONBOARDING_SINCE = new Date("2026-11-28T19:00:00.000Z");

const DAY_MS = 24 * 60 * 60 * 1000;
const DUSHANBE_OFFSET_MS = 5 * 60 * 60 * 1000;

function daysInMonth(month: number, year: number): number {
  return new Date(Date.UTC(year, month, 0)).getUTCDate();
}

/** Сегодня по Душанбе как {y, m, d}. */
function dushanbeToday(now: Date): { y: number; m: number; d: number } {
  const t = new Date(now.getTime() + DUSHANBE_OFFSET_MS);
  return { y: t.getUTCFullYear(), m: t.getUTCMonth() + 1, d: t.getUTCDate() };
}

/** Полных лет на сегодня (Душанбе) человеку, родившемуся в y-m-d. */
function ageOn(now: Date, y: number, m: number, d: number): number {
  const t = dushanbeToday(now);
  let age = t.y - y;
  if (t.m < m || (t.m === m && t.d < d)) age -= 1;
  return age;
}

/** Что вводит человек: день, месяц и (по желанию) год. */
export const birthDateInputSchema = z
  .object({
    day: z.number().int().min(1).max(31),
    month: z.number().int().min(1).max(12),
    year: z.number().int().min(1900).max(2100).nullable().optional(),
  })
  .strict()
  .superRefine((v, ctx) => {
    const year = v.year ?? BIRTH_YEAR_UNKNOWN;
    if (v.day > daysInMonth(v.month, year)) {
      ctx.addIssue({ code: "custom", path: ["day"], message: "В этом месяце нет такого числа" });
      return;
    }
    if (v.year == null) return;
    const now = new Date();
    const t = dushanbeToday(now);
    if (v.year > t.y || (v.year === t.y && (v.month > t.m || (v.month === t.m && v.day > t.d)))) {
      ctx.addIssue({ code: "custom", path: ["year"], message: "Дата в будущем" });
      return;
    }
    const age = ageOn(now, v.year, v.month, v.day);
    if (age < BIRTH_AGE_MIN || age > BIRTH_AGE_MAX) {
      ctx.addIssue({ code: "custom", path: ["year"], message: `Проверьте год: возраст от ${BIRTH_AGE_MIN} до ${BIRTH_AGE_MAX} лет` });
    }
  });
export type BirthDateInput = z.infer<typeof birthDateInputSchema>;

/** В PATCH: объект — записать, null — стереть, поле не прислано — не трогать. */
export const birthDateUpdateSchema = birthDateInputSchema.nullable().optional();

/** Как дата лежит в API-ответе. year: null — «без года». */
export interface BirthDateView {
  day: number;
  month: number;
  year: number | null;
}

export function birthDateToDb(input: BirthDateInput): Date {
  return new Date(Date.UTC(input.year ?? BIRTH_YEAR_UNKNOWN, input.month - 1, input.day));
}

export function birthDateFromDb(value: Date | null | undefined): BirthDateView | null {
  if (!value) return null;
  const year = value.getUTCFullYear();
  return {
    day: value.getUTCDate(),
    month: value.getUTCMonth() + 1,
    year: year === BIRTH_YEAR_UNKNOWN ? null : year,
  };
}

export const BIRTHDAY_PROMPT_ACTIONS = ["later", "decline"] as const;
/** POST /me/birthday-prompt: «Позже» или «Не хочу указывать». */
export const birthdayPromptActionSchema = z.object({ action: z.enum(BIRTHDAY_PROMPT_ACTIONS) }).strict();
export type BirthdayPromptAction = (typeof BIRTHDAY_PROMPT_ACTIONS)[number];

export type BirthdayPromptKind = "onboarding" | "reminder";

export interface BirthdayPromptState {
  switchOn: boolean;
  birthDate: Date | null;
  createdAt: Date;
  /** Анкета пройдена (сохранили, отложили или отказались). */
  onboardedAt: Date | null;
  declined: boolean;
  asks: number;
  nextAt: Date | null;
  /** С какого момента считать сотрудника новичком; пусто: `BIRTHDAY_ONBOARDING_SINCE`. */
  newcomerSince?: Date | null;
}

export interface BirthdayPromptDecision {
  kind: BirthdayPromptKind | null;
  /** Старому сотруднику первый срок ещё не назначен: сервер запишет это время и пока не спрашивает. */
  scheduleNextAt?: Date;
}

/** Случайный срок первого вопроса: от 1 до 3 суток от `now`. `rand` в [0,1). */
export function birthdayFirstAskAt(now: Date, rand: number): Date {
  const span = BIRTHDAY_PROMPT_FIRST_MAX_DAYS - BIRTHDAY_PROMPT_FIRST_MIN_DAYS;
  const days = BIRTHDAY_PROMPT_FIRST_MIN_DAYS + rand * span;
  return new Date(now.getTime() + Math.round(days * DAY_MS));
}

/** Срок следующего вопроса после «Позже». */
export function birthdayNextAskAfterLater(now: Date): Date {
  return new Date(now.getTime() + BIRTHDAY_PROMPT_LATER_DAYS * DAY_MS);
}

/**
 * Спрашивать ли сейчас. Чистая функция: время и случайность приходят снаружи.
 * Правила: выключатель выкл, дата уже есть или отказ — молчим; новичку анкета сразу;
 * старому — по сроку, не больше `BIRTHDAY_PROMPT_MAX_ASKS` раз.
 */
export function birthdayPromptDecision(state: BirthdayPromptState, now: Date, rand: number): BirthdayPromptDecision {
  if (!state.switchOn || state.declined) return { kind: null };
  const isNewcomer = state.createdAt.getTime() >= (state.newcomerSince ?? BIRTHDAY_ONBOARDING_SINCE).getTime();
  if (isNewcomer && !state.onboardedAt) return { kind: "onboarding" };
  if (state.birthDate) return { kind: null };
  if (state.asks >= BIRTHDAY_PROMPT_MAX_ASKS) return { kind: null };
  if (!state.nextAt) return { kind: null, scheduleNextAt: birthdayFirstAskAt(now, rand) };
  if (now.getTime() < state.nextAt.getTime()) return { kind: null };
  return { kind: "reminder" };
}

/** Подпись «5 марта» или «5 марта 1990» для экрана. */
const MONTHS_GEN = ["января", "февраля", "марта", "апреля", "мая", "июня", "июля", "августа", "сентября", "октября", "ноября", "декабря"] as const;
export function birthDateLabel(v: BirthDateView | null | undefined): string {
  if (!v) return "";
  const base = `${v.day} ${MONTHS_GEN[v.month - 1]}`;
  return v.year ? `${base} ${v.year}` : base;
}
