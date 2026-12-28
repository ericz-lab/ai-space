import { useCallback, useEffect, useMemo, useState } from "react";
import { array, decodeValue, lenient, nullable, number, object, oneOf, optional, string } from "../../space/decode.ts";
import type { RunSource } from "../../space/agents/run-source.ts";
import type { ConversationView } from "../../space/conversations/types.ts";
import { type Level, LEVELS, narrower } from "../../space/permissions/types.ts";
import { type AgentInfo, type ChatSession, getJson } from "../api.ts";
import type { ChatJob } from "../chat-steps.ts";
import { DEVELOPER, type HistoryMessage, type SessionView, loadDevelopTranscript, loadRun, loadSession, loadTranscript } from "../develop/develop-api.ts";
import { useSessionReport } from "../develop/composer/session-report.ts";
import { type DevTurn, buildTurns, messagesToEvents, turnsBeforeRun } from "../develop/develop-turns.ts";
import { type DevelopRun, useDevelopRun } from "../develop/transcript/live.ts";
import { agentPath } from "../run-follow.ts";
import { watchWhileVisible } from "../watch-stream.ts";
import { type Reach, childLevel, delegated, runOf, sawEnd, sawSid, sidIn, useKnown } from "./talk-state.ts";
import { splitAtRuns, withEnded, withJobs } from "./talk-turns.ts";

/** What a conversation on screen reads (docs/unified-shell.md#the-shell): its history, its running turn, its settings. */

/** A Develop session behind a conversation: its directory, settings and marks; null for any other, and until it is read. */
export function useDevelopSession(view: ConversationView): { session: SessionView | null; error: string; reload: () => void; put: (s: SessionView) => void } {
  const id = view.source === "develop" && !view.machine ? view.ref : null;
  const [held, setHeld] = useState<{ session: SessionView | null; error: string }>({ session: null, error: "" });
  const reload = useCallback(() => {
    if (id !== null) loadSession(id).then((d) => setHeld({ session: d.session, error: "" }), (e: Error) => setHeld((h) => ({ ...h, error: e.message })));
  }, [id]);
  useEffect(() => {
    setHeld({ session: null, error: "" });
  }, [id]);
  useEffect(reload, [reload, view.state, view.lastActiveAt, view.sid]);
  const put = useCallback((session: SessionView) => setHeld({ session, error: "" }), []);
  return { session: held.session?.id === id ? held.session : null, error: held.error, reload, put };
}

type History = { turns: DevTurn[]; /** As the route gave them, to find a search hit's message. */ messages: HistoryMessage[]; /** Only the words are left of it. */ kept: boolean };

async function readHistory(c: Reach, sid: string): Promise<History> {
  // Claude Code's own lines carry the full inputs; every other transcript comes from the agent's route.
  const own = c.source === "develop" && c.ref !== null && !c.machine ? await loadDevelopTranscript(c.ref).catch(() => null) : null;
  if (own?.events) return { turns: buildTurns(own.events), messages: [], kept: false };
  const { messages, archivedText } = await loadTranscript(sid, c.base);
  return { turns: buildTurns(messagesToEvents(messages, own?.marks, own?.cutAfter)), messages, kept: !!archivedText };
}

/** The transcript, read again when `mark` changes; what is shown stays until the new one is here. */
function useHistory(c: Reach, sid: string | null, mark: string): { history: History | null; error: string } {
  const [held, setHeld] = useState<{ key: string; history: History | null; error: string }>({ key: "", history: null, error: "" });
  useEffect(() => {
    if (!sid) return;
    let gone = false;
    readHistory(c, sid).then(
      (history) => !gone && setHeld({ key: c.key, history, error: "" }),
      (e: Error) => !gone && setHeld((h) => ({ key: c.key, history: h.key === c.key ? h.history : null, error: e.message })),
    );
    return () => {
      gone = true;
    };
  }, [c.key, c.base, sid, mark]);
  return held.key === c.key ? held : { history: null, error: "" };
}

/** A run that failed, with what was asked and on whose account it ran. */
export type FailedRun = { id: string; error: string; message: string; startedAt: number; source?: RunSource };

export type Live = {
  /** Every turn before the running one; null while they are read. */
  history: DevTurn[] | null;
  messages: HistoryMessage[];
  live: DevTurn | null;
  running: boolean;
  runId: string | null;
  /** The stream dropped and is being had again, or was lost. */
  link: "ok" | "retrying" | "lost";
  /** Have a lost stream again. */
  again: () => void;
  /** Its runtime no longer has it: the words may be read, not gone on with. */
  kept: boolean;
  /** Why there is no transcript. */
  error: string;
  /** The newest run where it failed: a transcript may not tell it. */
  failure: FailedRun | null;
  report: ReturnType<typeof useSessionReport>["report"];
};

