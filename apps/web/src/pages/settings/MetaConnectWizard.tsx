import { useState, type ReactNode } from "react";
import { useMutation } from "@tanstack/react-query";
import { CheckCircle2, AlertTriangle, XCircle, MinusCircle, PlugZap } from "lucide-react";
import { useSearchParams } from "react-router-dom";
import { api } from "../../lib/api";

/**
 * МАСТЕР «ПОДКЛЮЧИТЬ META» (16.12.2026, этап 2 безопасной публикации). Не второй путь входа — вход и ключи живут в
 * блоках ниже («Войти через Facebook», аккаунты Instagram, Threads). Мастер ведёт по ним по шагам простыми словами и
 * в конце кнопкой «Проверить» спрашивает у Meta (только чтение, ничего не публикуется), можно ли публиковать.
 * Ключи на экран не приходят: сервер отдаёт только готовые фразы (lib/metaConnectCheck.ts).
 */

type State = "ok" | "warn" | "fail" | "skip";
interface CheckResult {
  checkedAt: string;
  canPublish: boolean;
  steps: Array<{ id: string; title: string; state: State; fix: string | null; items: Array<{ label: string; state: State; text: string }> }>;
}

const STEPS: Array<{ n: number; title: string; text: string; target?: string; cta?: string }> = [
  {
    n: 1,
    title: "Войдите в Meta",
    text: "Нажмите «Войти через Facebook» в блоке ниже и войдите под своим аккаунтом, который управляет Страницей и Instagram.",
    target: "meta-login-block",
    cta: "Показать кнопку входа",
  },
  {
    n: 2,
    title: "Выберите Страницу и Instagram",
    text: "В окне Meta отметьте нужные Страницу и Instagram-аккаунты и согласитесь на все разрешения. Ключ CRM сохранит сама, показывать его не нужно.",
  },
  {
    n: 3,
    title: "Подключите Threads (если нужен)",
    text: "Threads входит отдельно: введите App ID и App Secret приложения Threads и нажмите «Подключить аккаунт». Второй аккаунт добавляется кнопкой «Добавить аккаунт» — сначала войдите в него на threads.net.",
    target: "meta-threads-block",
    cta: "Перейти к Threads",
  },
  {
    n: 4,
    title: "Проверьте, что публикация возможна",
    text: "Кнопка ниже спросит у Meta, отвечают ли ключи и сколько публикаций осталось на сегодня. Ничего при этом не публикуется.",
  },
];

const ICON: Record<State, ReactNode> = {
  ok: <CheckCircle2 size={16} aria-hidden="true" className="shrink-0 text-green" />,
  warn: <AlertTriangle size={16} aria-hidden="true" className="shrink-0 text-amber" />,
  fail: <XCircle size={16} aria-hidden="true" className="shrink-0 text-red" />,
  skip: <MinusCircle size={16} aria-hidden="true" className="shrink-0 text-gray-400" />,
};

function scrollTo(id: string) {
  document.getElementById(id)?.scrollIntoView({ behavior: "smooth", block: "start" });
}

export function MetaConnectWizard() {
  const [open, setOpen] = useState(false);
  const check = useMutation({ mutationFn: () => api<CheckResult>("/settings/meta-eternal/connect-check"), meta: { silent: true } });
  const result = check.data;
  const [, setSearchParams] = useSearchParams();
  /** Блок Threads живёт в разделе «Публикации» и свёрнут: раздел и блок открывает сама страница настроек по адресу. */
  function goTo(id: string) {
    if (id !== "meta-threads-block") return scrollTo(id);
    setSearchParams((prev) => {
      const next = new URLSearchParams(prev);
      next.set("task", "publishing");
      next.set("section", "Threads");
      return next;
    });
  }

  return (
    <section className="mod" style={{ display: "block", marginBottom: "var(--s4)" }} aria-label="Мастер подключения Meta">
      <div style={{ display: "flex", flexWrap: "wrap", alignItems: "center", gap: "var(--s2)", justifyContent: "space-between" }}>
        <div className="t">
          <b>Подключить Meta по шагам</b>
          <span style={{ whiteSpace: "normal" }}>Instagram, Facebook-страница и Threads: войти, выбрать, проверить.</span>
        </div>
        <button className="pill sm" type="button" onClick={() => setOpen((v) => !v)} aria-expanded={open}>
          <PlugZap className="i" aria-hidden="true" />
          {open ? "Свернуть" : "Открыть мастер"}
        </button>
      </div>

      {open && (
        <ol style={{ listStyle: "none", margin: "var(--s3) 0 0", padding: 0, display: "flex", flexDirection: "column", gap: "var(--s3)" }}>
          {STEPS.map((s) => (
            <li key={s.n} style={{ display: "flex", gap: "var(--s2)" }}>
              <b aria-hidden="true">{s.n}.</b>
              <div style={{ minWidth: 0, flex: 1 }}>
                <b>{s.title}</b>
                <p style={{ margin: "2px 0 var(--s2)", whiteSpace: "normal" }}>{s.text}</p>
                {s.target && (
                  <button className="pill ghost sm" type="button" onClick={() => goTo(s.target!)}>
                    {s.cta}
                  </button>
                )}
                {s.n === 4 && (
                  <>
                    <button className="pill sm" type="button" onClick={() => check.mutate()} disabled={check.isPending}>
                      {check.isPending ? "Проверяю…" : "Проверить"}
                    </button>
                    {check.isError && (
                      <div className="quiet crit" role="alert" style={{ marginTop: "var(--s2)" }}>
                        <span className="dot crit" />
                        <span className="txt">{check.error instanceof Error ? check.error.message : "Проверка не удалась — попробуйте ещё раз."}</span>
                      </div>
                    )}
                    {result && (
                      <div role="status" style={{ marginTop: "var(--s3)", display: "flex", flexDirection: "column", gap: "var(--s3)" }}>
                        <b>{result.canPublish ? "Публиковать можно." : "Пока публиковать нельзя — см. ниже, что поправить."}</b>
                        {result.steps.map((step) => (
                          <div key={step.id}>
                            <div style={{ display: "flex", gap: 6, alignItems: "center" }}>
                              {ICON[step.state]}
                              <b>{step.title}</b>
                            </div>
                            {step.items.map((item, i) => (
                              <div key={`${item.label}-${i}`} style={{ display: "flex", gap: 6, marginLeft: 22, marginTop: 4, alignItems: "flex-start" }}>
                                {ICON[item.state]}
                                <span style={{ whiteSpace: "normal", minWidth: 0 }}>
                                  <b>{item.label}.</b> {item.text}
                                </span>
                              </div>
                            ))}
                            {step.fix && step.state !== "ok" && <p style={{ margin: "4px 0 0 22px", whiteSpace: "normal" }}>Что сделать: {step.fix}</p>}
                          </div>
                        ))}
                      </div>
                    )}
                  </>
                )}
              </div>
            </li>
          ))}
        </ol>
      )}
    </section>
  );
}
