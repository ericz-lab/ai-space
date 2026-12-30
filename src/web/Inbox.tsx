import { useEffect, useRef, useState } from "react";
import { type AppInfo, type InboxItem, type InboxSummary, getJson, sendJson } from "./api.ts";
import { dateTime, relTime } from "./format.ts";
import { useDirectHref } from "./direct.ts";
import { type Key, localized, useLang } from "./i18n.ts";
import { pollWhileVisible } from "./poll.ts";
import { clip } from "../space/text.ts";
import { watchWhileVisible } from "./watch-stream.ts";
import { Window } from "./Window.tsx";
import { EmptyState, Loading, Notice } from "./States.tsx";
import { InboxActions, InboxThread } from "./InboxThread.tsx";

// Inbox window (a floating panel): every app's notifications in one list (docs/notify.md#inbox).
// - A thread is one app's notifications with the same key: a task that failed 300 times is one row with a count.
// - Opening a row marks it read; "done" closes a thread until a newer notification arrives in it.
// - `alert` and `warn` are the levels that ask for something; the "to handle" filter shows only those still open.
// - A notification with a reply target or actions is answered in its thread (InboxThread.tsx, docs/notify.md#replying-from-the-inbox).
// - "New" (the default) is what is unread or still to handle; "All" keeps everything.
// - An app set to alerts only (quiet) shows only its alert and warn threads, and one set off (muted, Settings › Notifications) none, except when the app is picked.
// The list refreshes every 30 s while open; every change reports the new summary to the launcher's badge.

type Filter = "focus" | "all" | "unread" | "handle" | "done";
const FILTERS: { id: Filter; key: Key }[] = [
  { id: "focus", key: "inbox.focus" },
  { id: "all", key: "inbox.all" },
  { id: "unread", key: "inbox.unread" },
  { id: "handle", key: "inbox.toHandle" },
  { id: "done", key: "inbox.done" },
];
const QUERY: Record<Filter, string> = { focus: "filter=focus", all: "filter=all", unread: "filter=unread", handle: "filter=open&action=1", done: "filter=done" };

const LEVEL_DOT: Record<InboxItem["level"], string> = { alert: "down", warn: "paused", success: "ok", report: "", info: "" };

