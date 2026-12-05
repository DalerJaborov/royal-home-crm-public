import { useState, type ReactNode } from "react";
import type { Property } from "../types";
import { effectivePublishedChannels } from "../lib/effectivePublishedChannels";

/** «вышел в 1 сети», «в 2 сетях», «в 5 сетях» — в предложном падеже форма «сети» только у единицы. */
export function publishedSummaryText(count: number): string {
  if (count <= 0) return "Ролик: пока не вышел в соцсети";
  const n10 = count % 10;
  const n100 = count % 100;
  const word = n10 === 1 && n100 !== 11 ? "сети" : "сетях";
  return `Ролик: вышел в ${count} ${word}`;
}

/**
 * Монтаж и соцсети («Монтаж», «Ролик и соцсети», «Повторные показы», «Карусели и истории», «Обложка для соцсетей»,
 * «Что ушло монтажёру») по умолчанию свёрнуты в одну строку-сводку; «Управлять» раскрывает всё как было
 * (владелец 06.12.2026). Содержимое остаётся смонтированным и просто скрыто, чтобы идущая загрузка ролика
 * не обрывалась от сворачивания. Состояние раскрытия локальное.
 */
export function PropertyMediaCollapse({ property, children }: { property: Pick<Property, "publishedChannels" | "instagramUrl">; children: ReactNode }) {
  const [open, setOpen] = useState(false);
  const count = effectivePublishedChannels(property).length;
  return (
    <>
      <div className="quiet" data-testid="property-media-summary">
        <span className={count > 0 ? "dot ok" : "dot"} aria-hidden />
        <span className="txt">{publishedSummaryText(count)}</span>
        <span className="spacer" />
        <button
          type="button"
          className="lnk"
          aria-expanded={open}
          aria-controls="rh-media-manage"
          onClick={() => setOpen((v) => !v)}
        >
          {open ? "Свернуть" : "Управлять"}
        </button>
      </div>
      <div id="rh-media-manage" hidden={!open}>
        {children}
      </div>
    </>
  );
}
