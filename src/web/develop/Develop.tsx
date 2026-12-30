import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { type AgentInfo, getJson } from "../api.ts";
import { Glyph } from "../Glyph.tsx";
import { DEVELOPER, type LimitView, type ProjectView, recreateWorktree, watchUrl, type SessionView, type Turn, closeCli, developerBase, forkSession, loadDevelop, loadRun, patchProject, patchSession, removeProject, startTurn, steerTurn } from "./develop-api.ts";
import { CliBar, CliPane, CliSwitch, dropCliScreen } from "./panels/Cli.tsx";
import { StatusGlyph } from "../OrdersBits.tsx";
import { STATE_GLYPH, STATE_KEYS, SIDE_WIDTH, type SideSort, clampSide, developKey, isRunning, neighbourSession, nextNeedsYou, sessionPath, sideSort, sidebarGroups, sidebarOrder, whereOf } from "./develop-rules.ts";
import type { Where } from "./develop-new-session.ts";
import { ShortcutSheet } from "../orders/Orders.tsx";
import type { Key } from "../i18n.ts";
import DevelopComposer from "./DevelopComposer.tsx";
import { dueQueues, commandOf, nextOfQueue } from "./develop-composer-rules.ts";
import DevelopPalette from "./DevelopPalette.tsx";
import DevelopConversation from "./DevelopConversation.tsx";
import DevelopPanels, { type PanelTab, usePanelsApi } from "./DevelopPanels.tsx";
import { CentrePanes, CentreStrip } from "./DevelopCentre.tsx";
import { type Centre, SPLIT, clampSplit, closeTab, initialCentre, keepCentre, paneOf, pickTab, readCentre, showTab, toggleSplit } from "./centre-rules.ts";
import DevelopSidebar, { NewSession, NewSessionStart } from "./DevelopSidebar.tsx";
import { DirectoryPicker } from "./DirectoryPicker.tsx";
import { keyIsElsewhere, usePage } from "../page-context.ts";
import { atRisk } from "../leaving.ts";
import { AnswerLost } from "../send-once.ts";
import { stored } from "../storage.ts";
import { LAST_PROJECT_KEY, LAST_SESSION_KEY, reopenSession, startProject, storedId } from "./develop-new-session.ts";
import { useLang } from "../i18n.ts";
import { tellNarrow } from "../narrow.ts";
import { needsYou, withCount } from "./develop-status.ts";
import { SessionNotice, revealMessage } from "./DevelopStatus.tsx";
// An archived session open in the middle, the page's live region, the new-session dialog's runtimes
import { ArchivedBar, StatusAnnouncer, StatusBar } from "./DevelopStatus.tsx";
import { type RuntimeFeatures, loadSession, startChat } from "./develop-api.ts";
import SideQuestion, { type Aside } from "./composer/SideQuestion.tsx";
import { watchWhileVisible } from "../watch-stream.ts";
import { DevelopWaitingStrip } from "./transcript/ApprovalCard.tsx";
import { useSessionReport } from "./composer/session-report.ts";
import { useDevelopHistory, useDevelopRun, useTranscript } from "./transcript/live.ts";
import { DevelopTodoBar } from "./transcript/TodoTool.tsx";
import { postAnswer, stopRunAt } from "../run-follow.ts";
import { EmptyState } from "../States.tsx";
// Rewind (docs/develop.md#checkpoints-and-rewind)
import { type DevTurn, latestTodos } from "./develop-turns.ts";
import { RestorePoints, RewindDialog, RewindStrip, useRewindState } from "./DevelopRewind.tsx";
import { undoRewind, type RewindDone } from "./develop-rewind-api.ts";
import { IconButton, Window, useConfirm } from "../Window.tsx";
import { pageZoom } from "../zoom.ts";

/**
 * The Develop page (docs/develop.md#the-page): projects and their sessions on the left, the open
 * session's conversation and message box in the centre, with its terminal and preview as the
 * centre's tabs, one beside another when split (docs/develop.md#the-centre), its panels (changes,
 * files, pull request) on the right. The page holds what is open and the queued messages; the regions are their
 * own files. A turn names its session (`develop`) and the Space takes the directory from it.
 */