export default function Inbox({ open, onClose, onSummary }: { open: boolean; onClose: () => void; onSummary: (s: InboxSummary) => void }) {
  const { lang, t } = useLang();
  const direct = useDirectHref();
  const [filter, setFilter] = useState<Filter>("focus");
  const [app, setApp] = useState("");
  const [items, setItems] = useState<InboxItem[] | null>(null);
  const [summary, setSummary] = useState<InboxSummary | null>(null);
  const [apps, setApps] = useState<string[]>([]);
  // Apps set to alerts only; listed in the app menu even when none of their threads shows.
  const [quiet, setQuiet] = useState<string[]>([]);
  const [muted, setMuted] = useState<string[]>([]);
  const [err, setErr] = useState("");
  const [openThread, setOpenThread] = useState<string | null>(null);
  const openRef = useRef(openThread);
  openRef.current = openThread;
  // Apps by their titles, not their ids (keyed by the layout id, as in the Tasks window).
  const [labels, setLabels] = useState<Record<string, { title: string; i18n?: AppInfo["i18n"] }>>({});
  useEffect(() => {
    if (!open) return;
    getJson<{ apps: AppInfo[] }>("/api/apps?all=1")
      .then((d) => setLabels(Object.fromEntries((d.apps || []).map((a) => [a.id || a.name, { title: a.title, ...(a.i18n ? { i18n: a.i18n } : {}) }]))))
      .catch(() => {});
  }, [open]);
  const appTitle = (id: string) => (labels[id] ? localized(lang, labels[id]!).title : id);

  const report = (s: InboxSummary) => {
    setSummary(s);
    onSummary(s);
  };
  // Only the newest request is shown: an answer for the previous filter or app must not land under the new one.
  const request = useRef(0);
  const load = () => {
    const mine = ++request.current;
    return getJson<{ items: InboxItem[]; summary: InboxSummary; quiet?: string[]; muted?: string[] }>(`/api/inbox?${QUERY[filter]}&limit=200${app ? `&app=${encodeURIComponent(app)}` : ""}`)
      .then((d) => {
        if (mine !== request.current) return;
        // Under "Unread" and "New", the thread being read stays where it is: opening it marked it
        // read (or it was marked done), and a refresh must not take it away from under the reader.
        setItems((prev) => {
          const next = d.items || [];
          const at = (filter === "unread" || filter === "focus") && prev ? prev.findIndex((x) => x.thread === openRef.current) : -1;
          if (at < 0 || next.some((x) => x.thread === openRef.current)) return next;
          return [...next.slice(0, at), { ...prev![at]!, unread: false }, ...next.slice(at)];
        });
        report(d.summary);
        setQuiet(d.quiet || []);
        setMuted(d.muted || []);
        // The app menu remembers every app seen, so narrowing the list does not empty it.
        setApps((prev) => [...new Set([...prev, ...(d.items || []).map((i) => i.app), ...(d.quiet || []), ...(d.muted || [])])].sort());
        setErr("");
      })
      .catch((e) => mine === request.current && setErr(String((e as Error).message || e)));
  };

  // Opened again, the list is there at once and then brought up to date; another filter or app starts empty.
  const listed = useRef("");
  useEffect(() => {
    if (!open) return;
    if (listed.current !== `${filter} ${app}`) setItems(null);
    listed.current = `${filter} ${app}`;
    void load();
    // News comes over the watch stream (docs/notify.md#inbox) while the window is open; the slow
    // poll stays for a stream a proxy cut without a word.
    const unwatch = watchWhileVisible("/api/inbox/watch", { news: () => void load(), resync: () => void load() });
    const unpoll = pollWhileVisible(load, 30_000);
    return () => {
      unwatch();
      unpoll();
    };
  }, [open, filter, app]);

  const mark = (thread: string, patch: { read?: boolean; done?: boolean }) => {
    // Shown at once, so a row kept under the reader (see `load`) shows its new state.
    setItems((list) =>
      list &&
      list.map((x) =>
        x.thread !== thread ? x : { ...x, ...(patch.read !== undefined ? { unread: !patch.read } : {}), ...(patch.done !== undefined ? { done: patch.done, unread: patch.done ? false : x.unread } : {}) },
      ),
    );
    return sendJson<{ summary: InboxSummary }>("POST", "/api/inbox/mark", { threads: [thread], ...patch })
      .then((d) => {
        report(d.summary);
        void load();
      })
      .catch((e) => setErr(String((e as Error).message || e)));
  };

  const setAppQuiet = (a: string, on: boolean) =>
    sendJson<{ quiet: string[]; summary: InboxSummary }>("POST", "/api/inbox/quiet", { app: a, quiet: on })
      .then((d) => {
        setQuiet(d.quiet);
        setApps((prev) => [...new Set([...prev, ...d.quiet])].sort());
        report(d.summary);
        void load();
      })
      .catch((e) => setErr(String((e as Error).message || e)));

  // Settings › Notifications' Off, from a thread: none of the app's notifications in the inbox any more.
  const setAppOff = (a: string) =>
    sendJson<{ quiet: string[]; muted: string[]; summary: InboxSummary }>("POST", "/api/inbox/mode", { app: a, mode: "off" })
      .then((d) => {
        setQuiet(d.quiet);
        setMuted(d.muted);
        setApps((prev) => [...new Set([...prev, ...d.muted])].sort());
        report(d.summary);
        void load();
      })
      .catch((e) => setErr(String((e as Error).message || e)));

  // A reply, an answer or an action closed the thread (done): the list and the badge follow, and the
  // open thread reads what was done again.
  const [version, setVersion] = useState(0);
  const changed = (s: InboxSummary) => {
    report(s);
    setVersion((v) => v + 1);
    void load();
  };

  // The replies being typed, by thread: another row may be opened to look something up, or another filter.
  const [drafts, setDrafts] = useState<Record<string, string>>({});

  const toggle = (i: InboxItem) => {
    const next = openThread === i.thread ? null : i.thread;
    setOpenThread(next);
    if (next && i.unread) {
      setItems((list) => list && list.map((x) => (x.thread === i.thread ? { ...x, unread: false } : x)));
      void mark(i.thread, { read: true });
    }
  };

  const readAll = () =>
    sendJson<{ summary: InboxSummary }>("POST", "/api/inbox/read-all", app ? { app } : {})
      .then((d) => {
        report(d.summary);
        void load();
      })
      .catch((e) => setErr(String((e as Error).message || e)));

  return (
    <Window
      open={open}
      onClose={onClose}
      keepMounted
      size="s"
      className="tasks"
      title={t("inbox.title")}
      subtitle={summary ? t("inbox.summary", { unread: summary.unread, open: summary.open }) : ""}
      actions={
        <button type="button" className="btn2 sm inbox-pill" disabled={!summary?.unread} onClick={readAll}>
          {t("inbox.readAll")}
        </button>
      }
    >
        <div className="inbox-filters" role="group" aria-label={t("inbox.filter")}>
          {FILTERS.map((f) => (
            <button key={f.id} type="button" className={`chip${filter === f.id ? " on" : ""}`} aria-pressed={filter === f.id} onClick={() => setFilter(f.id)}>
              {t(f.key)}
            </button>
          ))}
          <select className="setselect inbox-app" value={app} onChange={(e) => setApp(e.target.value)} aria-label={t("inbox.app")}>
            <option value="">{t("inbox.allApps")}</option>
            {apps.map((a) => (
              <option key={a} value={a}>
                {quiet.includes(a) ? t("inbox.quietApp", { app: appTitle(a) }) : muted.includes(a) ? t("inbox.mutedApp", { app: appTitle(a) }) : appTitle(a)}
              </option>
            ))}
          </select>
        </div>
        <div className="task-body">
          {err && <Notice tone="danger" action={{ label: t("common.retry"), onClick: () => void load() }}>{t("common.loadFailed", { error: err })}</Notice>}
          {app && quiet.includes(app) && (
            <Notice action={{ label: t("inbox.quietOff"), onClick: () => void setAppQuiet(app, false) }}>{t("inbox.quietNotice", { app: appTitle(app) })}</Notice>
          )}
          {app && muted.includes(app) && (
            <Notice action={{ label: t("inbox.quietOff"), onClick: () => void setAppQuiet(app, false) }}>{t("inbox.mutedNotice", { app: appTitle(app) })}</Notice>
          )}
          {items === null && !err && <Loading />}
          {items !== null &&
            !items.length &&
            (app ? (
              <EmptyState title={t("inbox.emptyFiltered")} />
            ) : filter === "focus" ? (
              <EmptyState title={t("inbox.focusEmpty")} hint={t("inbox.focusEmptyHint")} />
            ) : filter === "all" ? (
              <EmptyState title={t("inbox.empty")} hint={t("inbox.emptyHint")} />
            ) : (
              <EmptyState title={t("inbox.emptyFiltered")} />
            ))}
          {(items || []).map((i) => (
            <div key={i.thread} className={`taskrow inbox-row${i.unread ? " unread" : ""}${i.done ? " off" : ""}${openThread === i.thread ? " open" : ""}`}>
              <button className="task-main" onClick={() => toggle(i)}>
                <span className={`status ${LEVEL_DOT[i.level]}`}>
                  <i />
                </span>
                <span className="task-text">
                  <span className="task-line">
                    <span className="task-name">{i.title || firstLine(i.text)}</span>
                    {i.count > 1 && <span className="task-badge">×{i.count}</span>}
                    <span className="task-sched">
                      <span title={dateTime(i.lastAt, lang)}>{relTime(i.lastAt, lang)}</span>
                    </span>
                  </span>
                  <span className="task-meta">
                    <span className="task-badge" title={i.app}>{appTitle(i.app)}</span>
                    {i.action && !i.done && <span className="task-on">{t("inbox.needsAction")}</span>}
                    {i.done && <span>{t("inbox.doneTag")}</span>}
                    {i.title && <span className="ev-data">{firstLine(i.text)}</span>}
                  </span>
                </span>
              </button>
              {openThread === i.thread && (
                <div className="task-detail">
                  <div className="inbox-text">{i.text}</div>
                  {i.count > 1 && <p className="task-desc">{t("inbox.since", { n: i.count, at: dateTime(i.firstAt, lang) })}</p>}
                  {(i.reply || !!i.actions?.length) && <InboxThread item={i} appTitle={appTitle(i.app)} version={version} onChange={changed} draft={drafts[i.thread] ?? ""} onDraft={(next) => setDrafts((d) => ({ ...d, [i.thread]: next(d[i.thread] ?? "") }))} />}
                  <div className="inbox-actions">
                    <InboxActions item={i} onDone={changed} />
                    {i.url && (
                      <a className="btn2 sm inbox-pill" href={direct(i.url)} target="_blank" rel="noopener noreferrer">
                        {t("inbox.openLink")} ↗
                      </a>
                    )}
                    <button type="button" className="btn2 sm inbox-pill" onClick={() => void mark(i.thread, { done: !i.done })}>
                      {t(i.done ? "inbox.reopen" : "inbox.markDone")}
                    </button>
                    {!i.done && (
                      <button type="button" className="btn2 sm inbox-pill" onClick={() => void mark(i.thread, { read: false })}>
                        {t("inbox.markUnread")}
                      </button>
                    )}
                    <button type="button" className="btn2 sm inbox-pill" onClick={() => void setAppQuiet(i.app, !quiet.includes(i.app) && !muted.includes(i.app))}>
                      {t(quiet.includes(i.app) || muted.includes(i.app) ? "inbox.quietOff" : "inbox.quietOn")}
                    </button>
                    {!muted.includes(i.app) && (
                      <button type="button" className="btn2 sm inbox-pill" onClick={() => void setAppOff(i.app)}>
                        {t("inbox.mutedOn")}
                      </button>
                    )}
                  </div>
                </div>
              )}
            </div>
          ))}
        </div>
    </Window>
  );
}

function firstLine(text: string): string {
  return clip(text.split("\n", 1)[0] ?? "", 140);
}
