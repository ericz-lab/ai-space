/**
 * Progress (docs/work.md): what waits for the person, what runs and what ended lately on every machine. Drawn from the
 * shell's own list, which the Server keeps fresh; a task that asks something opens on that (WorkAsk.tsx).
 */
import { useEffect, useState } from "react";
import { LATELY_MS, workList } from "../../space/work/list.ts";
import type { WorkList, WorkNotify, WorkTask } from "../../space/work/types.ts";
import { getJson, sendJson } from "../api.ts";
import { type NotifySetting, loadSettings, saveSettings } from "../develop/develop-api.ts";
import { fmtDuration, relTime } from "../format.ts";
import { Glyph } from "../Glyph.tsx";
import { useLang } from "../i18n.ts";
import { pollWhileVisible } from "../poll.ts";
import { EmptyState, Loading } from "../States.tsx";
import { useShell } from "./context.ts";
import { plainClick } from "./Rail.tsx";
import { parseRoute } from "./route.ts";
import WorkAsk from "./WorkAsk.tsx";
import { wholeMinutes } from "./work-rules.ts";
import { AskLine } from "./WorkLine.tsx";

/** The times move on while nothing else does. */
const TICK_MS = 30_000;

/** The shell's conversations read as work. */
export function useWork(): { list: WorkList; now: number } {
  const { conversations, machines, outside } = useShell();
  const { t } = useLang();
  const [now, setNow] = useState(Date.now);
  useEffect(() => pollWhileVisible(() => setNow(Date.now()), TICK_MS), []);
  // A row that came since the last tick is not from the future.
  const at = Math.max(now, Date.now() - TICK_MS);
  return { list: workList({ conversations, machines, outside }, { here: t("work.here"), now: at }), now: Date.now() };
}

export default function Work({ id }: { id: string | undefined }) {
  return id === undefined ? <WorkPage /> : <WorkAsk key={id} id={id} />;
}

const GROUPS = [
  { name: "waiting", title: "work.waiting" },
  { name: "running", title: "work.running" },
  { name: "done", title: "work.done" },
] as const;

function WorkPage() {
  const { t } = useLang();
  const { go, listed, machines } = useShell();
  const { list, now } = useWork();
  const none = !list.counts.waiting && !list.counts.running && !list.counts.done;
  return (
    <div className="wk">
      <header className="sh-head">
        <h1>{t("work.title")}</h1>
        <span className="sh-head-actions">
          <button type="button" className="btn2 wk-new" onClick={() => go({ at: "start" })}>
            <Glyph name="plus" size={14} weight={1.6} />
            {t("work.new")}
          </button>
        </span>
      </header>
      <div className="wk-body">
        {listed === false && none ? (
          <Loading />
        ) : none ? (
          <EmptyState title={t("work.none")} hint={t("work.none.hint")} action={{ label: t("work.new"), onClick: () => go({ at: "start" }) }} />
        ) : (
          GROUPS.map((g) =>
            list[g.name].length > 0 || g.name === "waiting" ? (
              <section key={g.name} className="wk-group" aria-label={t(g.title)}>
                <h2>
                  {t(g.title)}
                  {list.counts[g.name] > 0 && <small>{list.counts[g.name]}</small>}
                </h2>
                {list[g.name].length ? (
                  <ul className={`wk-rows ${g.name}`}>
                    {list[g.name].map((x) => (
                      <TaskRow key={x.id} task={x} now={now} />
                    ))}
                  </ul>
                ) : (
                  <p className="wk-quiet">{t("work.noneWaiting")}</p>
                )}
              </section>
            ) : null,
          )
        )}
        <Telling others={machines.length > 0} />
      </div>
    </div>
  );
}