/** The page's keys for its help sheet (docs/develop.md#keys). */
const KEYS: [string, Key][] = [
  ["⌘/Ctrl K", "develop.keys.palette"],
  ["Alt N", "develop.keys.new"],
  ["Alt A", "develop.keys.needs"],
  ["Alt ↑ ↓", "develop.keys.move"],
  ["Alt 1–9", "develop.keys.jump"],
  ["Alt B", "develop.keys.side"],
  ["Alt P", "develop.keys.panels"],
  ["Enter", "develop.keys.send"],
  ["Alt Enter", "develop.keys.queue"],
  ["Shift Enter", "orders.keys.line"],
  ["?", "develop.keys.help"],
];
const SIDE_HIDDEN_KEY = "space.develop.sideHidden";
const SIDE_WIDTH_KEY = "space.develop.sideWidth";
const SORT_KEY = "space.develop.sort";
const CENTRE_KEY = "space.develop.centre";
const SPLIT_KEY = "space.develop.split";
function storedCentres(): Record<string, Centre> {
  try {
    const v = JSON.parse(stored.get(CENTRE_KEY) ?? "{}") as unknown;
    return v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, Centre>) : {};
  } catch {
    return {};
  }
}
const typing = (el: EventTarget | null) => el instanceof HTMLElement && (el.isContentEditable || /^(INPUT|TEXTAREA|SELECT)$/.test(el.tagName));

