import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { array, decodeValue, lenient, nullable, number, object, oneOf, optional, string } from "../../space/decode.ts";
import type { RunSource } from "../../space/agents/run-source.ts";
import type { ConversationView } from "../../space/conversations/types.ts";
import { type Level, LEVELS, narrower } from "../../space/permissions/types.ts";
import { type AgentInfo, type ChatSession, getJson, peerApi } from "../api.ts";
import type { ChatJob } from "../../space/agents/steps.ts";
import { DEVELOPER, type HistoryMessage, type PartQuery, type SessionView, loadDevelopTranscript, loadOpening, loadRun, loadSession, loadTranscript, openingPath } from "../develop/develop-api.ts";
import { useSessionReport } from "../develop/composer/session-report.ts";
import type { DevTurn } from "../develop/develop-turns.ts";
import { type DevelopRun, useDevelopRun } from "../develop/transcript/live.ts";
import { askedEarly } from "../early.ts";
import { agentPath } from "../run-follow.ts";
import { browserStorage, storedIn } from "../storage.ts";
import { keepAsking } from "../live-stream.ts";
import { watchWhileVisible } from "../watch-stream.ts";
import { type Reach, childLevel, delegated, followed, runOf, sawEnd, sawSid, sidIn, useKnown } from "./talk-state.ts";
import { type Part, TURNS, newerThan, olderThan, placeIn, turnsOf, withNewer, withOlder } from "./talk-part.ts";
import { seenIn } from "./talk-seen.ts";
import { splitAtRuns, startOfRun, withEnded, withJobs, withPictures } from "./talk-turns.ts";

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

type Transcript = { part: Part; turns: DevTurn[] };
type History = Transcript & {
  /** The run that went on while it was read: the transcript may hold the first part of its turn. */
  during: string | null;
  /** When it was asked for. */
  asked: number;
  /** The one read last with no run going (itself, when that is so): what stands before the turn that runs. */
  rest: Pick<History, "turns" | "asked"> | null;
};

/** The transcript index.html asked for by the conversation's id alone (early.ts), unless a turn began or ended between the list and it. */
async function readOpening(view: ConversationView): Promise<{ asked: number; answer: (path: string) => unknown } | null> {
  const asked = askedEarly(openingPath(view.id, TURNS));
  if (asked === undefined) return null;
  const o = await loadOpening(view.id, TURNS).catch(() => null);
  const goes = (state: string) => state === "working" || state === "needs-you";
  if (!o || o.seen.runId !== view.runId || o.seen.lastActiveAt !== view.lastActiveAt || goes(o.seen.state) !== goes(view.state)) return null;
  return { asked, answer: (path) => o.reads.find((r) => r.path === path)?.answer };
}

/** A part of the transcript; `here`: answers that came already. A Space or a peer from before parts sends all of it. */
async function readPart(c: Reach, sid: string, want: PartQuery, here?: (path: string) => unknown): Promise<Part> {
  // Claude Code's own lines carry the full inputs; every other transcript comes from the agent's route.
  const own = c.source === "develop" && c.ref !== null && !c.machine ? await loadDevelopTranscript(c.ref, want, here).catch(() => null) : null;
  if (own?.events) return { lines: true, from: own.from ?? 0, items: own.events, kept: false };
  // A conversation gone back in ends before its newest turns: which of them it has, the page finds in the whole.
  const { messages, from, archivedText, archived } = await loadTranscript(sid, c.base, own?.cutAfter ? {} : want, here);
  return { lines: false, from: from ?? 0, items: messages, kept: !!archivedText, archived: !!archived, ...(own?.marks ? { marks: own.marks } : {}), ...(own?.cutAfter ? { cutAfter: own.cutAfter } : {}) };
}

