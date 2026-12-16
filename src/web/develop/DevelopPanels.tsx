import { type ComponentType, useEffect, useMemo, useRef, useState } from "react";
import type { SessionView } from "./develop-api.ts";
import ChangesPanel from "./panels/Changes.tsx";
import FilesPanel from "./panels/Files.tsx";
import PullRequestPanel from "./panels/PullRequest.tsx";
import TerminalPanel from "./panels/Terminal.tsx";
// Preview (docs/develop.md#preview)
import PreviewPanel from "./panels/Preview.tsx";
import { type Facts, type Scope, loadFacts } from "./panels/api.ts";
import { PANEL_WIDTH, clampWidth } from "./panels/rules.ts";
import { type Key, useLang } from "../i18n.ts";
import { pollWhileVisible } from "../poll.ts";
import { IconButton } from "../Window.tsx";
import { onTabKeys } from "../Controls.tsx";
import { stored } from "../storage.ts";

/**
 * The Develop page's right panel (docs/develop.md#panels): a tab strip over one tab's body. Each
 * tab is one file in `panels/`, given the open session, git's facts about its directory (read
 * here every few seconds, for the badges), the last request the other regions made, the panels'
 * own functions and the page's send. On a phone the panel is a sheet over the page; on a wide one
 * its width is dragged at its left edge and remembered.
 */
export type PanelTab = "changes" | "files" | "terminal" | "pr" | "preview";

/**
 * What the other regions may ask of the panels: the transcript's "Review" button, a tool row's
 * file, an `@` mention, a later part's "open in terminal". Each opens the panels at its tab.
 *
 * - `openChanges(scope, turn?)`: Changes in that scope; `turn` is a snapshot's number (`turns[].n` of
 *   `GET …/git`), the newest when absent.
 * - `openFile(path, line?)`: Files at that path (relative to the session's directory), scrolled to the line.
 * - `runInTerminal(command)`: types the command into the session's terminal, without Enter: the person runs it.
 */
export type PanelsApi = { openChanges(scope: Scope, turn?: number): void; openFile(path: string, line?: number): void; runInTerminal(command: string): void };

type PanelAsk = { kind: "changes"; scope: Scope; turn?: number } | { kind: "file"; path: string; line?: number } | { kind: "run"; command: string };
/** One request of `PanelsApi`, stamped so the same one twice is seen twice; a tab takes each stamp once (`takeRequest`). */
export type PanelRequest = PanelAsk & { at: number };

const taken = new Set<number>();
/** The request when it is of `kind` and not taken yet, without taking it (for a tab's first state). */
export function peekRequest<K extends PanelAsk["kind"]>(r: PanelRequest | null, kind: K): Extract<PanelRequest, { kind: K }> | null {
  return r && r.kind === kind && !taken.has(r.at) ? (r as Extract<PanelRequest, { kind: K }>) : null;
}
/** The request when it is of `kind` and no tab took it yet; taking it marks it, so a tab opened again later does not repeat it. */
export function takeRequest<K extends PanelAsk["kind"]>(r: PanelRequest | null, kind: K): Extract<PanelRequest, { kind: K }> | null {
  if (!r || r.kind !== kind || taken.has(r.at)) return null;
  taken.add(r.at);
  return r as Extract<PanelRequest, { kind: K }>;
}

/** The panels' functions for the page to hand to its other regions, and the request they made last. `show` opens the panels at a tab. */
export function usePanelsApi(show: (tab: PanelTab) => void): { api: PanelsApi; request: PanelRequest | null } {
  const [request, setRequest] = useState<PanelRequest | null>(null);
  const showRef = useRef(show);
  showRef.current = show;
  const api = useMemo<PanelsApi>(() => {
    let n = 0;
    // Stamps start at the time, so a page that mounts the panels again never reuses one already taken.
    n = Date.now();
    const ask = (tab: PanelTab, r: PanelAsk) => {
      showRef.current(tab);
      setRequest({ ...r, at: ++n });
    };
    return {
      openChanges: (scope, turn) => ask("changes", { kind: "changes", scope, ...(turn !== undefined ? { turn } : {}) }),
      openFile: (path, line) => ask("files", { kind: "file", path, ...(line !== undefined ? { line } : {}) }),
      runInTerminal: (command) => ask("terminal", { kind: "run", command }),
    };
  }, []);
  return { api, request };
}

/** What every tab's body is given. `onSend` sends text to the session as the person's message is sent: a steer while a turn runs, the next turn otherwise; it answers an error or null. */
export type PanelProps = { session: SessionView; facts: Facts | null; request: PanelRequest | null; api: PanelsApi; onSend: (text: string) => Promise<string | null>; reloadFacts: () => void };

const TABS: { id: PanelTab; label: Key; Body: ComponentType<PanelProps> }[] = [
  { id: "changes", label: "develop.tab.changes", Body: ChangesPanel },
  { id: "files", label: "develop.tab.files", Body: FilesPanel },
  { id: "terminal", label: "develop.tab.terminal", Body: TerminalPanel },
  { id: "pr", label: "develop.tab.pr", Body: PullRequestPanel },
  // Preview: a page of the project in a frame, with picking an element for the agent
  { id: "preview", label: "develop.tab.preview", Body: PreviewPanel },
];

const FACTS_MS = 5_000;
const WIDTH_KEY = "space.develop.panelsWidth";

function storedWidth(): number {
  const n = Number(stored.get(WIDTH_KEY));
  return n > 0 ? n : PANEL_WIDTH.initial;
}