export default function Develop({ open, onClose, focus }: { open: boolean; onClose: () => void; focus?: { session?: number; at: number } | null }) {
  const { t } = useLang();
  const [projects, setProjects] = useState<ProjectView[] | null>(null);
  const [sessions, setSessions] = useState<SessionView[]>([]);
  const [archived, setArchived] = useState(false);
  const [openId, setOpenId] = useState<number | null>(null);
  const [err, setErr] = useState("");
  const [drawer, setDrawer] = useState(false);
  // The panels start open where they sit beside the conversation, closed where they would cover it.
  const [panels, setPanels] = useState(() => typeof matchMedia !== "function" || matchMedia("(min-width: 1101px)").matches);
  const [tab, setTab] = useState<PanelTab>("changes");
  const [picking, setPicking] = useState(false);
  const [making, setMaking] = useState<ProjectView | null>(null);
  // The empty page's New worktree opens the dialog on a new worktree; else the dialog starts as last time.
  const [makingWhere, setMakingWhere] = useState<Where | undefined>(undefined);
  // Orca's layout (docs/develop.md#taken-from-orca): the sidebar hidden or its width, kept in this browser; the keys' sheet
  const [sideHidden, setSideHidden] = useState(() => stored.get(SIDE_HIDDEN_KEY) === "1");
  const [sideWidth, setSideWidth] = useState(() => clampSide(Number(stored.get(SIDE_WIDTH_KEY)) || SIDE_WIDTH.initial));
  const [help, setHelp] = useState(false);
  // The panels expanded over the conversation (Changes' Expand, docs/develop.md#taken-from-orca).
  const [wide, setWide] = useState(false);
  // The jump palette (⌘/Ctrl K).
  const [palette, setPalette] = useState(false);
  // The sidebar's order (its view options), kept in this browser; the keys follow it.
  const [sort, setSort] = useState<SideSort>(() => sideSort(stored.get(SORT_KEY)));
  // The centre's tabs and split (docs/develop.md#the-centre): each session's, kept in this browser, and the split's share.
  const [centres, setCentres] = useState<Record<string, Centre>>(storedCentres);
  const [splitAt, setSplitAt] = useState(() => clampSplit(Number(stored.get(SPLIT_KEY)) || SPLIT.initial));
  const openRef = useRef<number | null>(null);
  const [runError, setRunError] = useState<string | null>(null);
  const [queues, setQueues] = useState<Record<number, Turn[]>>({});
  useEffect(() => atRisk(() => Object.values(queues).some((q) => q.length > 0)), [queues]);
  const [stopping, setStopping] = useState(false);
  const [developer, setDeveloper] = useState<AgentInfo | null>(null);
  // usage and status: the limit windows, and a search hit to scroll to once its transcript is in
  const [limits, setLimits] = useState<LimitView[]>([]);
  const [hit, setHit] = useState<{ id: number; seq: number } | null>(null);
  // chat or CLI (docs/develop.md#chat-or-cli): the session this page switched to its CLI, and Back to chat under way
  const [cliWant, setCliWant] = useState<number | null>(null);
  const [cliBusy, setCliBusy] = useState(false);
  const confirm = useConfirm();
  // Rewind: the dialog of a message, Restore points of a session, the strip's Undo, what the last one did
  const [rewinding, setRewinding] = useState<DevTurn | null>(null);
  const [pointsOf, setPointsOf] = useState<number | null>(null);
  const [undoing, setUndoing] = useState(false);
  const [rwNote, setRwNote] = useState("");
  // What each runtime's chat can do (the new-session dialog), and the open session when the list leaves it out (archived)
  const [runtimes, setRuntimes] = useState<Record<string, RuntimeFeatures> | undefined>(undefined);
  const [lone, setLone] = useState<SessionView | null>(null);
  const loads = useRef(0);
  // Kept in this browser (docs/develop.md#the-page): the project New session starts in, and the session open last, reopened once.
  const [startId, setStartId] = useState<number | null>(() => storedId(stored.get(LAST_PROJECT_KEY)));
  const reopened = useRef(false);
  // Panels: what the other regions may ask of the panels (openChanges, openFile, runInTerminal; DevelopPanels.tsx `PanelsApi`).
  const { api: panelsApi, request: panelRequest } = usePanelsApi((next) => {
    if (next === "terminal") return updateCentre((c) => showTab(c, "terminal"));
    setPanels(true);
    setTab(next);
  });
  // The open session's centre changed by `fn`, and kept.
  const updateCentre = (fn: (c: Centre) => Centre) => {
    const id = openRef.current;
    if (id === null) return;
    setCentres((all) => {
      const cur = readCentre(all[String(id)]);
      const next = fn(cur);
      if (JSON.stringify(next) === JSON.stringify(cur)) return all;
      const kept = keepCentre(all, id, next);
      stored.set(CENTRE_KEY, JSON.stringify(kept));
      return kept;
    });
  };

  const reload = async () => {
    const n = ++loads.current;
    try {
      const d = await loadDevelop(archived);
      if (n !== loads.current) return;
      setProjects(d.projects);
      setSessions(d.sessions);
      setLimits(d.limits ?? []);
      if (d.runtimes) setRuntimes(d.runtimes);
      setErr("");
    } catch (e) {
      if (n === loads.current) setErr((e as Error).message);
    }
  };
  // States reach the page over the watch stream (docs/develop.md#usage-and-status): any news reads
  // the list again; the stream names the open session, so it is not notified while it shows.
  useEffect(() => {
    if (!open) return;
    void reload();
    return watchWhileVisible(watchUrl(openId), { news: () => void reload(), resync: () => void reload() });
  }, [open, archived, openId]);
  useEffect(() => {
    if (!open || developer) return;
    getJson<{ agents: AgentInfo[] }>("/api/agents?develop=1").then((d) => setDeveloper(d.agents.find((a) => a.id === DEVELOPER && !a.peer) ?? null), () => {});
  }, [open]);
  // A link (`#develop=<id>`) opens its session.
  useEffect(() => {
    if (focus?.session) {
      setOpenId(focus.session);
      setDrawer(false);
    }
  }, [focus?.at]);

  // A session the list leaves out (archived while "Show archived" is off) stays open, read on its own.
  useEffect(() => {
    if (openId === null || !projects || sessions.some((s) => s.id === openId)) return void setLone(null);
    let gone = false;
    loadSession(openId).then((d) => !gone && setLone(d.session), () => !gone && setLone(null));
    return () => {
      gone = true;
    };
  }, [openId, sessions, projects]);
  const session = sessions.find((s) => s.id === openId) ?? (lone?.id === openId ? lone : null);
  openRef.current = session?.id ?? null;
  const centre = session ? readCentre(centres[String(session.id)]) : initialCentre();
  // The page shown with no session open goes back to the one open last, once, when the list first arrives.
  useEffect(() => {
    if (reopened.current || !projects) return;
    reopened.current = true;
    const id = openId === null ? reopenSession(sessions, storedId(stored.get(LAST_SESSION_KEY))) : null;
    if (id !== null) setOpenId(id);
  }, [projects]);
  useEffect(() => {
    if (openId !== null) stored.set(LAST_SESSION_KEY, String(openId));
  }, [openId]);
  const start = projects ? startProject(projects, sessions, startId) : null;
  const pickStart = (id: number) => {
    setStartId(id);
    stored.set(LAST_PROJECT_KEY, String(id));
  };
  // The phone's drawer takes the focus while open (the page behind it is inert) and gives it back to its button.
  const body = useRef<HTMLDivElement>(null);
  const win = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => tellNarrow(win.current), [open]);
  const page = usePage();
  const drawerWas = useRef(false);
  useEffect(() => {
    const side = body.current?.querySelector<HTMLElement>(".develop-side");
    // The panels stay mounted (their open file or diff is kept): inert, not removed.
    body.current?.querySelector(".develop-panels")?.toggleAttribute("inert", drawer);
    if (drawer) side?.querySelector<HTMLElement>("button, input, select")?.focus({ preventScroll: true });
    else if (drawerWas.current) body.current?.querySelector<HTMLElement>(".develop-drawer-btn")?.focus({ preventScroll: true });
    drawerWas.current = drawer;
  }, [drawer]);
  // The tab's title carries how many sessions need the person while the page is open; the shell writes its own.
  const waiting = needsYou(sessions);
  useEffect(() => {
    if (!open || page.embedded) return;
    document.title = withCount(document.title, waiting);
    return () => void (document.title = withCount(document.title, 0));
  }, [open, waiting]);
  const running = !!session && isRunning(session);
  // Chat or CLI: the CLI holds the conversation while the Space says so, or while this page opens it
  const cliMode = !!session && (!!session.cli?.open || cliWant === session.id);
  useEffect(() => {
    if (session && !cliMode) dropCliScreen(session.id);
  }, [session?.id, cliMode]);
  const backToChat = async () => {
    if (!session) return;
    setCliBusy(true);
    try {
      await closeCli(session.id);
    } catch (e) {
      setErr((e as Error).message);
    } finally {
      setCliBusy(false);
      setCliWant(null);
      void reload();
    }
  };
  const rw = useRewindState(session);
  const rewound = (d: RewindDone) => {
    setRewinding(null);
    setPointsOf(null);
    setRwNote(d.exact ? "" : `${t("develop.rw.notExact")}: ${d.differ.slice(0, 5).join(", ")}`);
    rw.reload();
    void reload();
  };
  useEffect(() => setRwNote(""), [session?.id, session?.runId]);
  // The transcript (docs/develop.md#transcript): the history and the running turn as turns.
  const { report, tap } = useSessionReport(session?.id ?? null, session?.runId ?? null, running);
  const run = useDevelopRun(developerBase, session?.runId ?? null, open && running, () => void reload(), tap);
  const transcript = useTranscript(session, useDevelopHistory(session, running), run);
  // A search hit: scroll to its turn once the transcript is drawn.
  useEffect(() => {
    if (!hit || hit.id !== session?.id || !transcript.history) return;
    if (revealMessage(document.querySelector(".develop .develop-col"), hit.seq)) setHit(null);
  }, [hit, session?.id, transcript.history]);

  // Shown: no longer unread.
  useEffect(() => {
    if (open && session?.unread && !document.hidden) void patchSession(session.id, { read: true }).then(reload, () => {});
  }, [open, session?.id, session?.unread]);
  // How the newest turn failed, in its own words.
  useEffect(() => {
    setRunError(null);
    if (session?.state !== "failed" || !session.runId) return;
    let gone = false;
    loadRun(session.runId).then((d) => !gone && setRunError(d.run.error), () => {});
    return () => {
      gone = true;
    };
  }, [session?.id, session?.runId, session?.state]);
  // A queued message goes when the turn it waited for ends, also in a session that is not the open one.
  // One the Space refuses (a budget, a limit) goes back to its queue, words and pictures.
  const refused = useRef(new Map<number, string | null>());
  // On its way: what stays behind in its queue waits for that turn too, which the list does not show yet.
  const going = useRef(new Set<number>());
  const [gone, setGone] = useState(0);
  useEffect(() => {
    for (const s of dueQueues(lone ? [...sessions, lone] : sessions, queues, refused.current)) {
      if (going.current.has(s.id)) continue;
      going.current.add(s.id);
      const queue = queues[s.id]!;
      const { turn, rest } = nextOfQueue(queue);
      setQueues((q) => ({ ...q, [s.id]: rest }));
      void startTurn(s, turn).then(reload, (e: Error) => {
        refused.current.set(s.id, s.runId);
        setQueues((q) => ({ ...q, [s.id]: [...queue.slice(0, queue.length - rest.length), ...(q[s.id] ?? [])] }));
        setErr(s.id === openRef.current ? e.message : `${s.title || t("develop.untitled")}: ${e.message}`);
      }).finally(() => {
        going.current.delete(s.id);
        setGone((n) => n + 1);
      });
    }
  }, [sessions, lone, queues, gone]);
  useEffect(() => setStopping(false), [session?.runId, running]);

  const send = async (turn: Turn): Promise<string | null> => {
    if (!session) return null;
    try {
      if (running && commandOf(turn.message)) setQueues((q) => ({ ...q, [session.id]: [...(q[session.id] ?? []), turn] }));
      else if (running && session.runId) {
        // The turn cannot take words now (it is ending): they go after it.
        if (await steerTurn(session.runId, turn)) setQueues((q) => ({ ...q, [session.id]: [...(q[session.id] ?? []), turn] }));
      } else await startTurn(session, turn);
      await reload();
      return null;
    } catch (e) {
      return e instanceof AnswerLost ? t("chat.mayHave") : (e as Error).message;
    }
  };
  // A question beside the session (docs/develop.md#side-questions), one at a time.
  const [asides, setAsides] = useState<Record<number, Aside | undefined>>({});
  const ask = (question: string) => {
    if (!session) return;
    const id = session.id;
    const before = asides[id];
    if (before?.runId) void stopRunAt(developerBase, before.runId).catch(() => {});
    const aside: Aside = { question, runId: null };
    const told = (patch: Partial<Aside>) => setAsides((all) => (all[id] === aside ? { ...all, [id]: { ...aside, ...patch } } : all));
    setAsides((all) => ({ ...all, [id]: aside }));
    startChat(developerBase, { develop: id, aside: true }, session, { message: question, images: [] }).then((r) => told({ runId: r.runId }), (e: Error) => told({ error: e.message }));
  };
  const act = (p: Promise<unknown>) => p.then(reload, (e: Error) => setErr(e.message));
  const openSession = (id: number) => {
    setOpenId(id);
    setDrawer(false);
  };
  const removeOne = async (p: ProjectView) => {
    const ok = await confirm.ask({ title: t("develop.removeProject"), body: t("develop.removeAsk", { name: p.name, n: p.sessions }), confirmLabel: t("develop.removeProject"), danger: true });
    if (!ok) return;
    if (session?.projectId === p.id) setOpenId(null);
    void act(removeProject(p.id));
  };

  const where = session ? whereOf(session) : null;
  const phone = () => (body.current?.clientWidth ?? window.innerWidth) <= 700;
  const hideSide = (hidden: boolean) => {
    setSideHidden(hidden);
    stored.set(SIDE_HIDDEN_KEY, hidden ? "1" : "0");
  };
  const keepSide = (w: number) => {
    setSideWidth(w);
    stored.set(SIDE_WIDTH_KEY, String(w));
  };
  // The sidebar's right edge drags its width; a double click puts it back; ← → nudge it.
  const dragSide = (e: React.PointerEvent<HTMLDivElement>) => {
    e.preventDefault();
    const startX = e.clientX, z = pageZoom();
    const startW = sideWidth;
    const page = body.current?.clientWidth;
    const el = e.currentTarget;
    el.setPointerCapture(e.pointerId);
    const move = (m: PointerEvent) => setSideWidth(clampSide(startW + (m.clientX - startX) / z, page));
    const up = (m: PointerEvent) => {
      el.removeEventListener("pointermove", move);
      el.removeEventListener("pointerup", up);
      keepSide(clampSide(startW + (m.clientX - startX) / z, page));
    };
    el.addEventListener("pointermove", move);
    el.addEventListener("pointerup", up);
  };
  const nudgeSide = (e: React.KeyboardEvent) => {
    if (e.key !== "ArrowLeft" && e.key !== "ArrowRight") return;
    e.preventDefault();
    keepSide(clampSide(sideWidth + (e.key === "ArrowRight" ? 24 : -24), body.current?.clientWidth));
  };
  const order = projects ? sidebarOrder(sidebarGroups(projects, sessions, archived, sort)) : [];
  const goTo = (id: number | null) => id !== null && openSession(id);
  const newSession = (p: ProjectView | null, where?: Where) => {
    if (!p) return;
    setMakingWhere(where);
    setMaking(p);
  };
  // The page's keys while it shows (docs/develop.md#keys); a dialog over it keeps its own.
  const keys = useRef((_e: KeyboardEvent) => {});
  keys.current = (e) => {
    if (picking || making || help || palette || rewinding || pointsOf !== null || keyIsElsewhere(page, body.current, e.target)) return;
    if (document.querySelector(".develop .dialog, .overlay .dialog")) return;
    const k = developKey(e, typing(e.target));
    if (!k) return;
    e.preventDefault();
    e.stopPropagation();
    if (k.kind === "search") setPalette(true);
    else if (k.kind === "new") newSession(start);
    else if (k.kind === "needs") goTo(nextNeedsYou(order, openId));
    else if (k.kind === "move") goTo(neighbourSession(order, openId, k.by));
    else if (k.kind === "jump") goTo(order[k.index]?.id ?? null);
    else if (k.kind === "side") phone() ? setDrawer(!drawer) : hideSide(!sideHidden);
    else if (k.kind === "panels") session && setPanels(!panels);
    else if (k.kind === "help") setHelp(true);
  };
  useEffect(() => {
    if (!open) return;
    const onKey = (e: KeyboardEvent) => keys.current(e);
    document.addEventListener("keydown", onKey, true);
    return () => document.removeEventListener("keydown", onKey, true);
  }, [open]);
  return (
    <Window open={open} onClose={onClose} keepMounted size="xl" head="none" className="develop" surfaceRef={win} title={t("develop.title")} onEscape={() => (palette ? (setPalette(false), true) : help ? (setHelp(false), true) : drawer ? (setDrawer(false), true) : false)}>
      <div ref={body} className={`develop-body${drawer ? " drawer" : ""}${panels && session ? " has-panels" : ""}${sideHidden ? " side-hidden" : ""}${wide && panels && session ? " panels-wide" : ""}`} style={{ "--develop-side-w": `${sideWidth}px` } as React.CSSProperties}>
        <DevelopSidebar
          projects={projects}
          sessions={sessions}
          openId={openId}
          archived={archived}
          onArchived={setArchived}
          onOpen={openSession}
          onPatch={(id, patch) => void act(patchSession(id, patch))}
          onProject={(id, patch) => void act(patchProject(id, patch))}
          onRemoveProject={(p) => void removeOne(p)}
          onNewSession={(p) => newSession(p)}
          onAddProject={() => setPicking(true)}
          limits={limits}
          onOpenAt={(id, seq) => (openSession(id), setHit(seq === null ? null : { id, seq }))}
          onRestorePoints={(id) => (openSession(id), setPointsOf(id))}
          start={start}
          onStart={pickStart}
          models={developer?.modelOptions ?? []}
          defaultRuntime={developer?.runtime ?? ""}
          onHide={() => hideSide(true)}
          sort={sort}
          onSort={(v) => (setSort(v), stored.set(SORT_KEY, v))}
          resizer={<div className="ds-resize" role="separator" aria-orientation="vertical" aria-label={t("develop.sideResize")} aria-valuenow={sideWidth} aria-valuemin={SIDE_WIDTH.min} aria-valuemax={SIDE_WIDTH.max} tabIndex={0} onPointerDown={dragSide} onDoubleClick={() => keepSide(SIDE_WIDTH.initial)} onKeyDown={nudgeSide} />}
        />
        {drawer && <button type="button" className="develop-scrim" aria-label={t("develop.closeDrawer")} onClick={() => setDrawer(false)} />}
        <main className={`develop-main${cliMode ? " cli-mode" : ""}`} inert={drawer || undefined}>
          <header className={`develop-head${session ? "" : " no-session"}`}>
            <IconButton icon="history" label={t("develop.sessions")} className="develop-drawer-btn" onClick={() => setDrawer(true)} />
            {sideHidden && <IconButton icon="side" label={t("develop.sideShow")} className="develop-side-show" onClick={() => hideSide(false)} />}
            {/* The centre's tabs (Orca's tab row): the conversation with its state and title, the terminal, the preview, Split */}
            {session && <CentreStrip session={session} centre={centre} onPick={(x) => updateCentre((c) => pickTab(c, x))} onOpen={(x) => updateCentre((c) => showTab(c, x))} onClose={(x) => updateCentre((c) => closeTab(c, x))} onSplit={() => updateCentre(toggleSplit)} />}
            <div className="develop-head-title">
              {/* The page's name in the shell on a phone, whose side column has it but is shut. */}
              {!session && page.icon && <span className="develop-head-name">{page.icon}{t("develop.title")}</span>}
              {/* The session's title: the heading, shown on a phone, where the strip says Session */}
              {session && (
                <h1 className="develop-head-tab" title={session.title || t("develop.untitled")}>
                  <StatusGlyph kind={STATE_GLYPH[session.state]} label={t(STATE_KEYS[session.state])} still />
                  <span>{session.title || t("develop.untitled")}</span>
                </h1>
              )}
              {session && (
                <span className="develop-head-sub" title={session.cwd}>
                  {session.projectName}
                  {where?.kind === "branch" ? <span className="develop-branch"><Glyph name="branch" size={11} /> {where.branch}</span> : <span className="develop-branch">{t("develop.checkout")}</span>}
                  {session.archived && <span className="develop-tag">{t("develop.archivedTag")}</span>}
                </span>
              )}
            </div>
            {session && <CliSwitch session={session} mode={cliMode ? "cli" : "chat"} running={running} busy={cliBusy} onCli={() => setCliWant(session.id)} onChat={() => void backToChat()} />}
            {session && <IconButton icon="rail" label={t(panels ? "develop.panelsClose" : "develop.panelsOpen")} pressed={panels} className="develop-panels-btn" onClick={() => setPanels(!panels)} />}
          </header>
          {err && <p className="develop-err develop-top-err" role="alert">{err}</p>}
          {session ? (
            <CentrePanes
              centre={centre}
              split={splitAt}
              onSplitSize={(f) => (setSplitAt(f), stored.set(SPLIT_KEY, String(f)))}
              onFocus={(x) => updateCentre((c) => (paneOf(c, x) && c.focus !== paneOf(c, x) ? { ...c, focus: paneOf(c, x)! } : c))}
              props={{ session, facts: null, request: panelRequest, api: panelsApi, onSend: (message) => send({ message, images: [] }), reloadFacts: () => {} }}
              chat={
            <div className="develop-chat">
              <SessionNotice session={session} onRecreate={() => recreateWorktree(session.id).then(reload)} onArchive={() => void act(patchSession(session.id, { archived: true }))} />
              <DevelopConversation
                session={session}
                transcript={transcript}
                runError={runError}
                onAnswer={(rid, decision, answers, scope) => (session.runId ? postAnswer(developerBase, session.runId, rid, decision, answers, scope).then((e) => (e === null ? null : t("chat.approval.failed", { error: e }))) : Promise.resolve(null))}
                onStop={() => session.runId && (setStopping(true), void stopRunAt(developerBase, session.runId).catch((e: Error) => (setStopping(false), setErr(e.message))))}
                stopping={stopping}
                // Rewind: a turn's snapshot is the one the transcript route placed on its message (by time, per session);
                // the running turn is the newest snapshot; a turn without one (before snapshots, a fork's copied history) shows the uncommitted changes.
                onReview={(turnId) => {
                  const snap = transcript.history?.find((x) => x.id === turnId)?.snapshot;
                  if (turnId === "turn:live" || snap !== undefined) panelsApi.openChanges("turn", snap);
                  else panelsApi.openChanges("uncommitted");
                }}
                rewinds={rw.state?.rewinds}
                missed={rw.state?.missed}
                {...(running || session.missing ? {} : { onRewind: setRewinding })}
                onOpenFile={(path, line) => panelsApi.openFile(sessionPath(session.cwd, path), line)}
                onFork={() => void forkSession(session.id).then((d) => (openSession(d.session.id), reload()), (e: Error) => setErr(e.message))}
                cliStretches={session.cli?.stretches}
              />
              {/* chat or CLI: the CLI's screen in the conversation's place (a sheet on a phone), a bar in the box's */}
              {cliMode && <CliPane session={session} start={cliWant === session.id} onEnded={() => (setCliWant((w) => (w === session.id ? null : w)), void reload())} />}
              {cliMode ? (
                <CliBar onBack={() => void backToChat()} busy={cliBusy} />
              ) : session.archived && !running ? (
                <ArchivedBar onUnarchive={() => patchSession(session.id, { archived: false }).then(reload)} />
              ) : (
                <>
              {/* Develop transcript: what waits for the person, and the pinned to-do list, above the box. */}
              <DevelopWaitingStrip live={transcript.live} />
              {/* Rewind: Undo while no turn started since the last rewind. */}
              {rw.state?.open && !running && (
                <RewindStrip
                  record={rw.state.open}
                  busy={undoing}
                  onUndo={() => {
                    setUndoing(true);
                    void undoRewind(session.id).then((d) => (setUndoing(false), rewound(d), setRwNote(d.exact ? t("develop.rw.undid") : `${t("develop.rw.notExact")}: ${d.differ.slice(0, 5).join(", ")}`)), (e: Error) => (setUndoing(false), setErr(e.message)));
                  }}
                />
              )}
              {rwNote && <p className="develop-rw-done" role="status">{rwNote}</p>}
              <DevelopTodoBar items={latestTodos([...(transcript.history ?? []), ...(transcript.live ? [transcript.live] : [])])} running={!!transcript.live} />
              {asides[session.id] && <SideQuestion key={asides[session.id]!.question} aside={asides[session.id]!} base={developerBase} onClose={() => setAsides((all) => ({ ...all, [session.id]: undefined }))} />}
              <DevelopComposer
                session={session}
                report={report}
                models={developer?.modelOptions ?? []}
                defaultModel={developer?.runtime ?? ""}
                onSend={send}
                onQueue={(turn) => setQueues((q) => ({ ...q, [session.id]: [...(q[session.id] ?? []), turn] }))}
                onStop={() => session.runId && (setStopping(true), void stopRunAt(developerBase, session.runId).catch((e: Error) => (setStopping(false), setErr(e.message))))}
                stopping={stopping}
                onSettings={(patch) => void act(patchSession(session.id, patch))}
                // Composer: the queue edited in place, ↑ history, /new
                queue={queues[session.id] ?? []}
                onQueueChange={(next) => setQueues((all) => ({ ...all, [session.id]: typeof next === "function" ? next(all[session.id] ?? []) : next }))}
                prompts={(transcript.history ?? []).flatMap((turn) => (turn.person ? [turn.person] : []))}
                usage={session.usage ? { costUsd: session.usage.costUsd ?? undefined, estimated: !!session.usage.estimated, contextTokens: session.usage.contextTokens ?? undefined, contextWindow: session.usage.contextWindow ?? undefined } : undefined}
                onAside={ask}
                onNewSession={() => newSession(projects?.find((x) => x.id === session.projectId) ?? null)}
              />
                </>
              )}
            </div>
              }
            />
          ) : (
            <div className="develop-empty">
              <EmptyState title={t(projects?.length ? "develop.pick" : "develop.welcome")} hint={t(projects?.length ? "develop.pickHint" : "develop.welcomeHint")} action={projects?.length ? undefined : { label: t("develop.addProject"), onClick: () => setPicking(true) }} />
              {projects && <NewSessionStart projects={projects} start={start} onPick={pickStart} onNew={(p) => newSession(p)} onNewWorktree={(p) => newSession(p, "worktree")} />}
            </div>
          )}
        </main>
        {/* No session open: no panels, as Orca shows none before a worktree is picked */}
        {panels && session && <DevelopPanels session={session} tab={tab} onTab={setTab} onClose={() => setPanels(false)} request={panelRequest} api={panelsApi} onSend={(message) => send({ message, images: [] })} wide={wide} onWide={setWide} />}
      </div>
      {projects && <StatusBar sessions={sessions} limits={limits} onNeeds={() => goTo(nextNeedsYou(order, openId))} onKeys={() => setHelp(true)} />}
      {palette && projects && <DevelopPalette sessions={sessions} projects={projects} start={start} onClose={() => setPalette(false)} onOpen={(id, seq) => (openSession(id), setHit(seq === null ? null : { id, seq }))} onNew={(p) => newSession(p)} />}
      {help && <ShortcutSheet rows={KEYS} note={null} onClose={() => setHelp(false)} />}
      {picking && <DirectoryPicker onCancel={() => setPicking(false)} onAdded={(p) => (setPicking(false), newSession(p), void reload())} />}
      {making && <NewSession key={`${making.id}:${makingWhere ?? ""}`} where={makingWhere} project={making} models={developer?.modelOptions ?? []} defaultModel={developer?.runtime ?? ""} standIn={developer?.standIn} runtimes={runtimes} onCancel={() => setMaking(null)} onMade={(id) => (setMaking(null), pickStart(making.id), openSession(id), void reload())} />}
      <StatusAnnouncer sessions={projects ? sessions : null} openId={openId} />
      {confirm.dialog}
      {session && rewinding && <RewindDialog session={session} turn={rewinding} onClose={() => setRewinding(null)} onDone={rewound} />}
      {session && pointsOf === session.id && <RestorePoints session={session} onClose={() => setPointsOf(null)} onDone={rewound} />}
    </Window>
  );
}