/** A conversation's turns, kept current: its transcript, the turns seen here to their end, and the one that runs. */
export function useTalk(view: ConversationView, c: Reach, jobs: ChatJob[], onChange: () => void): Live {
  const k = useKnown(view.id);
  const { runId, running } = runOf(view, k);
  const sid = c.sid ?? c.forkOf;
  // Read when it opens, and again when a turn ended or one began elsewhere.
  const { history, error } = useHistory(c, sid, `${running ? runId : `${k.over.size}:${view.lastActiveAt}`}`);
  const { report, tap: reportTap } = useSessionReport(view.source === "develop" && view.ref !== null ? view.ref : view.id, runId, running, c.base);
  const tap = useMemo(() => ({
    event: (ev: Record<string, unknown>) => {
      const named = sidIn(ev);
      if (named) sawSid(view.id, named);
      reportTap.event(ev);
    },
    whole: reportTap.whole,
  }), [view.id, reportTap]);
  const run: DevelopRun = useDevelopRun(c.base, runId, running, onChange, tap, true);
  useEffect(() => {
    if (run.over) sawEnd(view.id, run.over, run.ended);
  }, [run.over]);
  // A lost run the list says is over: nobody here saw its end, and the transcript tells it.
  useEffect(() => {
    if (run.error && runId && runId === view.runId && view.state !== "working" && view.state !== "needs-you") sawEnd(view.id, runId, null);
  }, [run.error, runId, view.runId, view.state]);
  const [failure, setFailure] = useState<FailedRun | null>(null);
  useEffect(() => {
    setFailure(null);
    if (view.state !== "failed" || !view.runId || running) return;
    let gone = false;
    loadRun(view.runId, c.base).then((d) => !gone && setFailure({ id: d.run.id, error: d.run.error ?? "", message: d.run.message, startedAt: d.run.startedAt, source: d.run.source }), () => {});
    return () => {
      gone = true;
    };
  }, [view.id, view.runId, view.state, running]);
  const turns = useMemo(() => {
    if (!history && sid && !error) return k.ended.length ? k.ended : null;
    const own = splitAtRuns(history?.turns ?? [], [...k.ended.map((e) => e.person ?? ""), run.message ?? ""]);
    return withEnded(own, k.ended).map((x) => withJobs(x, jobs));
  }, [history, k.ended, sid, error, jobs, run.message]);
  const live = run.live ? run.turn : null;
  const before = useMemo(() => (turns && run.live ? turnsBeforeRun(turns, run.message) : turns), [turns, run.live, run.message]);
  return { history: before, messages: history?.messages ?? [], live, running, runId, link: run.retrying ? "retrying" : run.error ? "lost" : "ok", again: run.again, kept: !!history?.kept, error: history ? "" : error, failure, report };
}

/** A child's running turn, followed only while it waits for the person: its questions are answered in the parent. */
export function useAsking(view: ConversationView | undefined): DevelopRun {
  const base = view ? agentPath(view.agent, view.machine) : null;
  return useDevelopRun(base, view?.runId ?? null, view?.state === "needs-you");
}

// ------------------------------------------------------------------ settings

const resolved = object({ resolved: object({ level: oneOf(LEVELS) }) });
/** The level the Space sets for this place; "Ask first" where it does not say (docs/unified-shell.md#permissions). */
export function useLevel(agent: string, project: number | null, machine: string | null): Level {
  const [level, setLevel] = useState<Level>("ask");
  useEffect(() => {
    setLevel("ask");
    // A peer decides for its own agents; what this Space sets says nothing of them.
    if (machine) return;
    let gone = false;
    const q = new URLSearchParams({ agent, ...(project !== null ? { project: String(project) } : {}) });
    getJson<unknown>(`/api/permissions/resolve?${q}`).then((raw) => !gone && setLevel(decodeValue(raw, resolved, "GET /api/permissions/resolve").resolved.level), () => {});
    return () => {
      gone = true;
    };
  }, [agent, project, machine]);
  return level;
}

/** The level a conversation's next message begins with: a child's is the one it was started with, which writing to it must not raise. */
export function useTalkLevel(view: ConversationView, project: number | null, parent: ConversationView | undefined): Level {
  const space = useLevel(view.agent, project, view.machine);
  const child = view.parentId !== null && !view.machine;
  const [own, setOwn] = useState<Level | null>(null);
  useEffect(() => {
    setOwn(null);
    if (!child) return;
    let gone = false;
    const path = `/api/delegations${parent?.sid ? `?session=${encodeURIComponent(parent.sid)}` : ""}`;
    getJson<unknown>(path).then((raw) => !gone && setOwn(childLevel(decodeValue(raw, delegated, path).delegations, view)), () => {});
    return () => {
      gone = true;
    };
  }, [child, parent?.sid, view.id, view.sid, view.runId]);
  return child ? (own ?? narrower("ask", space)) : space;
}

// ------------------------------------------------------------------ background work