function TaskRow({ task: x, now }: { task: WorkTask; now: number }) {
  const { go } = useShell();
  const { t, lang } = useLang();
  const route = parseRoute(x.url.slice(1)) ?? { at: "talk" as const, id: x.id };
  return (
    <li>
      <a className={`wk-row${x.online ? "" : " away"}`} href={x.url} onClick={(e) => plainClick(e, () => go(route))}>
        <span className="wk-where">
          <span className="wk-machine">{x.place}</span>
          {x.project && <span className="wk-project">{x.project}</span>}
          <span className="wk-when">{useWhen(x, now)}</span>
        </span>
        <span className="wk-title" dir="auto">{x.title}</span>
        {x.group === "waiting" && (
          <span className="wk-ask" dir="auto">
            {x.ask ? <AskLine ask={x.ask} /> : t("work.asksInWords")}
            {x.ask && x.ask.count > 1 && <b>{t("work.asksMore", { n: x.ask.count })}</b>}
          </span>
        )}
        {x.plan && (
          <span className="wk-plan">
            <progress max={x.plan.of} value={x.plan.done} aria-label={t("work.plan", { done: x.plan.done, of: x.plan.of })} />
            <span dir="auto">{x.plan.text}</span>
            <b>{x.plan.done}/{x.plan.of}</b>
          </span>
        )}
        {!x.online && <span className="wk-away">{x.heardAt ? t("work.heard", { time: relTime(x.heardAt, lang) }) : t("work.neverHeard")}</span>}
      </a>
    </li>
  );
}

/** How long it has waited or run, or when it ended; of a machine that is away, as it was when it was last heard. */
function useWhen(x: WorkTask, now: number): string {
  const { t, lang } = useLang();
  if (x.group === "done") return t(x.outcome === "failed" ? "work.failed" : x.outcome === "stopped" ? "work.stopped" : "work.ended", { time: relTime(x.since, lang) });
  const until = x.online || !x.heardAt ? now : Date.parse(x.heardAt);
  const long = wholeMinutes(Math.min(Math.max(0, until - Date.parse(x.since)), LATELY_MS * 365));
  return t(x.group === "waiting" ? "work.waits" : "work.runs", { time: long === null ? t("work.moment") : fmtDuration(long, lang) });
}

/**
 * Whether other machines' tasks are told of here, and whether an end is told of too, which is the
 * one setting of every conversation (docs/work.md#being-told).
 */
function Telling({ others }: { others: boolean }) {
  const { t } = useLang();
  const [on, setOn] = useState<boolean | null>(null);
  const [when, setWhen] = useState<NotifySetting | null>(null);
  const [error, setError] = useState("");
  useEffect(() => {
    getJson<WorkNotify>("/api/work/notify").then((d) => setOn(d.on), () => {});
    loadSettings().then((d) => setWhen(d.notify), () => {});
  }, []);
  /** Shown at once, and put back when the Server did not take it. */
  const save = <T,>(set: (v: T) => void, was: T, next: T, sent: Promise<T>) => {
    set(next);
    setError("");
    sent.then(set, (e: Error) => {
      set(was);
      setError(t("work.error", { error: e.message }));
    });
  };
  return (
    <div className="wk-tell">
      {others && on !== null && <Switch title={t("work.notify")} sub={t("work.notify.sub")} on={on} onChange={(next) => save(setOn, on, next, sendJson<WorkNotify>("PUT", "/api/work/notify", { on: next }).then((d) => d.on))} />}
      {when !== null && <Switch title={t("work.notify.ends")} sub={t(when === "off" ? "work.notify.off" : "work.notify.ends.sub")} on={when === "all"} onChange={(next) => save(setWhen, when, next ? "all" : "needs-you", saveSettings(next ? "all" : "needs-you").then((d) => d.notify))} />}
      {error && <small className="form-err" role="alert">{error}</small>}
    </div>
  );
}

function Switch({ title, sub, on, onChange }: { title: string; sub: string; on: boolean; onChange: (on: boolean) => void }) {
  return (
    <label>
      <span>
        <b>{title}</b>
        <small>{sub}</small>
      </span>
      <input type="checkbox" role="switch" checked={on} onChange={(e) => onChange(e.target.checked)} />
    </label>
  );
}
