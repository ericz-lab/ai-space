import { useEffect, useRef, useState } from "react";
import { type AgentInfo, getJson } from "./api.ts";
import { Glyph } from "./ChatToolRow.tsx";
import { DEVELOPER, type LimitView, type ProjectView, recreateWorktree, watchUrl, type SessionView, type Turn, closeCli, developerBase, forkSession, loadDevelop, loadRun, patchProject, patchSession, removeProject, startTurn, steerTurn } from "./develop-api.ts";
import { CliBar, CliPane, CliSwitch, dropCliScreen } from "./develop-panels/Cli.tsx";
import { isRunning, sessionPath, whereOf } from "./develop-rules.ts";
import DevelopComposer from "./DevelopComposer.tsx";
import DevelopConversation from "./DevelopConversation.tsx";
import DevelopPanels, { type PanelTab, usePanelsApi } from "./DevelopPanels.tsx";
import DevelopSidebar, { DirectoryPicker, NewSession, NewSessionStart } from "./DevelopSidebar.tsx";
import { stored } from "./storage.ts";
import { LAST_PROJECT_KEY, LAST_SESSION_KEY, reopenSession, startProject, storedId } from "./develop-new-session.ts";
import { useLang } from "./i18n.ts";
import { needsYou, withCount } from "./develop-status.ts";
import { SessionNotice, revealMessage } from "./DevelopStatus.tsx";
// develop/fix-ui: an archived session open in the middle, the page's live region, the new-session dialog's runtimes
import { ArchivedBar, StatusAnnouncer } from "./DevelopStatus.tsx";
import { type RuntimeFeatures, loadSession } from "./develop-api.ts";
import { watchWhileVisible } from "./watch-stream.ts";
import { DevelopWaitingStrip } from "./develop-transcript/ApprovalCard.tsx";
import { useDevelopHistory, useDevelopRun, useTranscript } from "./develop-transcript/live.ts";
import { DevelopTodoBar } from "./develop-transcript/TodoTool.tsx";
import { postAnswer, stopRunAt } from "./run-follow.ts";
import { EmptyState } from "./States.tsx";
// C1 rewind (docs/develop.md#checkpoints-and-rewind)
import type { DevTurn } from "./develop-turns.ts";
import { RestorePoints, RewindDialog, RewindStrip, useRewindState } from "./DevelopRewind.tsx";
import { undoRewind, type RewindDone } from "./develop-rewind-api.ts";
import { IconButton, Window, useConfirm } from "./Window.tsx";