/** What was said since `have` was read, or how the conversation ends. */
async function readNewest(c: Reach, sid: string, view: ConversationView, have: Part | undefined): Promise<{ got: Part; asked?: number }> {
  const opening = await readOpening(view);
  return { got: await readPart(c, sid, opening ? { turns: TURNS } : newerThan(have), opening?.answer), ...(opening ? { asked: opening.asked } : {}) };
}

/** The transcripts read on this page, the newest last: a conversation opened again is there at once and whole, and read again meanwhile. */
const read = new Map<string, History>();
const READ_MAX = 20;
function keepRead(key: string, h: History): void {
  read.delete(key);
  read.set(key, h);
  for (const old of read.keys()) {
    if (read.size <= READ_MAX) break;
    read.delete(old);
  }
}

/** The turns before those on the page, while there are any: what became of reading them, and `read`, as far as entry `to` where that is given. */
export type Older = { state: "there" | "reading" | "failed"; read: (to?: number) => void };

/** The transcript's newest part, read again when `mark` changes; what is shown stays until a newer one is here. `during`: the run going on now. */
function useHistory(c: Reach, view: ConversationView, sid: string | null, mark: string, during: string | null): { history: History | null; older: Older | null; error: string } {
  const [held, setHeld] = useState<{ key: string; history: History | null; error: string }>(() => ({ key: c.key, history: read.get(c.key) ?? null, error: "" }));
  // Each read has a number. Reading takes seconds on some runtimes, longer than it takes for the next to be asked for: one that is newer than what is shown is shown.
  const asks = useRef({ key: c.key, last: 0, shown: 0 });
  useEffect(() => {
    if (asks.current.key !== c.key) asks.current = { key: c.key, last: 0, shown: 0 };
    if (!sid) return;
    const now = asks.current;
    const n = ++now.last;
    const began = Date.now();
    // Another read takes over from one that is still being tried; one that is under way may come in all the same.
    const ctrl = new AbortController();
    const failed = (e: Error) => asks.current === now && n === now.last && setHeld((h) => ({ key: c.key, history: h.key === c.key ? h.history : null, error: e.message }));
    keepAsking(c.base, () => readNewest(c, sid, view, read.get(c.key)?.part), { signal: ctrl.signal, onDown: failed }).then(
      ({ got, asked = began }) => {
        if (asks.current !== now || n <= now.shown) return;
        now.shown = n;
        const had = read.get(c.key);
        const part = withNewer(had?.part, got);
        const turns = turnsOf(part);
        const rest = during === null ? { turns, asked } : (had?.rest ?? null);
        const history: History = { part, turns, during, asked, rest };
        keepRead(c.key, history);
        setHeld({ key: c.key, history, error: "" });
      },
      failed,
    );
    return () => ctrl.abort();
  }, [c.key, c.base, sid, mark]);
  useEffect(() => () => void (asks.current = { key: "", last: 0, shown: 0 }), []);
  const [older, setOlder] = useState<{ key: string; state: Older["state"] }>({ key: c.key, state: "there" });
  const going = useRef<{ key: string; ctrl: AbortController } | null>(null);
  useEffect(() => () => (going.current?.ctrl.abort(), void (going.current = null)), [c.key]);
  const readOlder = useCallback((to?: number) => {
    const have = read.get(c.key);
    if (!have?.part.from || !sid || going.current) return;
    const mine = (going.current = { key: c.key, ctrl: new AbortController() });
    const done = (state: Older["state"]) => {
      if (going.current !== mine) return;
      going.current = null;
      setOlder({ key: c.key, state });
    };
    setOlder({ key: c.key, state: "reading" });
    keepAsking(c.base, () => readPart(c, sid, olderThan(have.part, to)), { signal: mine.ctrl.signal }).then(
      (got) => {
        const now = read.get(c.key);
        const part = now && withOlder(now.part, got);
        if (going.current !== mine || !part) return done("failed");
        const history: History = { ...now, part, turns: turnsOf(part) };
        keepRead(c.key, history);
        setHeld({ key: c.key, history, error: "" });
        done("there");
      },
      () => done("failed"),
    );
  }, [c.key, c.base, sid]);
  const { history, error } = held.key === c.key ? held : { history: read.get(c.key) ?? null, error: "" };
  return { history, error, older: history?.part.from ? { state: older.key === c.key ? older.state : "there", read: readOlder } : null };
}

