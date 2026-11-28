import { useState } from "react";
import { CheckCircle2, Play } from "lucide-react";
import { useLessons } from "../hooks/useLessons";
import {
  LESSON_LANG_LABELS, formatLessonDuration, readLessonLang, saveLessonLang, type LessonLang,
} from "../lib/lessons";
import { useLessonPlayer } from "../store/lessonPlayer";
import "../lessons.css";

/**
 * «УРОКИ» (28.11.2026): видеоуроки по CRM для сотрудников. Тот же каталог, что у Шабнам (lib/lessons/catalog.ts на сервере).
 * Одна адаптивная страница: сетка карточек, переключатель языка, плеер — LessonPlayer (шторка на телефоне, окно на ПК).
 */
/** Обложка; подпись ссылки истекает — при ошибке загрузки вместо битой картинки серая заглушка. */
function LessonCover({ url }: { url: string | null }) {
  const [bad, setBad] = useState(false);
  if (!url || bad) return <span className="lesson-cover-empty" aria-hidden="true" />;
  return <img src={url} alt="" loading="lazy" decoding="async" onError={() => setBad(true)} />;
}

export function Lessons() {
  const [lang, setLang] = useState<LessonLang>(readLessonLang);
  const { data, isLoading, isError, refetch } = useLessons();
  const open = useLessonPlayer((s) => s.open);

  const pick = (next: LessonLang) => { setLang(next); saveLessonLang(next); };
  const all = data?.lessons ?? [];
  const shown = all.filter((l) => l.lang === lang);
  const watched = shown.filter((l) => l.watched).length;

  return (
    <div className="lessons-page">
      <div className="lessons-head">
        <div>
          <h1>Уроки</h1>
          {shown.length > 0 && <p className="lessons-sub">Просмотрено {watched} из {shown.length}</p>}
        </div>
        <div className="lessons-lang" role="group" aria-label="Язык уроков">
          {(["ru", "tj"] as const).map((l) => (
            <button key={l} type="button" aria-pressed={lang === l} onClick={() => pick(l)}>{LESSON_LANG_LABELS[l]}</button>
          ))}
        </div>
      </div>

      {isLoading && <p className="lessons-state" role="status">Загружаем уроки…</p>}
      {isError && (
        <div className="lessons-state" role="alert">
          <p>Не удалось загрузить уроки.</p>
          <button type="button" className="lp-btn" onClick={() => void refetch()}>Повторить</button>
        </div>
      )}
      {!isLoading && !isError && all.length === 0 && (
        <p className="lessons-state" role="status">
          {data?.reason === "unavailable" ? "Уроки сейчас недоступны" : "Уроки пока не загружены"}
        </p>
      )}
      {!isLoading && !isError && all.length > 0 && shown.length === 0 && (
        <p className="lessons-state" role="status">На этом языке уроков пока нет. Переключитесь на другой язык.</p>
      )}

      {shown.length > 0 && (
        <ul className="lessons-grid">
          {shown.map((l) => {
            const dur = formatLessonDuration(l.durationSec);
            return (
              <li key={`${l.number}:${l.lang}`}>
                <button type="button" className="lesson-card" onClick={() => open(l.number)} aria-label={`Урок ${l.number}: ${l.title}${l.watched ? ", просмотрено" : ""}`}>
                  <span className="lesson-cover">
                    <LessonCover url={l.coverUrl} />
                    <span className="lesson-play" aria-hidden="true"><Play size={22} fill="currentColor" /></span>
                    {dur && <span className="lesson-dur">{dur}</span>}
                  </span>
                  <span className="lesson-meta">
                    <small>Урок {l.number}</small>
                    <b>{l.title}</b>
                    {l.watched && <span className="lesson-done"><CheckCircle2 size={16} aria-hidden="true" /> Просмотрено</span>}
                  </span>
                </button>
              </li>
            );
          })}
        </ul>
      )}
    </div>
  );
}
