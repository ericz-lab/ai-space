import { useEffect, useRef, useState } from "react";
import { type LimitView, type NotifySetting, type SearchHit, type SessionView, loadSettings, saveSettings, searchSessions } from "./develop-api.ts";
import { type Announcement, type SideFilter, announcements, limitLevel, shownLimits, untilText, windowKey } from "./develop-status.ts";
import { useLang } from "../i18n.ts";

/**
 * Usage and status on the Develop page (docs/develop.md#usage-and-status), the pieces the sidebar and
 * the conversation show: the search box over the sessions, the "Needs you" filter, the limit meter
 * and the notification setting in the sidebar's foot, and the card that says why a session cannot go
 * on (a budget, a limit, its worktree removed) with what the person can do about it.
 */

/** The sidebar's search: Develop sessions by title, then by what was said; a hit opens the session at it. */
export function SessionSearch({ onOpen, archived = false, inputRef }: { onOpen: (id: number, seq: number | null) => void; /** Archived sessions found too ("Show archived"). */ archived?: boolean; /** The box, for the page's ⌘/Ctrl K. */ inputRef?: React.RefObject<HTMLInputElement | null> }) {
  const { t } = useLang();
  const [q, setQ] = useState("");
  const [hits, setHits] = useState<SearchHit[] | null>(null);
  const [err, setErr] = useState("");
  const asked = useRef(0);
  useEffect(() => {
    const words = q.trim();
    if (!words) {
      setHits(null);
      setErr("");
      return;
    }
    const n = ++asked.current;
    const timer = setTimeout(() => {
      searchSessions(words, archived).then((d) => n === asked.current && (setHits(d.hits), setErr("")), (e: Error) => n === asked.current && setErr(e.message));
    }, 200);
    return () => clearTimeout(timer);
  }, [q, archived]);
  const pick = (h: SearchHit) => {
    setQ("");
    onOpen(h.session, h.seq);
  };
  // ↓ from the box goes into the hits, ↑ ↓ between them, Escape back to the box.
  const own = useRef<HTMLInputElement>(null);
  const box = inputRef ?? own;
  const hitKeys = (e: React.KeyboardEvent<HTMLUListElement>) => {
    const list = [...e.currentTarget.querySelectorAll<HTMLButtonElement>("button")];
    const at = list.indexOf(document.activeElement as HTMLButtonElement);
    if (e.key === "Escape") {
      e.preventDefault();
      e.stopPropagation();
      box.current?.focus();
    } else if (e.key === "ArrowDown" || e.key === "ArrowUp") {
      e.preventDefault();
      if (e.key === "ArrowUp" && at <= 0) box.current?.focus();
      else list[Math.min(list.length - 1, at + (e.key === "ArrowDown" ? 1 : -1))]?.focus();
    }
  };
  return (
    <div className="develop-search" role="search">
      <input ref={box} type="search" value={q} placeholder={t("develop.search")} aria-label={t("develop.search")} spellCheck={false} onChange={(e) => setQ(e.target.value)} onKeyDown={(e) => {
        if (e.key === "Escape" && q) {
          e.stopPropagation();
          setQ("");
        }
        if (e.key === "Enter" && !e.nativeEvent.isComposing && hits?.[0]) pick(hits[0]);
        if (e.key === "ArrowDown" && hits?.length) {
          e.preventDefault();
          e.currentTarget.parentElement?.querySelector<HTMLButtonElement>(".develop-search-hits button")?.focus();
        }
      }} />
      {q.trim() && (
        <ul className="develop-search-hits" aria-label={t("develop.searchHits")} onKeyDown={hitKeys}>
          {err && <li className="develop-quiet">{err}</li>}
          {!err && hits?.length === 0 && <li className="develop-quiet" role="status">{t("develop.searchNone")}</li>}
          {hits?.map((h) => (
            <li key={`${h.session}:${h.seq ?? "t"}`}>
              <button type="button" onClick={() => pick(h)}>
                <b>{h.title || t("develop.untitled")}{h.archived && <span className="develop-tag">{t("develop.archivedTag")}</span>}</b>
                {h.snippet && <small>{h.role === "user" ? `${t("develop.you")}: ` : ""}{h.snippet}</small>}
              </button>
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}

/** All sessions, or only those that wait for the person, with their count. */
export function NeedsYouFilter({ count, filter, onFilter }: { count: number; filter: SideFilter; onFilter: (f: SideFilter) => void }) {
  const { t } = useLang();
  return (
    <div className="develop-filter" role="group" aria-label={t("develop.filter")}>
      <button type="button" aria-pressed={filter === "all"} onClick={() => onFilter("all")}>{t("develop.filterAll")}</button>
      <button type="button" aria-pressed={filter === "needs-you"} onClick={() => onFilter("needs-you")}>
        {t("develop.state.needs-you")}
        {count > 0 && <span className="develop-count">{count}</span>}
      </button>
    </div>
  );
}

/** The runtimes' limit windows, where they reported one; nothing when nothing is known. */
export function LimitMeter({ limits, inline = false }: { limits: LimitView[]; /** In the status bar: one row, a short bar per window. */ inline?: boolean }) {
  const { t } = useLang();
  const shown = shownLimits(limits);
  if (!shown.length) return null;
  return (
    <ul className={`develop-limits${inline ? " inline" : ""}`} aria-label={t("develop.limits")}>
      {shown.map((l) => {
        const { percent, tone } = limitLevel(l);
        const key = windowKey(l.window);
        const until = untilText(l.resetsAt);
        const what = `${l.runtime} · ${key ? t(key) : l.window}`;
        const figure = percent !== null ? `${percent}%` : tone === "hit" ? t("develop.limit.hit") : t("develop.limit.near");
        return (
          <li key={`${l.runtime}:${l.window}`} className={`develop-limit ${tone}`} title={l.resetsAt ? t("develop.limit.resetsAt", { time: new Date(l.resetsAt).toLocaleString() }) : undefined}>
            <span className="develop-limit-what">{what}</span>
            <span className="develop-limit-figure">{figure}{until && <> · {t("develop.limit.resetsIn", { time: until })}</>}</span>
            {percent !== null && <span className="develop-limit-bar" aria-hidden><span style={{ width: `${Math.min(100, percent)}%` }} /></span>}
          </li>
        );
      })}
    </ul>
  );
}

/**
 * The page's status bar along its foot (as Orca has one): how many sessions are working and how
 * many wait for the person (a press opens the next of those), then the runtimes' limit windows.
 * Not drawn on a phone, where the drawer's foot keeps the limits.
 */
export function StatusBar({ sessions, limits, onNeeds, onKeys }: { sessions: SessionView[]; limits: LimitView[]; onNeeds: () => void; onKeys: () => void }) {
  const { t } = useLang();
  const working = sessions.filter((s) => s.state === "working").length;
  const waiting = sessions.filter((s) => s.state === "needs-you").length;
  return (
    <footer className="develop-statusbar" aria-label={t("develop.statusbar")}>
      <span className="develop-sb-item">
        <span className={`develop-sb-dot${working ? " working" : ""}`} aria-hidden />
        {t("develop.sb.working", { n: working })}
      </span>
      {waiting > 0 ? (
        <button type="button" className="develop-sb-item develop-sb-needs" onClick={onNeeds} title={t("develop.keys.needs")}>
          <span className="develop-sb-dot needs" aria-hidden />
          {t("develop.sb.needs", { n: waiting })}
        </button>
      ) : (
        <span className="develop-sb-item develop-quiet">{t("develop.sb.needs", { n: 0 })}</span>
      )}
      <span className="develop-sb-fill" />
      <LimitMeter limits={limits} inline />
      <button type="button" className="develop-sb-item develop-sb-keys" onClick={onKeys} title={t("develop.keys.title")} aria-label={t("develop.keys.title")}>?</button>
    </footer>
  );
}

/** When the page notifies: every end too, only when a session needs the person, never. */
export function NotifyChoice() {
  const { t } = useLang();
  const [value, setValue] = useState<NotifySetting | null>(null);
  const [err, setErr] = useState("");
  useEffect(() => {
    loadSettings().then((d) => setValue(d.notify), () => {});
  }, []);
  if (!value) return null;
  return (
    <label className="develop-notify">
      <span>{t("develop.notify")}</span>
      <select value={value} title={err || undefined} onChange={(e) => {
        const next = e.target.value as NotifySetting;
        setValue(next);
        saveSettings(next).then((d) => (setValue(d.notify), setErr("")), (x: Error) => setErr(x.message));
      }}>
        <option value="needs-you">{t("develop.notify.needs-you")}</option>
        <option value="all">{t("develop.notify.all")}</option>
        <option value="off">{t("develop.notify.off")}</option>
      </select>
    </label>
  );
}

/**
 * Why the open session cannot go on, and what to do: the Space's budget refused its turn (until the
 * reset), a limit stopped its last turn (until the reset), or its worktree was removed (make it again
 * on its branch, or archive the session; it cannot move to the checkout, since the runtimes keep a
 * conversation by its directory).
 */
export function SessionNotice({ session, onRecreate, onArchive }: { session: SessionView; onRecreate: () => Promise<void>; onArchive: () => void }) {
  const { t } = useLang();
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState("");
  const n = session.notice;
  const gone = session.missing && session.kind === "worktree";
  if (!n && !gone) return null;
  const until = untilText(n?.resetsAt ?? null);
  return (
    <div className={`develop-notice ${gone ? "gone" : n!.kind}`} role="status">
      {n && !gone && (
        <>
          <p className="develop-notice-head">{t(n.kind === "budget" ? "develop.notice.budget" : "develop.notice.limit")}{until && ` · ${t("develop.limit.resetsIn", { time: until })}`}</p>
          <p className="develop-notice-why">{n.message}</p>
        </>
      )}
      {gone && (
        <>
          <p className="develop-notice-head">{t("develop.notice.gone")}</p>
          <p className="develop-notice-why">{t("develop.notice.goneWhy", { branch: session.branch ?? "" })}</p>
          <div className="develop-notice-actions">
            <button type="button" className="btn2 sm primary" disabled={busy} onClick={() => {
              setBusy(true);
              setErr("");
              onRecreate().catch((e: Error) => setErr(e.message)).finally(() => setBusy(false));
            }}>{t("develop.recreate")}</button>
            {!session.archived && <button type="button" className="btn2 sm" disabled={busy} onClick={onArchive}>{t("develop.archive")}</button>}
          </div>
          {err && <p className="develop-err" role="alert">{err}</p>}
        </>
      )}
    </div>
  );
}

/** Scroll the conversation to the message at `seq` (a search hit) and mark it for a moment. */
export function revealMessage(box: Element | null, seq: number): boolean {
  // The index counts the record's messages, a person's and the reply by turns: message `seq` is in turn seq / 2, or the nearest drawn.
  const turns = box?.querySelectorAll("[data-turn]");
  const el = box?.querySelector(`[data-seq="${seq}"]`) ?? (turns?.length ? turns[Math.min(Math.floor(seq / 2), turns.length - 1)] : null) ?? null;
  if (!el) return false;
  el.scrollIntoView({ block: "center" });
  el.classList.add("develop-hit");
  setTimeout(() => el.classList.remove("develop-hit"), 2400);
  return true;
}

// An archived session open in the middle, and the page's live region

/** In the message box's place while the open session is archived: say so, and Unarchive to continue. */
export function ArchivedBar({ onUnarchive }: { onUnarchive: () => Promise<unknown> }) {
  const { t } = useLang();
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState("");
  return (
    <div className="dcli-bar develop-archived-bar">
      <div>
        <p className="dcli-bar-title">{t("develop.archivedOpen")}</p>
        <p className="develop-quiet">{t("develop.archivedHint")}</p>
        {err && <p className="develop-err" role="alert">{err}</p>}
      </div>
      <button type="button" className="btn2 primary" disabled={busy} onClick={() => {
        setBusy(true);
        setErr("");
        onUnarchive().catch((e: Error) => setErr(e.message)).finally(() => setBusy(false));
      }}>{t("develop.unarchiveToContinue")}</button>
    </div>
  );
}

/**
 * The page's polite live region: "Turn ended" when the open session's turn ends, "Needs you: <title>"
 * when a session starts to wait for the person (`announcements`); the words stay until the next change,
 * so a screen reader says each once.
 */
export function StatusAnnouncer({ sessions, openId }: { sessions: SessionView[] | null; openId: number | null }) {
  const { t } = useLang();
  const before = useRef(new Map<number, SessionView["state"]>());
  const [said, setSaid] = useState("");
  useEffect(() => {
    if (!sessions) return;
    const news = announcements(before.current, sessions, openId);
    before.current = new Map(sessions.map((s) => [s.id, s.state]));
    if (news.length) setSaid(news.map((a) => sayOf(a, t)).join(" "));
  }, [sessions]);
  return <p className="sr-only" role="status" aria-live="polite" aria-atomic="true">{said}</p>;
}

function sayOf(a: Announcement, t: ReturnType<typeof useLang>["t"]): string {
  const title = a.title || t("develop.untitled");
  return t(a.kind === "needs" ? "develop.say.needs" : a.kind === "failed" ? "develop.say.failed" : "develop.say.ended", { title });
}
