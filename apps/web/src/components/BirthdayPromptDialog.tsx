import { useState } from "react";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import type { BirthDateView, BirthdayPromptKind } from "@royal-home/shared";
import { api } from "../lib/api";
import { useMyProfile, useUpdateMyProfile } from "../hooks/useMe";
import { Rh2Sheet } from "./rh2/Rh2Sheet";
import { BirthdayFields, birthDraftFrom, birthDraftProblem, birthDraftToInput, EMPTY_BIRTH_DRAFT, type BirthDraft } from "./BirthdayFields";

/**
 * Окно про день рождения (28.11.2026): Шабнам поздравляет команду, ей нужна дата.
 * Что показать, решает сервер (`birthdayPrompt` в GET /me): новичку анкета при первом
 * входе (имя и дата), остальным мягкое напоминание. «Позже» спросит снова через неделю
 * (не больше трёх раз), «Не хочу указывать» больше не спросит.
 */
export function BirthdayPromptHost() {
  const { data: me } = useMyProfile();
  if (!me?.birthdayPrompt) return null;
  return <BirthdayPromptDialog kind={me.birthdayPrompt} initialName={me.fullName} initialBirth={me.birthDate} />;
}

export function BirthdayPromptDialog({ kind, initialName, initialBirth }: { kind: BirthdayPromptKind; initialName: string; initialBirth?: BirthDateView | null }) {
  const qc = useQueryClient();
  const update = useUpdateMyProfile();
  const [name, setName] = useState(initialName);
  const [draft, setDraft] = useState<BirthDraft>(() => (initialBirth ? birthDraftFrom(initialBirth) : EMPTY_BIRTH_DRAFT));
  const [error, setError] = useState<string | null>(null);
  const [hidden, setHidden] = useState(false);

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
  const busy = update.isPending || answer.isPending;
  const onboarding = kind === "onboarding";

  async function save() {
    if (!input || problem) return;
    setError(null);
    try {
      const body: Record<string, unknown> = { birthDate: input };
      const trimmed = name.trim();
      if (onboarding && trimmed && trimmed !== initialName) body.fullName = trimmed;
      await update.mutateAsync(body);
      setHidden(true);
    } catch (err) {
      setError(err instanceof Error ? err.message : "Не удалось сохранить");
    }
  }

  return (
    <Rh2Sheet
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
      <p className="state">
        {onboarding
          ? "Проверьте, как вас зовут, и скажите, когда у вас день рождения: Шабнам поздравит вас вместе с командой."
          : "Шабнам хочет поздравить вас с днём рождения."}
      </p>
      {onboarding && (
        <label className="field" style={{ marginTop: 12 }}>
          <span className="lab">Имя и фамилия</span>
          <input className="inp" style={{ maxWidth: "none" }} value={name} onChange={(e) => setName(e.target.value)} autoComplete="name" aria-label="Имя и фамилия" />
        </label>
      )}
      <div style={{ marginTop: 12 }}>
        <BirthdayFields value={draft} onChange={setDraft} disabled={busy} askToPick />
      </div>
      {error && (
        <p className="state" role="alert">
          {error}
        </p>
      )}
    </Rh2Sheet>
  );
}