export default function DevelopPanels({ session, tab, onTab, onClose, request = null, api, onSend, wide = false, onWide }: { session: SessionView | null; tab: PanelTab; onTab: (tab: PanelTab) => void; onClose: () => void; request?: PanelRequest | null; api?: PanelsApi; onSend?: (text: string) => Promise<string | null>; /** Expanded over the conversation (a wide page; Orca opens a diff in the centre). */ wide?: boolean; onWide?: (on: boolean) => void }) {
  const { t } = useLang();
  const strip = useRef<HTMLDivElement>(null);
  const aside = useRef<HTMLElement>(null);
  const current = TABS.find((x) => x.id === tab) ?? TABS[0]!;
  const [facts, setFacts] = useState<Facts | null>(null);
  const [width, setWidth] = useState(storedWidth);
  const loads = useRef(0);
  const reloadFacts = () => {
    if (!session) return;
    const n = ++loads.current;
    loadFacts(session.id).then((f) => n === loads.current && setFacts(f), () => n === loads.current && setFacts(null));
  };
  useEffect(() => {
    setFacts(null);
    if (!session) return;
    reloadFacts();
    return pollWhileVisible(reloadFacts, FACTS_MS);
  }, [session?.id]);
  // A turn that ends changes the files: read again at once (so does a rewind, which marks the session active).
  useEffect(() => {
    if (session) reloadFacts();
  }, [session?.state, session?.lastActiveAt]);

  // ← → Home End move between the tabs, as the repository's other tab lists do (Controls.tsx `onTabKeys`).
  const onKey = (e: React.KeyboardEvent<HTMLElement>) => onTabKeys(e, (i) => onTab(TABS[i]!.id));
  // The left edge drags the width; a double click puts it back. Kept in this browser.
  const page = () => aside.current?.parentElement?.clientWidth ?? window.innerWidth;
  const keep = (w: number) => {
    setWidth(w);
    stored.set(WIDTH_KEY, String(w));
  };
  const drag = (e: React.PointerEvent<HTMLDivElement>) => {
    e.preventDefault();
    const startX = e.clientX;
    const startW = clampWidth(width, page());
    const el = e.currentTarget;
    el.setPointerCapture(e.pointerId);
    const move = (m: PointerEvent) => setWidth(clampWidth(startW + startX - m.clientX, page()));
    const up = (m: PointerEvent) => {
      el.removeEventListener("pointermove", move);
      el.removeEventListener("pointerup", up);
      keep(clampWidth(startW + startX - m.clientX, page()));
    };
    el.addEventListener("pointermove", move);
    el.addEventListener("pointerup", up);
  };
  const nudge = (e: React.KeyboardEvent) => {
    if (e.key !== "ArrowLeft" && e.key !== "ArrowRight") return;
    e.preventDefault();
    keep(clampWidth(width + (e.key === "ArrowLeft" ? 24 : -24), page()));
  };

  const changed = facts?.git ? facts.changed : 0;
  const failing = facts?.pr?.checks === "failing";
  const noop: PanelsApi = { openChanges: () => {}, openFile: () => {}, runInTerminal: () => {} };
  return (
    <aside className="develop-panels" aria-label={t("develop.panels")} ref={aside} style={{ "--develop-panels-w": `${clampWidth(width, typeof window === "undefined" ? 1440 : page())}px` } as React.CSSProperties}>
      <div className="dp-resize" role="separator" aria-orientation="vertical" aria-label={t("develop.p.resize")} aria-valuenow={width} aria-valuemin={PANEL_WIDTH.min} aria-valuemax={PANEL_WIDTH.max} tabIndex={0} onPointerDown={drag} onDoubleClick={() => keep(PANEL_WIDTH.initial)} onKeyDown={nudge} />
      <div className="develop-tabs" ref={strip}>
        {/* The tab list holds the tabs only (the close button stands beside it), labelled, each tab tied to the panel */}
        <div className="develop-tablist" role="tablist" aria-label={t("develop.panels")} onKeyDown={onKey}>
        {TABS.map((x) => (
          <button key={x.id} type="button" role="tab" id={`develop-tab-${x.id}`} aria-controls="develop-tabpanel" data-tab={x.id} aria-selected={x.id === current.id} tabIndex={x.id === current.id ? 0 : -1} className={`develop-tab${x.id === current.id ? " on" : ""}`} onClick={() => onTab(x.id)}>
            {t(x.label)}
            {x.id === "changes" && changed > 0 && <span className="dp-badge" aria-label={t("develop.p.changedBadge", { n: changed })}>{changed > 999 ? "999+" : changed}</span>}
            {x.id === "pr" && failing && <span className="dp-dot" role="img" aria-label={t("develop.p.failingBadge")} />}
          </button>
        ))}
        </div>
        {onWide && <IconButton icon="popout" label={t(wide ? "develop.panelsNarrow" : "develop.panelsWide")} pressed={wide} className="develop-panels-wide" onClick={() => onWide(!wide)} />}
        <IconButton icon="close" label={t("develop.panelsClose")} className="develop-panels-x" onClick={onClose} />
      </div>
      <div className="develop-tabbody" role="tabpanel" id="develop-tabpanel" aria-labelledby={`develop-tab-${current.id}`}>
        {session ? <current.Body key={`${session.id}-${current.id}`} session={session} facts={facts} request={request} api={api ?? noop} onSend={onSend ?? (async () => t("develop.p.noSend"))} reloadFacts={reloadFacts} /> : <p className="develop-quiet develop-panel-none">{t("develop.panelsNone")}</p>}
      </div>
    </aside>
  );
}