/**
 * The Develop page (docs/develop.md#the-page): projects and their sessions on the left, the open
 * session's conversation and message box in the centre, its panels (changes, files, terminal, pull
 * request) on the right. The page holds what is open and the queued messages; the regions are their
 * own files. A turn names its session (`develop`) and the Space takes the directory from it.
 */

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
  const [runError, setRunError] = useState<string | null>(null);
  const [queues, setQueues] = useState<Record<number, Turn[]>>({});
  const [stopping, setStopping] = useState(false);
  const [developer, setDeveloper] = useState<AgentInfo | null>(null);
  // usage and status: the limit windows, and a search hit to scroll to once its transcript is in
  const [limits, setLimits] = useState<LimitView[]>([]);
  const [hit, setHit] = useState<{ id: number; seq: number } | null>(null);
  // chat or CLI (docs/develop.md#chat-or-cli): the session this page switched to its CLI, and Back to chat under way
  const [cliWant, setCliWant] = useState<number | null>(null);
  const [cliBusy, setCliBusy] = useState(false);
  const confirm = useConfirm();
  // C1 rewind: the dialog of a message, Restore points of a session, the strip's Undo, what the last one did
  const [rewinding, setRewinding] = useState<DevTurn | null>(null);
  const [pointsOf, setPointsOf] = useState<number | null>(null);
  const [undoing, setUndoing] = useState(false);
  const [rwNote, setRwNote] = useState("");
  // develop/fix-ui: what each runtime's chat can do (the new-session dialog), and the open session when the list leaves it out (archived)
  const [runtimes, setRuntimes] = useState<Record<string, RuntimeFeatures> | undefined>(undefined);
  const [lone, setLone] = useState<SessionView | null>(null);
  const loads = useRef(0);
  // Kept in this browser (docs/develop.md#the-page): the project New session starts in, and the session open last, reopened once.
  const [startId, setStartId] = useState<number | null>(() => storedId(stored.get(LAST_PROJECT_KEY)));
  const reopened = useRef(false);
  // --- B3 panels: what the other regions may ask of the panels (openChanges, openFile, runInTerminal; DevelopPanels.tsx `PanelsApi`).
  const { api: panelsApi, request: panelRequest } = usePanelsApi((next) => {
    setPanels(true);
    setTab(next);
  });
  // --- end B3 panels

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

  // develop/fix-ui: a session the list leaves out (archived while "Show archived" is off) stays open, read on its own.
  useEffect(() => {
    if (openId === null || !projects || sessions.some((s) => s.id === openId)) return void setLone(null);
    let gone = false;
    loadSession(openId).then((d) => !gone && setLone(d.session), () => !gone && setLone(null));
    return () => {
      gone = true;
    };
  }, [openId, sessions, projects]);
  const session = sessions.find((s) => s.id === openId) ?? (lone?.id === openId ? lone : null);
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
  // develop/fix-ui: the phone's drawer takes the focus while open (the page behind it is inert) and gives it back to its button.
  const body = useRef<HTMLDivElement>(null);
  const drawerWas = useRef(false);
  useEffect(() => {
    const side = body.current?.querySelector<HTMLElement>(".develop-side");
    // The panels stay mounted (a terminal lives in them): inert, not removed.
    body.current?.querySelector(".develop-panels")?.toggleAttribute("inert", drawer);
    if (drawer) side?.querySelector<HTMLElement>("button, input, select")?.focus({ preventScroll: true });
    else if (drawerWas.current) body.current?.querySelector<HTMLElement>(".develop-drawer-btn")?.focus({ preventScroll: true });
    drawerWas.current = drawer;
  }, [drawer]);
  // The tab's title carries how many sessions need the person while the page is open.
  const waiting = needsYou(sessions);
  useEffect(() => {
    if (!open) return;
    document.title = withCount(document.title, waiting);
    return () => void (document.title = withCount(document.title, 0));
  }, [open, waiting]);
  const running = !!session && isRunning(session);
  // ---- chat or CLI: the CLI holds the conversation while the Space says so, or while this page opens it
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
  // ---- end chat or CLI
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
  const run = useDevelopRun(developerBase, session?.runId ?? null, open && running, () => void reload());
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
    loadRun(session.runId).then((d) => setRunError(d.run.error), () => {});
  }, [session?.id, session?.runId, session?.state]);
  // A queued message goes when the turn it waited for ends.
  useEffect(() => {
    if (!session || running || session.missing || session.cli?.open) return;
    const queue = queues[session.id];
    if (!queue?.length) return;
    setQueues((q) => ({ ...q, [session.id]: [] }));
    const turn = { message: queue.map((x) => x.message).filter(Boolean).join("\n\n"), images: queue.flatMap((x) => x.images).slice(0, 4) };
    void startTurn(session, turn).then(reload, (e: Error) => setErr(e.message));
  }, [session?.id, running, session?.cli?.open]);
  useEffect(() => setStopping(false), [session?.runId, running]);

  const send = async (turn: Turn): Promise<string | null> => {
    if (!session) return null;
    try {
      if (running && session.runId) {
        try {
          await steerTurn(session.runId, turn);
        } catch {
          // The turn cannot take words now (it is ending): they go after it.
          setQueues((q) => ({ ...q, [session.id]: [...(q[session.id] ?? []), turn] }));
        }
      } else await startTurn(session, turn);
      await reload();
      return null;
    } catch (e) {
      return (e as Error).message;
    }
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
  return (
    <Window open={open} onClose={onClose} keepMounted size="xl" head="none" className="develop" title={t("develop.title")} onEscape={() => (drawer ? (setDrawer(false), true) : false)}>
      <div ref={body} className={`develop-body${drawer ? " drawer" : ""}${panels ? " has-panels" : ""}`}>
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
          onNewSession={setMaking}
          onAddProject={() => setPicking(true)}
          limits={limits}
          onOpenAt={(id, seq) => (openSession(id), setHit(seq === null ? null : { id, seq }))}
          onRestorePoints={(id) => (openSession(id), setPointsOf(id))}
          start={start}
          onStart={pickStart}
        />
        {drawer && <button type="button" className="develop-scrim" aria-label={t("develop.closeDrawer")} onClick={() => setDrawer(false)} />}
        <main className={`develop-main${cliMode ? " cli-mode" : ""}`} inert={drawer || undefined}>
          <header className="develop-head">
            <IconButton icon="history" label={t("develop.sessions")} className="develop-drawer-btn" onClick={() => setDrawer(true)} />
            <div className="develop-head-title">
              {session && <h1>{session.title || t("develop.untitled")}</h1>}
              {session && (
                <span className="develop-head-sub" title={session.cwd}>
                  {session.projectName}
                  {where?.kind === "branch" ? <span className="develop-branch"><Glyph name="branch" size={11} /> {where.branch}</span> : <span className="develop-branch">{t("develop.checkout")}</span>}
                  {session.archived && <span className="develop-tag">{t("develop.archivedTag")}</span>}
                </span>
              )}
            </div>
            {session && <CliSwitch session={session} mode={cliMode ? "cli" : "chat"} running={running} busy={cliBusy} onCli={() => setCliWant(session.id)} onChat={() => void backToChat()} />}
            <IconButton icon="rail" label={t(panels ? "develop.panelsClose" : "develop.panelsOpen")} pressed={panels} className="develop-panels-btn" onClick={() => setPanels(!panels)} />
          </header>
          {err && <p className="develop-err develop-top-err" role="alert">{err}</p>}
          {session ? (
            <>
              <SessionNotice session={session} onRecreate={() => recreateWorktree(session.id).then(reload)} onArchive={() => void act(patchSession(session.id, { archived: true }))} />
              <DevelopConversation
                session={session}
                transcript={transcript}
                runError={runError}
                queued={[] /* composer (part B2): the queue shows, editable, above the box */}
                onAnswer={(rid, decision, answers, scope) => (session.runId ? postAnswer(developerBase, session.runId, rid, decision, answers, scope).then((e) => (e === null ? null : t("chat.approval.failed", { error: e }))) : Promise.resolve(null))}
                onStop={() => session.runId && (setStopping(true), void stopRunAt(developerBase, session.runId).catch((e: Error) => (setStopping(false), setErr(e.message))))}
                stopping={stopping}
                // C1 rewind: a turn's snapshot is the one the transcript route placed on its message (by time, per session);
                // the running turn is the newest snapshot; a turn without one (before snapshots, a fork's copied history) shows the uncommitted changes.
                onReview={(turnId) => {
                  const snap = transcript.history?.find((x) => x.id === turnId)?.snapshot;
                  if (turnId === "turn:live" || snap !== undefined) panelsApi.openChanges("turn", snap);
                  else panelsApi.openChanges("uncommitted");
                }}
                rewinds={rw.state?.rewinds}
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
              {/* C1 rewind: Undo while no turn started since the last rewind. */}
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
              <DevelopTodoBar turns={[...(transcript.history ?? []), ...(transcript.live ? [transcript.live] : [])]} running={!!transcript.live} />
              <DevelopComposer
                session={session}
                models={developer?.modelOptions ?? []}
                defaultModel={developer?.runtime ?? ""}
                onSend={send}
                onQueue={(turn) => setQueues((q) => ({ ...q, [session.id]: [...(q[session.id] ?? []), turn] }))}
                onStop={() => session.runId && (setStopping(true), void stopRunAt(developerBase, session.runId).catch((e: Error) => (setStopping(false), setErr(e.message))))}
                stopping={stopping}
                onSettings={(patch) => void act(patchSession(session.id, patch))}
                // ---- composer (part B2): the queue edited in place, ↑ history, /new ----
                queue={queues[session.id] ?? []}
                onQueueChange={(q) => setQueues((all) => ({ ...all, [session.id]: q }))}
                prompts={(transcript.history ?? []).flatMap((turn) => (turn.person ? [turn.person] : []))}
                usage={session.usage ? { costUsd: session.usage.costUsd ?? undefined, contextTokens: session.usage.contextTokens ?? undefined, contextWindow: session.usage.contextWindow ?? undefined } : undefined}
                onNewSession={() => {
                  const p = projects?.find((x) => x.id === session.projectId);
                  if (p) setMaking(p);
                }}
                // ---- end composer ----
              />
                </>
              )}
            </>
          ) : (
            <div className="develop-empty">
              <EmptyState title={t(projects?.length ? "develop.pick" : "develop.welcome")} hint={t(projects?.length ? "develop.pickHint" : "develop.welcomeHint")} action={projects?.length ? undefined : { label: t("develop.addProject"), onClick: () => setPicking(true) }} />
              {projects && <NewSessionStart projects={projects} start={start} onPick={pickStart} onNew={setMaking} />}
            </div>
          )}
        </main>
        {panels && <DevelopPanels session={session} tab={tab} onTab={setTab} onClose={() => setPanels(false)} request={panelRequest} api={panelsApi} onSend={(message) => send({ message, images: [] })} />}
      </div>
      {picking && <DirectoryPicker onCancel={() => setPicking(false)} onAdded={(p) => (setPicking(false), setMaking(p), void reload())} />}
      {making && <NewSession project={making} models={developer?.modelOptions ?? []} defaultModel={developer?.runtime ?? ""} runtimes={runtimes} onCancel={() => setMaking(null)} onMade={(s) => (setMaking(null), pickStart(s.projectId), openSession(s.id), void reload())} />}
      <StatusAnnouncer sessions={projects ? sessions : null} openId={openId} />
      {confirm.dialog}
      {session && rewinding && <RewindDialog session={session} turn={rewinding} onClose={() => setRewinding(null)} onDone={rewound} />}
      {session && pointsOf === session.id && <RestorePoints session={session} onClose={() => setPointsOf(null)} onDone={rewound} />}
    </Window>
  );
}
