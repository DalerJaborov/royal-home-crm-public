import { useEffect, useState, type CSSProperties } from "react";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import type { BirthDateView, BirthdayPromptKind } from "@royal-home/shared";
import { api } from "../lib/api";
import { useMyProfile, useUpdateMyProfile } from "../hooks/useMe";
import { Rh2Sheet } from "./rh2/Rh2Sheet";
import { BirthdayHeroArt, BirthdayDoneIcon } from "./BirthdayArt";
import { BIRTH_MONTHS, BirthdayFields, birthDraftFrom, birthDraftProblem, birthDraftToInput, EMPTY_BIRTH_DRAFT, type BirthDraft } from "./BirthdayFields";

/**
 * Окно про день рождения (28.11.2026): Шабнам поздравляет команду, ей нужна дата.
 * Что показать, решает сервер (`birthdayPrompt` в GET /me): новичку анкета при первом
 * входе (имя и дата), остальным мягкое напоминание. «Позже» спросит снова через неделю
 * (не больше трёх раз), «Не хочу указывать» больше не спросит.
 */
export function BirthdayPromptHost() {
  const { data: me } = useMyProfile();
  // После «Сохранить» профиль обновляется, и сервер перестаёт просить дату: окно не должно исчезать
  // на полуслове, пока играет экран «Запомнили». Поэтому первый ответ запоминаем на этот вход.
  const [snap, setSnap] = useState<{ id: string; kind: BirthdayPromptKind; name: string; birth: BirthDateView | null | undefined } | null>(null);
  if (me?.birthdayPrompt && (!snap || snap.id !== me.id)) setSnap({ id: me.id, kind: me.birthdayPrompt, name: me.fullName, birth: me.birthDate });
  if (!snap) return null;
  return <BirthdayPromptDialog key={snap.id} kind={snap.kind} initialName={snap.name} initialBirth={snap.birth} />;
}

/** Сколько держим экран «Запомнили» до закрытия окна. */
const DONE_MS = 1700;

/** Буквы в кружке-аватаре анкеты: первые буквы первых двух слов имени. */
function initialsOf(name: string): string {
  const letters = name.trim().split(/\s+/).filter(Boolean).slice(0, 2).map((w) => Array.from(w)[0]?.toUpperCase() ?? "");
  return letters.join("") || "RH";
}

/** Облако конфетти: каждая частица летит по своему лучу (переменные `--x`, `--y`, `--r` задают полёт). */
const CONFETTI = Array.from({ length: 22 }, (_, i) => {
  const angle = (i / 22) * Math.PI * 2 + (i % 2) * 0.18;
  const dist = 70 + (i % 5) * 20;
  return { x: Math.round(Math.cos(angle) * dist), y: Math.round(Math.sin(angle) * dist * 0.8 - 24), r: (i * 67) % 360, c: i % 5, d: (i % 4) * 40 };
});