/** A run that failed, with what was asked and on whose account it ran. */
export type FailedRun = { id: string; error: string; message: string; startedAt: number; source?: RunSource };

export type Live = {
  /** Every turn before the running one; null while they are read. */
  history: DevTurn[] | null;
  /** As the route gave them, to find a search hit's message: the first is message `from` of the whole. */
  messages: HistoryMessage[];
  from: number;
  /** The turns before `history`, while there are any that are not here. */
  older: Older | null;
  live: DevTurn | null;
  running: boolean;
  runId: string | null;
  /** `retrying`: what the page does not have of the turn yet is being read. `lost`: the Space says no to following it, for `reason`. A stream that is being had again is the page's connection to tell (ConnectionLine.tsx). */
  link: "ok" | "retrying" | "lost";
  reason: string;
  /** Have a lost stream again. */
  again: () => void;
  /** The running turn's beginning was left out: there to be read, or on its way. */
  earlier?: "there" | "reading";
  readEarlier: () => void;
  /** Its runtime no longer has it: the words may be read, not gone on with. */
  kept: boolean;
  /** Its runtime archived it: read, not gone on with, until it is taken out of the archive. */
  archived: boolean;
  /** Why there is no transcript. */
  error: string;
  /** The newest run where it failed: a transcript may not tell it. */
  failure: FailedRun | null;
  report: ReturnType<typeof useSessionReport>["report"];
};

/** One turn is one id from its first word on: the page keeps it as the stream ends and the transcript takes over. */
const turnId = (run: string) => `run:${run}`;