const job = object({ id: string, kind: oneOf(["bash", "monitor", "agent", "other"]), description: string, status: oneOf(["running", "completed", "failed", "stopped"]), startedAt: number, endedAt: nullable(number), toolUseId: optional(string), summary: optional(string) });
const jobNews = object({ type: oneOf(["jobs"]), sessionId: string, jobs: array(lenient(job)) });

type JobFeed = { users: number; stop: () => void; bySid: Map<string, ChatJob[]>; tell: Set<() => void> };
const feeds = new Map<string, JobFeed>();
/** One stream per agent's machine, however many conversations are open: a browser allows six to one address. */
function feedOf(url: string): JobFeed {
  const have = feeds.get(url);
  if (have) return have;
  const feed: JobFeed = { users: 0, stop: () => {}, bySid: new Map(), tell: new Set() };
  const tell = () => feed.tell.forEach((f) => f());
  feed.stop = watchWhileVisible(url, {
    news: (raw) => {
      let n;
      try {
        n = decodeValue(raw, jobNews, "watch news");
      } catch {
        return; // a run's news, which the conversation list tells too
      }
      feed.bySid.set(n.sessionId, n.jobs.flatMap((j) => (j ? [j] : [])));
      tell();
    },
    // What ran before the gap is said again on connect; what is not said is gone.
    resync: () => {
      feed.bySid.clear();
      tell();
    },
  });
  feeds.set(url, feed);
  return feed;
}

const NO_JOBS: ChatJob[] = [];
/** The background jobs of a conversation, kept current. */
export function useJobs(c: Reach): ChatJob[] {
  const [, redraw] = useState(0);
  const url = c.machine ? `${c.base}/watch` : "/api/agents/watch";
  useEffect(() => {
    const feed = feedOf(url);
    const draw = () => redraw((n) => n + 1);
    feed.users++;
    feed.tell.add(draw);
    draw();
    return () => {
      feed.tell.delete(draw);
      if (--feed.users > 0) return;
      feed.stop();
      feeds.delete(url);
    };
  }, [url]);
  return (c.sid && feeds.get(url)?.bySid.get(c.sid)) || NO_JOBS;
}

/** The agent of a conversation as the panel lists it. */
export const agentOf = (agents: AgentInfo[], v: Pick<ConversationView, "agent" | "machine">): AgentInfo | undefined =>
  agents.find((a) => `${a.app}/${a.name}` === v.agent && (a.peer ?? null) === v.machine);

// ------------------------------------------------------------------ models

/** The Developer is no agent the panel lists: it is asked for once for each reading of the list, as its models change with the others'. */
let developer: { with: AgentInfo[]; read: Promise<AgentInfo | undefined>; last?: AgentInfo } | null = null;
function useDeveloper(wanted: boolean, agents: AgentInfo[]): AgentInfo | undefined {
  const [agent, setAgent] = useState(() => developer?.last);
  useEffect(() => {
    if (!wanted) return;
    let gone = false;
    if (developer?.with !== agents) {
      const last = developer?.last;
      const mine: NonNullable<typeof developer> = { with: agents, last, read: getJson<{ agents: AgentInfo[] }>("/api/agents?develop=1").then((d) => (mine.last = d.agents.find((a) => a.id === DEVELOPER)), () => (developer === mine && (developer = null), last)) };
      developer = mine;
    }
    void developer.read.then((a) => !gone && setAgent(a));
    return () => {
      gone = true;
    };
  }, [wanted, agents]);
  return agent;
}
/** Who answers a conversation, the Developer included. */
export function useAgent(agents: AgentInfo[], view: Pick<ConversationView, "agent" | "machine">): AgentInfo | undefined {
  const dev = useDeveloper(view.agent === DEVELOPER, agents);
  const listed = agentOf(agents, view);
  if (listed || !dev || !view.machine) return listed ?? dev;
  // A peer's goes by the same name and picture, and has the models every agent of that machine has; its default it does not tell.
  const there = agentOf(agents, { agent: "space/assistant", machine: view.machine });
  return { ...dev, peer: view.machine, runtime: "", defaultModel: undefined, modelOptions: there?.modelOptions, gateway: there?.gateway };
}

/** The runtime and model an agent's session runs on: it keeps the model it last ran on. A Develop session says its own. */
export function useSessionModel(c: Reach): Pick<ChatSession, "runtime" | "model"> | null {
  const [held, setHeld] = useState<{ key: string; session: ChatSession | null }>({ key: "", session: null });
  useEffect(() => {
    if (!c.sid || c.source === "develop") return;
    let gone = false;
    getJson<{ sessions: ChatSession[] }>(`${c.base}/sessions`).then((d) => !gone && setHeld({ key: c.key, session: d.sessions.find((s) => s.sid === c.sid) ?? null }), () => {});
    return () => {
      gone = true;
    };
  }, [c.key, c.sid]);
  return held.key === c.key ? held.session : null;
}