export function BirthdayPromptDialog({ kind, initialName, initialBirth }: { kind: BirthdayPromptKind; initialName: string; initialBirth?: BirthDateView | null }) {
  const qc = useQueryClient();
  const update = useUpdateMyProfile();
  const [name, setName] = useState(initialName);
  const [draft, setDraft] = useState<BirthDraft>(() => (initialBirth ? birthDraftFrom(initialBirth) : EMPTY_BIRTH_DRAFT));
  const [error, setError] = useState<string | null>(null);
  const [hidden, setHidden] = useState(false);
  const [done, setDone] = useState(false);

  // Экран «Запомнили» показываем недолго и закрываем окно сами.
  useEffect(() => {
    if (!done) return;
    const t = window.setTimeout(() => setHidden(true), DONE_MS);
    return () => window.clearTimeout(t);
  }, [done]);

  const answer = useMutation({
    mutationFn: (action: "later" | "decline") => api("/me/birthday-prompt", { method: "POST", body: { action } }),
    onSuccess: () => {
      setHidden(true);
      void qc.invalidateQueries({ queryKey: ["me"] });
    },
    onError: () => setError("Не получилось. Попробуйте ещё раз."),
  });

  if (hidden) return null;
  const input = birthDraftToInput(draft);
  const problem = birthDraftProblem(draft);
  const busy = update.isPending || answer.isPending || done;
  const onboarding = kind === "onboarding";

  async function save() {
    if (!input || problem) return;
    setError(null);
    try {
      const body: Record<string, unknown> = { birthDate: input };
      const trimmed = name.trim();
      if (onboarding && trimmed && trimmed !== initialName) body.fullName = trimmed;
      await update.mutateAsync(body);
      setDone(true);
    } catch (err) {
      setError(err instanceof Error ? err.message : "Не удалось сохранить");
    }
  }

  return (
    <Rh2Sheet
      className="bd-sheet"
      open
      // Закрывается только кнопками: Esc, тап мимо и смахивание не должны тратить попытку и терять анкету.
      dismissible={false}
      onClose={() => undefined}
      title={onboarding ? "Давайте познакомимся" : "Когда ваш день рождения?"}
      onSubmit={() => void save()}
      footer={
        <>
          <button type="submit" className="pill bd-save" disabled={busy || !input || !!problem} title={input ? undefined : "Выберите месяц и число"}>
            {update.isPending ? "Сохраняем" : "Сохранить"}
          </button>
          <button type="button" className="pill ghost" disabled={busy} onClick={() => answer.mutate("later")}>
            Позже
          </button>
          <button type="button" className="pill ghost" disabled={busy} onClick={() => answer.mutate("decline")}>
            Не хочу указывать
          </button>
        </>
      }
    >
      <div className="bd-body">
        <section className={onboarding ? "bd-hero onboarding" : "bd-hero"}>
          <div className="bd-hero-txt">
            {onboarding ? (
              <>
                <span className="bd-step" aria-label="Шаг 1 из 1">
                  <span className="bd-step-bar" aria-hidden="true" />
                  Шаг 1 из 1
                </span>
                <div className="bd-who">
                  <span className="bd-avatar" aria-hidden="true">
                    {initialsOf(name)}
                  </span>
                  <p className="bd-hero-lead">Добро пожаловать в Royal Home!</p>
                </div>
                <p className="bd-hero-sub">Проверьте, как вас зовут, и скажите, когда у вас день рождения: Шабнам поздравит вас вместе с командой.</p>
              </>
            ) : (
              <>
                <p className="bd-hero-lead">Шабнам хочет поздравить вас вместе с командой</p>
                <p className="bd-hero-sub">Подарки и тёплые слова любят точную дату. Это займёт пять секунд.</p>
              </>
            )}
          </div>
          <BirthdayHeroArt />
        </section>
        {onboarding && (
          <label className="field bd-name">
            <span className="lab">Имя и фамилия</span>
            <input className="inp" style={{ maxWidth: "none" }} value={name} onChange={(e) => setName(e.target.value)} autoComplete="name" aria-label="Имя и фамилия" />
          </label>
        )}
        <BirthdayFields variant="chips" value={draft} onChange={setDraft} disabled={busy} />
        {error && (
          <p className="state err" role="alert">
            {error}
          </p>
        )}
        {done && input && (
          <div className="bd-done" role="status">
            <div className="bd-burst" aria-hidden="true">
              {CONFETTI.map((c, i) => (
                <i key={i} style={{ "--x": `${c.x}px`, "--y": `${c.y}px`, "--r": `${c.r}deg`, "--d": `${c.d}ms` } as CSSProperties} data-c={c.c} />
              ))}
            </div>
            <BirthdayDoneIcon />
            <p className="bd-done-t">Запомнили!</p>
            <p className="bd-done-s">
              Поздравим вас {input.day} {BIRTH_MONTHS[input.month - 1]}
            </p>
          </div>
        )}
      </div>
    </Rh2Sheet>
  );
}
