/**
 * The shell's lists, read from the Server and kept fresh: apps, agents and dashboards on load and
 * when the page comes back; conversations also as the Server says they changed
 * (`/api/conversations/watch`), and by asking now and then where that stream does not reach. The rest
 * is read again when that stream comes back (the Server restarted) and when a turn ends, all of it once
 * (reads-once.ts). A route that
 * does not answer leaves its list as it was, empty at first.
 */
import { useCallback, useEffect, useRef, useState } from "react";
import type { ConversationMachine, ConversationPatch, ConversationView } from "../../space/conversations/types.ts";
import { type DashboardView, dashboardItem, dashboardLayout } from "../../space/dashboards/types.ts";
import { type Decoder, array, boolean, decodeValue, fields, lenient, nullable, number, object, oneOf, optional, string } from "../../space/decode.ts";
import { type AgentInfo, type AppInfo, getJson, sendJson } from "../api.ts";
import { connection } from "../connection.ts";
import { tellDown } from "../live-stream.ts";
import { pollWhileVisible } from "../poll.ts";
import { watchWhileVisible } from "../watch-stream.ts";
import { useBoardNews } from "./board-data.ts";
import { ReadsOnce } from "./reads-once.ts";
import { mergeRail } from "./shell-rules.ts";
import { STAND_IN } from "./talk-state.ts";

const conversation: Decoder<ConversationView> = object({
  id: string,
  machine: nullable(string),
  source: oneOf(["chat", "topic", "develop", "outside"]),
  agent: string,
  sid: nullable(string),
  ref: nullable(number),
  // An Orders group, which has no session of its own and is written to in Orders.
  group: optional((): true => true),
  app: nullable(string),
  title: string,
  derived: optional((): true => true),
  state: oneOf(["working", "needs-you", "failed", "done", "idle"]),
  runId: nullable(string),
  unread: boolean,
  pinned: boolean,
  archived: boolean,
  from: optional(object({ app: string, ref: string, title: string })),
  // What the page of the work shows of it (docs/work.md).
  project: optional(string),
  since: optional(number),
  ask: lenient(object({ id: string, kind: oneOf(["permission", "question"]), text: string, zh: optional(string), count: number, own: optional((): true => true) })),
  plan: lenient(object({ text: string, done: number, of: number })),
  quiet: optional((): true => true),
  stopped: optional((): true => true),
  parentId: nullable(string),
  railParentId: optional(string),
  createdAt: number,
  lastActiveAt: number,
});
const machine: Decoder<ConversationMachine> = object({ name: string, online: boolean, heardAt: nullable(number), error: optional(string) });
const dashboard: Decoder<DashboardView> = object({
  id: string,
  title: string,
  items: array(dashboardItem),
  layout: optional(dashboardLayout),
  fills: optional((): true => true),
  createdAt: number,
  updatedAt: number,
});

/** A list whose rows this shell cannot read are left out: a newer peer's row must not empty the rail. */
const rows = <T extends object | string>(d: Decoder<T>): Decoder<T[]> => (raw, path) => array(lenient(d))(raw, path).flatMap((x) => (x === undefined ? [] : [x]));

export const conversationList = object({ conversations: rows(conversation), machines: rows(machine), outside: optional(rows(conversation)) });
export const dashboardList = object({ dashboards: rows(dashboard), rail: rows(string) });
const railSaved = object({ rail: rows(string) });
export const dashboardMade: Decoder<DashboardView> = (raw, path) => dashboard(fields(raw, path).dashboard, `${path}.dashboard`);

/** How long the lists wait for an answer. They are asked for again anyway, and one that hangs keeps the later ones waiting. */
const LIST_MS = 15_000;
/** The page's connection hears of the conversations, which are read all the time: no other read is needed to know that the Space answers. */
const list = connection.wants("/api/conversations");
const readList = () => getJson<unknown>("/api/conversations", LIST_MS).then((raw) => (list.up(), raw), (e: unknown) => {
  tellDown(list, e);
  throw e;
});
const read = async <T>(path: string, d: Decoder<T>): Promise<T> => decodeValue(await getJson<unknown>(path, LIST_MS), d, path);

/** The archived conversations of every machine, which the shell's own list leaves out. */
export const readArchived = async () => (await read("/api/conversations?archived=1", conversationList)).conversations.filter((c) => c.archived);

