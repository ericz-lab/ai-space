import { useLayoutEffect, useRef, useState } from "react";
import { listedTasks, taskLine, type TaskLine } from "../../shared/schedule.ts";
import { bridge, useApp, useNow, usePolled, useRenderedSignal } from "../app-context.ts";
import { PageHead } from "../components/PageHead.tsx";
import { Loading, ProblemScreen } from "../components/StateScreen.tsx";
import { Window } from "../components/Window.tsx";

/**
 * 定时 (scheduled.html): the Space's scheduled tasks (its core scheduler, `GET /api/tasks`), when
 * each runs in plain words, its next and last run, and a switch (`PATCH /api/tasks/:id {enabled}`).
 */
export function Scheduled() {
  const { t, lang, info } = useApp();
  const now = useNow();
  const list = usePolled(() => bridge().tasks.list(), []);
  const [busy, setBusy] = useState<string | null>(null);
  const [failed, setFailed] = useState<{ id: string; message: string } | null>(null);
  useRenderedSignal(!list.loading);
  const listRef = useRef<HTMLUListElement>(null);
  // The when column is as wide as its longest label, between 112 and 200 px; longer ones wrap inside it.
  useLayoutEffect(() => {
    const ul = listRef.current;
    if (!ul) return;
    ul.style.removeProperty("--when-w");
    const spans = [...ul.querySelectorAll<HTMLElement>(".as-srow__when")];
    for (const el of spans) el.style.width = "max-content";
    const widest = Math.max(0, ...spans.map((el) => Math.ceil(el.getBoundingClientRect().width)));
    for (const el of spans) el.style.removeProperty("width");
    ul.style.setProperty("--when-w", `${Math.min(200, Math.max(112, widest))}px`);
  });
  const zone = Intl.DateTimeFormat().resolvedOptions().timeZone;

  const shell = (inner: React.ReactNode, head?: React.ReactNode) => (
    <Window>
      <main className="as-main">
        <div className="as-col as-page">
          {head ?? <PageHead title={t("page.scheduled")} />}
          {inner}
        </div>
      </main>
    </Window>
  );
  if (list.loading) return shell(<Loading />);
  if (list.problem || !list.data) return shell(<ProblemScreen problem={list.problem ?? { kind: "error" }} onRetry={list.reload} />);

  const tasks = listedTasks(list.data);
  const lines = tasks.map((x) => taskLine(x, now, lang, zone));
  const on = lines.filter((l) => l.enabled).length;
  const toggle = async (l: TaskLine) => {
    setBusy(l.id);
    setFailed(null);
    const r = await bridge().tasks.setEnabled(l.id, !l.enabled);
    setBusy(null);
    if (!r.ok) setFailed({ id: l.id, message: r.problem.message ?? r.problem.kind });
    list.reload();
  };
  const addHint = (
    <p className="as-addhint">
      {info.pressMode === "hold" ? t("sched.add1") : t("sched.add1.toggle")} <span className="as-keycap as-keycap--sm">{info.hotkey}</span> {t("sched.add2")}
    </p>
  );

  return shell(
    <div className="as-list-wrap as-sched">
      {lines.length === 0 ? (
        <p className="as-empty">{t("sched.empty")}</p>
      ) : (
        <ul className="as-list" ref={listRef}>
          {lines.map((l) => (
            <li key={l.id} className={`as-row as-srow${l.enabled ? "" : " as-srow--off"}`}>
              <span className="as-srow__when" title={l.when}>
                {l.when}
              </span>
              <div className="as-row__body">
                <span className="as-srow__what" title={l.what}>
                  {l.what}
                </span>
                <Meta line={l} />
                {failed?.id === l.id && <span className="as-note as-note--danger">{t("action.failed", { error: failed.message })}</span>}
              </div>
              <button
                className={`as-switch${l.enabled ? " as-switch--on" : ""}`}
                role="switch"
                aria-checked={l.enabled}
                aria-label={t("sched.switch")}
                disabled={busy === l.id}
                onClick={() => void toggle(l)}
              />
            </li>
          ))}
        </ul>
      )}
      {addHint}
    </div>,
    <PageHead title={t("page.scheduled")} tool={lines.length ? <span className="as-pagehead__note as-pagehead__tool as-num">{t("sched.count", { n: lines.length, on })}</span> : undefined} lede={t("sched.lede")} />,
  );
}

function Meta({ line: l }: { line: TaskLine }) {
  const { t } = useApp();
  if (!l.enabled) return <span className="as-srow__meta">{t("sched.off")}</span>;
  const last = l.running ? (
    <span className="as-state--live">{t("sched.running")}</span>
  ) : l.last ? (
    l.last.status === "error" ? (
      <>
        {t("sched.last", { when: "" }).trim()} <span className="as-hrow__why">{l.last.when} {t("sched.error")}{l.last.error ? ` · ${l.last.error}` : ""}</span>
      </>
    ) : (
      <>
        {t("sched.last", { when: l.last.when })} <span className="as-state--done">{l.last.status === "ok" ? t("sched.ok") : t("sched.skipped")}</span>
      </>
    )
  ) : (
    t("sched.never")
  );
  return (
    <span className="as-srow__meta">
      {l.next && (
        <>
          {t("sched.next", { when: l.next })}
          <span className="as-srow__sep">·</span>
        </>
      )}
      {last}
    </span>
  );
}