/** A conversation's turns, kept current: its transcript, the turns seen here to their end, and the one that runs. */
export function useTalk(view: ConversationView, c: Reach, jobs: ChatJob[], onChange: () => void): Live {
  const k = useKnown(view.id);
  const { runId, running } = runOf(view, k);
  const sid = c.sid ?? c.forkOf;
  // Read when it opens, and again when a turn ended or one began elsewhere.
  const { history, older, error } = useHistory(c, view, sid, `${running ? runId : `${k.over.size}:${view.lastActiveAt}`}`, running ? runId : null);
  const { report, tap: reportTap } = useSessionReport(view.source === "develop" && view.ref !== null ? view.ref : view.id, runId, running, c.base);
  const tap = useMemo(() => ({
    event: (ev: Record<string, unknown>) => {
      const named = sidIn(ev);
      if (named) sawSid(view.id, named);
      reportTap.event(ev);
    },
    whole: reportTap.whole,
  }), [view.id, reportTap]);
  const run: DevelopRun = useDevelopRun(c.base, runId, running, onChange, tap, true, k.started?.runId === runId && k.saying ? { message: k.saying.message, at: k.sayingAt ?? Date.now() } : undefined);
  // To its end: the list may call it over before its last words are here, and a turn dropped then is gone until the transcript is read.
  useEffect(() => {
    if (running && runId) followed(view.id, runId);
  }, [running, runId]);
  /** Where the running turn stands in the transcript, for when it ended. */
  const begins = useRef<{ run: string | null; at: number | undefined; first?: string | undefined }>({ run: null, at: undefined });
  const sawOver = (id: string, ended: DevTurn | null) => {
    const { at, first } = begins.current.run === id ? begins.current : {};
    // Its end was not seen, or not its beginning: what is on the page stays there until the transcript tells it.
    const seen: DevTurn | null = ended ?? (run.turn?.steps.length ? { ...run.turn, end: "done" } : null);
    sawEnd(view.id, id, seen && { ...withPictures(seen, id, k.sent ?? []), id: turnId(id), ...(at !== undefined ? { at, ...(first ? { first } : {}) } : {}), ...(!ended || run.earlier ? { partial: true } : {}) });
  };
  useEffect(() => {
    if (run.over) sawOver(run.over, run.ended);
  }, [run.over]);
  // A lost run the list says is over: nobody here saw its end either.
  useEffect(() => {
    if (run.error && runId && runId === view.runId && view.state !== "working" && view.state !== "needs-you") sawOver(runId, null);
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
  const own = useMemo(() => {
    const said = [...k.ended.map((e) => e.person ?? ""), run.message ?? ""];
    const turns = splitAtRuns(history?.turns ?? [], said);
    // Older turns may have come before both since.
    const past = history?.rest && placeIn(turns, history.rest.turns[0]?.id, splitAtRuns(history.rest.turns, said).length);
    const ended = k.ended.map((e) => (e.at === undefined ? e : { ...e, at: placeIn(turns, e.first, e.at) }));
    return { turns, ended, rest: history?.rest && past !== undefined && past !== null ? { length: past, asked: history.rest.asked } : null };
  }, [history, k.ended, run.message]);
  // A stream that was lost leaves its turn as far as it came; one that ended is on screen until it is among the ended ones.
  const goes = run.live || (running && (!!run.error || run.over === runId));
  const cut = useMemo(() => {
    if (!goes) return null;
    // Read before the turn began, the transcript has nothing of it. A list that heard late of a run may have had it read as if none went.
    const past = own.rest && run.startedAt != null && own.rest.asked < run.startedAt ? own.rest.length : null;
    if (history && history.during !== runId && past !== null) return { at: own.turns.length, sure: true };
    const at = startOfRun(own.turns, run.message, past ?? 0);
    return { at, sure: past !== null || at < own.turns.length };
  }, [goes, own, history, run.startedAt, run.message, runId]);
  // The transcript's turn is known to be this one only when it was read while this one ran.
  const told = cut && history?.during === runId ? own.turns[cut.at] : undefined;
  const live = useMemo(() => (goes && run.turn && runId ? withPictures({ ...run.turn, id: turnId(runId) }, runId, k.sent ?? [], told) : null), [goes, run.turn, runId, k.sent, told]);
  // Begun on this page: before its first turn there is nothing, whether its transcript is read by now or not.
  const first = !sid || (!!k.whole && !k.ended.length);
  if (cut) begins.current = { run: runId, at: history ? (cut.sure ? cut.at : undefined) : first ? 0 : undefined, first: own.turns[0]?.id };
  const before = useMemo(() => {
    // Known here before its transcript is: what was seen of it.
    if (!history && !error && !first) return k.ended.length ? k.ended : null;
    const turns = cut ? own.turns.slice(0, cut.at) : own.turns;
    return withEnded(turns, seenIn(turns, own.ended)).map((x) => withJobs(x, jobs));
  }, [history, own, cut, k.ended, first, error, jobs]);
  return { history: before, messages: history && !history.part.lines ? history.part.items : [], from: history?.part.from ?? 0, older, live, running, runId, link: run.error ? "lost" : run.catching ? "retrying" : "ok", reason: run.error, again: run.again, earlier: run.earlier, readEarlier: run.readEarlier, kept: !!history?.part.kept, archived: !!history?.part.archived, error: history ? "" : error, failure, report };
}

/** A child's running turn, followed only while it waits for the person: its questions are answered in the parent. */
export function useAsking(view: ConversationView | undefined): DevelopRun {
  const base = view ? agentPath(view.agent, view.machine) : null;
  return useDevelopRun(base, view?.runId ?? null, view?.state === "needs-you");
}

// ------------------------------------------------------------------ settings

const resolved = object({ resolved: object({ level: oneOf(LEVELS) }) });
/** Where a place's level is asked: the machine the agent runs on decides for its own agents. */
const levelPath = (agent: string, project: number | null, machine: string | null) =>
  peerApi(machine, `/permissions/resolve?${new URLSearchParams({ agent, ...(project !== null ? { project: String(project) } : {}) })}`);
const LEVEL_AGAIN_MS = 1000;
const levels = storedIn(browserStorage);
const levelKey = (path: string) => `shell.level.${path}`;
/** The place's level as this browser last heard it; "Ask first" where it never did. */
const lastLevel = (path: string): Level => {
  const known = levels.get(levelKey(path));
  return LEVELS.find((l) => l === known) ?? "ask";
};
/** Asked twice, as a phone's connection drops one now and then. "Ask first" where nothing says (an older peer, one out of reach): never more than was set. */
async function readLevel(path: string): Promise<Level> {
  const ask = async () => decodeValue(await getJson<unknown>(path), resolved, `GET ${path}`).resolved.level;
  try {
    const level = await ask().catch(() => new Promise((r) => setTimeout(r, LEVEL_AGAIN_MS)).then(ask));
    levels.set(levelKey(path), level);
    return level;
  } catch {
    return "ask";
  }
}
/** The level set for this place (docs/permissions.md#the-level): the last one heard at once, then what its machine says. */
export function useLevel(agent: string, project: number | null, machine: string | null): Level {
  const path = levelPath(agent, project, machine);
  const [heard, setHeard] = useState<{ path: string; level: Level } | null>(null);
  useEffect(() => {
    let gone = false;
    void readLevel(path).then((level) => !gone && setHeard({ path, level }));
    return () => {
      gone = true;
    };
  }, [path]);
  return heard?.path === path ? heard.level : lastLevel(path);
}

/** The level a conversation's next message begins with: a child's is the one it was started with, which writing to it must not raise. */
export function useTalkLevel(view: ConversationView, project: number | null, parent: ConversationView | undefined): Level {
  const space = useLevel(view.agent, project, view.machine);
  const child = view.parentId !== null || !!view.railParentId;
  const [own, setOwn] = useState<Level | null>(null);
  useEffect(() => {
    setOwn(null);
    // What was given to a child elsewhere is on the machine that gave it.
    if (!child || view.machine) return;
    let gone = false;
    const path = `/api/delegations${parent?.sid ? `?session=${encodeURIComponent(parent.sid)}` : ""}`;
    getJson<unknown>(path).then((raw) => !gone && setOwn(childLevel(decodeValue(raw, delegated, path).delegations, view)), () => {});
    return () => {
      gone = true;
    };
  }, [child, parent?.sid, view.id, view.sid, view.runId, view.machine]);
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
  // A peer's goes by the same name and picture. That machine does not list it, but its Engineer has the same models and default.
  const there = agentOf(agents, { agent: "space/engineer", machine: view.machine }) ?? agentOf(agents, { agent: "space/assistant", machine: view.machine });
  return { ...dev, peer: view.machine, runtime: there?.runtime ?? "", defaultModel: there?.defaultModel, standIn: there?.standIn, modelOptions: there?.modelOptions, gateway: there?.gateway, chat: there?.chat };
}

/** The runtime and model an agent's session runs on: it keeps the model it last ran on. A Develop session here says its own; a peer's is read as its agent's. */
export function useSessionModel(c: Reach): Pick<ChatSession, "runtime" | "model"> | null {
  const [held, setHeld] = useState<{ key: string; session: ChatSession | null }>({ key: "", session: null });
  useEffect(() => {
    if (!c.sid || (c.source === "develop" && !c.machine)) return;
    let gone = false;
    getJson<{ sessions: ChatSession[] }>(`${c.base}/sessions`).then((d) => !gone && setHeld({ key: c.key, session: d.sessions.find((s) => s.sid === c.sid) ?? null }), () => {});
    return () => {
      gone = true;
    };
  }, [c.key, c.sid]);
  return held.key === c.key ? held.session : null;
}