/** How often the conversations are asked for besides the stream: what another machine's stream missed, or all of it when none answers. */
export const CONVERSATIONS_MS = 20_000;
/** News that come together are one read. */
const NEWS_MS = 300;
/** An app whose health the Server has not probed yet is asked for once more after its probes' timeout. */
const PROBE_MS = 2_500;
/** A list that could not be read is asked for again after this. */
const RETRY_MS = 5_000;

const message = (e: unknown) => (e instanceof Error ? e.message : String(e));

/** The conversation stream's address, with what the page shows: that sends no notification meanwhile. */
export const conversationsWatch = (open: readonly string[]) => `/api/conversations/watch${open.length ? `?${new URLSearchParams(open.map((id) => ["open", id]))}` : ""}`;

export function useShellData() {
  const [apps, setApps] = useState<AppInfo[]>([]);
  const [agents, setAgents] = useState<AgentInfo[]>([]);
  const [conversations, setConversations] = useState<ConversationView[]>([]);
  const [machines, setMachines] = useState<ConversationMachine[]>([]);
  const [outside, setOutside] = useState<ConversationView[]>([]);
  const [dashboards, setDashboards] = useState<DashboardView[]>([]);
  const [rail, setRailState] = useState<string[]>([]);
  /** The apps and agents answered: a link that names an agent waits for it, and an app not among them is gone. */
  const [loaded, setLoaded] = useState(false);
  /** The conversations answered. */
  const [listed, setListed] = useState(false);
  /** The times the news stream came back (`ShellApi.returns`). */
  const [returns, setReturns] = useState(0);
  /** A change that was not saved, said once at the page's foot. */
  const [failed, setFailed] = useState<string | null>(null);

  const readApps = () =>
    getJson<{ apps: AppInfo[] }>("/api/apps", LIST_MS).then((d) => {
      setApps(d.apps);
      return d.apps;
    });
  // Each read has a number: an answer older than the list shown (or than a change made here) is dropped.
  const asked = useRef(0);
  const shown = useRef(0);
  const working = useRef(new Set<string>());
  /** The last read of the conversations that the rest was read beside. */
  const beside = useRef(0);
  const readConversations = useCallback(async () => {
    const n = ++asked.current;
    try {
      const d = decodeValue(await readList(), conversationList, "/api/conversations");
      if (n <= shown.current) return;
      shown.current = n;
      setConversations(d.conversations);
      setMachines(d.machines);
      setOutside(d.outside ?? []);
      setListed(true);
      // A turn that ended may have made an app, a dashboard or an agent.
      const before = working.current;
      working.current = new Set(d.conversations.filter((c) => c.state === "working").map((c) => c.id));
      if (n !== beside.current && [...before].some((id) => !working.current.has(id))) void readRest();
    } catch {
      /* the list stays as it was */
    }
  }, []);
  const saving = useRef(0);
  const readDashboards = async () => {
    const n = saving.current;
    try {
      const d = await read("/api/dashboards", dashboardList);
      if (n !== saving.current) return;
      setDashboards(d.dashboards);
      setRailState(d.rail);
    } catch {
      /* the list stays as it was */
    }
  };
  // One read of the rest at a time; what asks for another meanwhile gets one after it. A failed one
  // (the Server restarts) is tried again, by a hidden page once it is shown.
  const reading = useRef<{ again: boolean } | null>(null);
  const retry = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const readRest = useCallback(async () => {
    if (reading.current) return void (reading.current.again = true);
    reading.current = { again: false };
    clearTimeout(retry.current);
    const done = await Promise.allSettled([
      readApps().then((got) => {
        if (got.some((a) => a.service?.health === "unknown")) setTimeout(() => void readApps().catch(() => {}), PROBE_MS);
      }),
      getJson<{ agents: AgentInfo[] }>("/api/agents?implicit=1&away=1", LIST_MS).then((d) => setAgents(d.agents)),
      readDashboards(),
    ]);
    const { again } = reading.current;
    reading.current = null;
    if (again) return void readRest();
    if (done.every((d) => d.status === "fulfilled")) setLoaded(true);
    else retry.current = setTimeout(() => document.visibilityState === "visible" && void readRest(), RETRY_MS);
  }, []);
  const [once] = useState(() => new ReadsOnce((rest) => (rest ? reload() : void readConversations()), NEWS_MS));
  const reload = useCallback(() => {
    once.drop();
    beside.current = asked.current + 1;
    void readConversations();
    void readRest();
  }, []);

  useEffect(() => {
    reload();
    const back = () => {
      if (document.visibilityState === "visible") reload();
    };
    document.addEventListener("visibilitychange", back);
    window.addEventListener("focus", back);
    const unpoll = pollWhileVisible(readConversations, CONVERSATIONS_MS);
    return () => {
      document.removeEventListener("visibilitychange", back);
      window.removeEventListener("focus", back);
      clearTimeout(retry.current);
      once.drop();
      unpoll();
    };
  }, []);

  // The stream says what the page shows, so another conversation is another stream.
  const [watching, setWatching] = useState<string | null>(null);
  /** Say which conversations the page shows; the stream begins with the first word. */
  const showing = useCallback((ids: readonly string[]) => setWatching(conversationsWatch(ids)), []);
  const watched = useRef(false);
  useEffect(() => {
    if (watching === null) return;
    const news = () => once.soon();
    // Between two streams something may have changed.
    if (watched.current) news();
    watched.current = true;
    return watchWhileVisible(watching, { news, resync: () => (setReturns((n) => n + 1), reload()) });
  }, [watching]);

  // An agent, or another window, changed a dashboard or the rail.
  useBoardNews(() => void readDashboards());

  const railRef = useRef(rail);
  railRef.current = rail;
  /**
   * The new order shows at once; one that cannot be saved goes back to the old. A save replaces the
   * whole rail, so it is made over the rail read just before (`mergeRail`): the one shown may be old,
   * or empty because its read failed. One save at a time, so each reads what the one before it left.
   */
  const lastSave = useRef<Promise<void>>(Promise.resolve());
  const setRail = useCallback((refs: string[]) => {
    const before = railRef.current;
    const n = ++saving.current;
    railRef.current = refs;
    setRailState(refs);
    const save = async () => {
      try {
        const now = (await read("/api/dashboards", dashboardList)).rail;
        const saved = decodeValue(await sendJson<unknown>("PUT", "/api/dashboards/rail", { refs: mergeRail(before, refs, now) }), railSaved, "/api/dashboards/rail");
        if (n !== saving.current) return;
        saving.current++; // a list asked for before the save holds the old order
        setRailState(saved.rail);
      } catch (e) {
        if (n === saving.current) setRailState(before);
        setFailed(message(e));
      }
    };
    return (lastSave.current = lastSave.current.then(save));
  }, []);

  /** Rename, pin, archive or mark read: shown at once, and read again when the Server refuses it. */
  const patch = useCallback(async (id: string, change: ConversationPatch, quiet = false) => {
    shown.current = asked.current;
    const { read: seen, ...rest } = change;
    setConversations((all) => all.map((c) => (c.id === id ? { ...c, ...rest, ...(seen ? { unread: false, state: c.state === "done" ? "idle" : c.state } : {}) } : c)));
    try {
      const sent = sendJson<unknown>("PATCH", `/api/conversations/${encodeURIComponent(id)}`, change);
      once.after(sent);
      await sent;
      shown.current = asked.current; // a read begun meanwhile may not have it yet
    } catch (e) {
      if (!quiet) setFailed(message(e));
      void readConversations();
    }
  }, []);

  /** A turn of a conversation the page shows has ended: marked read before the lists are, so that they come once. One begun here a moment ago has no id on the Server yet: it is marked when the list names it. */
  const turnEnded = useCallback((id: string) => {
    if (document.visibilityState === "visible" && !id.startsWith(STAND_IN)) void patch(id, { read: true }, true);
    once.soon(true);
  }, []);

  const addDashboard = useCallback(async (title: string): Promise<DashboardView | null> => {
    try {
      const made = decodeValue(await sendJson<unknown>("POST", "/api/dashboards", { title, items: [] }), dashboardMade, "/api/dashboards");
      setDashboards((all) => [...all.filter((d) => d.id !== made.id), made]);
      return made;
    } catch (e) {
      setFailed(message(e));
      return null;
    }
  }, []);

  return { apps, agents, conversations, machines, outside, dashboards, rail, loaded, listed, returns, failed, setFailed, setRail, reload, turnEnded, patch, addDashboard, showing };
}

