import { useEffect, useLayoutEffect, useRef, useState, type ReactNode } from "react";
import type { DelegationView } from "../../space/agents/delegation-view.ts";
import { Glyph } from "../Glyph.tsx";
import { FullMark, isEnded } from "../ChatWork.tsx";
import { type ModelChoice, getJson, sendJson } from "../api.ts";
import { type Key, useLang } from "../i18n.ts";
import { imeKey } from "../ime-keys.ts";
import { letterKey } from "../letter-key.ts";
import { TeamContext } from "../OrdersBits.tsx";
import { ConfirmButton } from "../Controls.tsx";
import { Loading } from "../States.tsx";
import OrdersBoard from "./OrdersBoard.tsx";
import { Composer, type ComposerProps, type ModelPick, type ToOption, optionLabel } from "./OrdersComposer.tsx";
import { DelegationCentre, NewCentre, OrdersHead, TopicCentre, type HeadActions, type ModelsView } from "./OrdersConversation.tsx";
import { FromIssue, IssueWatchSection } from "./OrdersIssues.tsx";
import { GroupCentre, GroupComposer, GroupRail, NewGroupCentre } from "./OrdersGroup.tsx";
import OrdersList from "./OrdersList.tsx";
import OrdersRail from "./OrdersRail.tsx";
import OrdersSchedules from "./OrdersSchedules.tsx";
import { type ChatFeatures, DIRECTOR_AGENT, type GroupMessageView, type GroupView, type ImportedTranscript, type Member, type Message, type OrderView, type OrdersView, type Permission, SEEN_KEY, type SeenRecord, type Selection, type SlashCommand, type TopicView, canFinish, defaultTopic, featuresOf, leadOf, leadRuntime, machineOf, markSeen, nameIn, neighbourTopic, nextNeedsYou, parseSeen, resolveSelection } from "../orders-rules.ts";
import { keyIsElsewhere, usePage } from "../page-context.ts";
import { pollWhileVisible } from "../poll.ts";
import { IconButton, Window } from "../Window.tsx";
import { tellBox } from "../narrow.ts";
import { type LiveRun, agentPath, stopRunAt, useLiveRun } from "../run-follow.ts";
import { stored } from "../storage.ts";

// Orders window (docs/orders.md#the-page and #the-command-desk-page-as-built): every order the person
// gave, by topic, laid out as an agent command desk.
// - Left (OrdersList.tsx): the three views (Topics, Board, Scheduled), New order, the search, the
//   topics grouped needs you / working / ended with each one's running delegations nested under it,
//   the Open / Archived switch and Settings.
// - Centre (OrdersConversation.tsx): the open topic's conversation with its lead (the Director or the
//   member it was given to), its running turn followed (steps, approvals, questions, Stop), and the
//   composer (OrdersComposer.tsx) pinned at the bottom; or one delegation followed; or New order, a
//   centred hero. Board (OrdersBoard.tsx) and Scheduled (OrdersSchedules.tsx) take the centre and the rail.
// - Right (OrdersRail.tsx): the open topic's agents, orders and facts, as folding cards.
// - Settings (below) replace the centre and the rail: the sorting look-back, where "needs you" goes, the team.
// Three columns on a wide window, the rail over the centre on a narrower one, one pane at a time on a
// phone (`data-box`, narrow.ts). The list refreshes every 5 s while open; a deep link
// `#order=<id>` opens that order's topic (or its delegation that waits) on what waits for the person.
// Keys: Ctrl/⌘+K search, Alt+N new order, Alt+A the next topic that needs you, Alt+↑/↓ the topic
// before or after, Alt+1/2/3 the views, `/` the box, `?` the keys; none while an IME composes.

type Settings = { topicDays: number; notify: string };
type ListView = { topics: TopicView[]; groups?: GroupView[]; sorting: number; settings: Settings; channels: string[]; full: boolean; director?: ModelsView["director"]; capabilities?: Record<string, ChatFeatures> };
/** An agent a member may be; a peer's carries its machine, whether it answers, why it cannot be used, and its machine's models. */
type TeamAgent = { id: string; title: string; description: string; builtin?: boolean; peer?: string; offline?: boolean; unavailable?: string; models?: ModelChoice[] };
type TeamView = { members: Member[]; options: ModelChoice[]; permissions: Permission[]; agents: TeamAgent[] };

const PERM_KEY: Record<Permission, "orders.permAsk" | "orders.permEdit" | "orders.permFull"> = { ask: "orders.permAsk", edit: "orders.permEdit", full: "orders.permFull" };

/** The window's widths, as styles.css draws them (`data-box`): one pane, list and centre with the rail over it, three columns. */
type Size = "phone" | "mid" | "wide";
const sizeOf = (width: number): Size => (width >= 1000 ? "wide" : width >= 640 ? "mid" : "phone");

/** The pane a phone-width window shows: the rail when it was opened, else what is open, else the list. */
export type Pane = "list" | "main" | "rail";

/**
 * The window's frame: the left column, the centre and, for an open topic, the rail. Which of them
 * show at a width is the stylesheet's (`data-box`, narrow.ts); `pane` is the one a
 * phone-width window shows, `railHidden` and `railOver` the rail's switch as a column and as an overlay.
 */
export function OrdersLayout({ pane, railHidden, railOver, side, main, rail, overlay }: { pane: Pane; railHidden: boolean; railOver: boolean; side: ReactNode; main: ReactNode; rail: ReactNode; overlay?: ReactNode }) {
  const { t } = useLang();
  return (
    <div className={`orders-body pane-${pane}${rail ? " has-rail" : ""}${railHidden ? " rail-hidden" : ""}${railOver ? " rail-over" : ""}`}>
      <nav className="orders-side" ref={tellBox} aria-label={t("orders.title")}>{side}</nav>
      <section className="orders-main">{main}</section>
      {rail && <aside className="orders-rail" aria-label={t("orders.info")}>{rail}</aside>}
      {overlay}
    </div>
  );
}

/** The open topic's orders, transcript and imported room, read again when the topic changes; `act` runs a change on it. */
function useTopicData(topic: TopicView | null, onChanged: () => void) {
  const [orders, setOrders] = useState<OrderView[] | null>(null);
  const [delegations, setDelegations] = useState<DelegationView[] | null>(null);
  const [messages, setMessages] = useState<Message[] | null>(null);
  const [imported, setImported] = useState<ImportedTranscript | null>(null);
  const [err, setErr] = useState("");
  // Why the last change made from the rail failed, shown there.
  const [actErr, setActErr] = useState("");
  const request = useRef(0);
  const id = topic?.id ?? null;
  // A reload asked for by another topic's order or change, answered after this one was opened, is not this one's.
  const shown = useRef(id);
  shown.current = id;
  const load = () => {
    if (!topic || shown.current !== topic.id) return;
    const mine = ++request.current;
    getJson<{ orders: OrderView[]; topic?: TopicView; delegations?: DelegationView[]; transcript?: ImportedTranscript }>(`/api/orders/topics/${topic.id}`)
      .then((d) => { if (mine !== request.current) return; setOrders(d.orders); setDelegations(d.topic?.delegations ?? d.delegations ?? null); setImported(d.transcript ?? null); setErr(""); })
      .catch((e) => mine === request.current && setErr(String((e as Error).message || e)));
    // The conversation is the lead's: the Director's, or the member's the topic was given to.
    if (topic.sessionId)
      getJson<{ messages: Message[] }>(`${agentPath(leadOf(topic).agent)}/sessions/${encodeURIComponent(topic.sessionId)}`)
        .then((d) => mine === request.current && setMessages(d.messages))
        .catch(() => mine === request.current && setMessages([]));
    else setMessages([]);
  };
  useEffect(() => {
    setOrders(null);
    setDelegations(null);
    setMessages(null);
    setImported(null);
    setErr("");
    setActErr("");
  }, [id]);
  // Again whenever the topic changes: a turn ended, an order came in, one was queued.
  useEffect(load, [id, topic?.lastActiveAt, topic?.state, topic?.sessionId, topic?.queued, topic?.notRead]);
  const act = (p: Promise<unknown>) => p.then(() => { setActErr(""); onChanged(); load(); }).catch((e) => setActErr(String((e as Error).message || e)));
  return { orders, delegations, messages, imported, err, setErr, actErr, reload: load, act };
}

/**
 * An open delegation's delegate conversation (docs/orders.md#the-page): the delegate's session, read
 * from its agent's route (through the peer route on another machine) again when the delegation's
 * state, run or session changes and when its followed run ends; its running turn, followed. Null
 * messages while the first read is out; `unread` when the session could not be read.
 */
function useDelegateData(d: DelegationView | null, onChanged: () => void): { messages: Message[] | null; unread: boolean; run: LiveRun } {
  const [messages, setMessages] = useState<Message[] | null>(null);
  const [unread, setUnread] = useState(false);
  const [ends, setEnds] = useState(0);
  const base = d ? agentPath(d.to.agent, d.to.machine) : null;
  const run = useLiveRun(base, d?.to.runId ?? null, !!d && !isEnded(d), () => { setEnds((n) => n + 1); onChanged(); });
  useEffect(() => {
    setMessages(null);
    setUnread(false);
  }, [d?.id]);
  useEffect(() => {
    if (!d || !base) return;
    if (!d.to.session) { setMessages([]); return; }
    let live = true;
    getJson<{ messages: Message[] }>(`${base}/sessions/${encodeURIComponent(d.to.session)}`)
      .then((j) => { if (live) { setMessages(j.messages ?? []); setUnread(false); } })
      .catch(() => { if (live) { setMessages((m) => m ?? []); setUnread(true); } });
    return () => { live = false; };
  }, [d?.id, base, d?.to.session, d?.state, d?.to.runId, ends]);
  return { messages, unread, run };
}

/** The open group's conversation, read again whenever the group changes (a turn started or ended, a message came in). */
function useGroupData(group: GroupView | null) {
  const [messages, setMessages] = useState<GroupMessageView[] | null>(null);
  const [err, setErr] = useState("");
  const [actErr, setActErr] = useState("");
  const request = useRef(0);
  const id = group?.id ?? null;
  const shown = useRef(id);
  shown.current = id;
  const load = () => {
    if (!group || shown.current !== group.id) return;
    const mine = ++request.current;
    getJson<{ messages: GroupMessageView[] }>(`/api/orders/groups/${group.id}`)
      .then((d) => { if (mine === request.current) { setMessages(d.messages); setErr(""); } })
      .catch((e) => mine === request.current && setErr(String((e as Error).message || e)));
  };
  useEffect(() => {
    setMessages(null);
    setErr("");
    setActErr("");
  }, [id]);
  const running = group?.members.find((m) => m.runId)?.runId ?? null;
  useEffect(load, [id, group?.lastActiveAt, group?.state, running, group?.members.map((m) => m.status).join()]);
  return { messages, err, setErr, actErr, setActErr, reload: load };
}

function readSeen(): SeenRecord {
  const raw = stored.get(SEEN_KEY);
  const seen = parseSeen(raw);
  if (!raw) stored.setJson(SEEN_KEY, seen);
  return seen;
}

const NEW_MODEL_KEY = "orders-new-model";
function savedNewModel(): string | null {
  return stored.get(NEW_MODEL_KEY) || null;
}
function saveNewModel(v: string | null): void {
  if (v) stored.set(NEW_MODEL_KEY, v);
  else stored.remove(NEW_MODEL_KEY);
}

/** Whether a key press happened while typing in a field. */
const typing = (el: EventTarget | null) => el instanceof HTMLElement && (el.isContentEditable || /^(INPUT|TEXTAREA|SELECT)$/.test(el.tagName));

/** Set once the person was told that Orders can stand in the sidebar. */
const KEEP_TOLD = "orders-keep-told";

/**
 * Whether to say it: beside the first topic there ever was, while it is the only one, taken by the Director and not failed.
 * Who has given orders before knows where they are.
 */
export const isFirstOrder = (topics: Pick<TopicView, "id" | "lead" | "state">[], groups: number): boolean => topics.length === 1 && !groups && topics[0]!.id === 1 && topics[0]!.state !== "failed" && leadOf(topics[0]!).agent === DIRECTOR_AGENT;

/** Said once, over the first topic: who took the order, and that Orders can stay at hand. */
export function KeepNote({ name, onKeep, onClose }: { name: string; onKeep: () => void; onClose: () => void }) {
  const { t } = useLang();
  // Shown is told: it stays while this page does, and is not there the next time.
  useEffect(() => stored.set(KEEP_TOLD, "1"), []);
  return (
    <div className="orders-keep" role="note">
      <span>{t("orders.keep", { name })}</span>
      <button type="button" className="btn2" onClick={onKeep}>
        {t("orders.keepAdd")}
      </button>
      <IconButton icon="close" label={t("common.close")} onClick={onClose} />
    </div>
  );
}

/** `onKeep`: puts Orders in the shell's sidebar; none where there is no such sidebar, or it has Orders or the Director already. */
export default function Orders({ open, onClose, focus, onKeep }: { open: boolean; onClose: () => void; focus?: { order?: number; group?: number; at: number } | null; onKeep?: (() => void) | undefined }) {
  const { lang, t } = useLang();
  const [archived, setArchived] = useState(false);
  const [list, setList] = useState<ListView | null>(null);
  const [err, setErr] = useState("");
  const [sel, setSel] = useState<Selection>(null);
  const [view, setViewState] = useState<OrdersView>("topics");
  const [query, setQuery] = useState("");
  // The topic a link opened, and when: its conversation (or its waiting delegation) scrolls to what waits for the person.
  const [focused, setFocused] = useState<{ topic: number; at: number } | null>(null);
  const [showSettings, setShowSettings] = useState(false);
  const [railHidden, setRailHidden] = useState(false);
  const [railOver, setRailOver] = useState(false);
  const [size, setSize] = useState<Size>("wide");
  const [stopping, setStopping] = useState(false);
  const [help, setHelp] = useState(false);
  // The team (members, the models a turn may take), read once per opening and after a change.
  const [team, setTeam] = useState<TeamView | null>(null);
  // Each agent's own runtime (what a new conversation of a member starts on).
  const [runtimes, setRuntimes] = useState<Record<string, string>>({});
  const [seen, setSeen] = useState<SeenRecord | null>(null);
  // New order: who gets it, its mode and effort; the model is remembered in the browser.
  const [newTo, setNewTo] = useState("director");
  const [newMode, setNewMode] = useState<"plan" | null>(null);
  const [newEffort, setNewEffort] = useState<string | null>(null);
  const [newModel, setNewModel] = useState<string | null>(savedNewModel);
  const [seed, setSeed] = useState<{ text: string; at: number } | null>(null);
  const [schedulePrefill, setSchedulePrefill] = useState<{ text: string; at: number } | null>(null);
  const [renameAt, setRenameAt] = useState(0);
  // The topic box's Goal pill opens the goal strip's form (docs/orders.md#goals).
  const [goalEditAt, setGoalEditAt] = useState(0);
  const [boxErr, setBoxErr] = useState("");
  const [permErr, setPermErr] = useState("");
  const win = useRef<HTMLDivElement>(null);
  const page = usePage();
  const search = useRef<HTMLInputElement>(null);
  const box = useRef<HTMLTextAreaElement>(null);
  // Whether this opening already chose what to show (the default topic, or a link's).
  const chosen = useRef(false);
  const request = useRef(0);

  const load = () => {
    const mine = ++request.current;
    return getJson<ListView>(`/api/orders${archived ? "?archived=1" : ""}`)
      .then((d) => {
        if (mine !== request.current) return;
        setList(d);
        setErr("");
      })
      .catch((e) => mine === request.current && setErr(String((e as Error).message || e)));
  };
  const loadTeam = () => getJson<TeamView>("/api/team").then(setTeam).catch(() => setTeam(null));
  useEffect(() => {
    if (!open) {
      chosen.current = false;
      return;
    }
    setList(null);
    void load();
    return pollWhileVisible(load, 5_000);
  }, [open, archived]);
  useEffect(() => {
    if (!open) return;
    setSeen(readSeen());
    void loadTeam();
    getJson<{ agents: { id: string; runtime: string; peer?: string }[] }>("/api/agents")
      .then((d) => setRuntimes(Object.fromEntries(d.agents.filter((a) => !a.peer).map((a) => [a.id, a.runtime]))))
      .catch(() => setRuntimes({}));
  }, [open]);
  const models: ModelsView | null = team && list ? { options: team.options, director: list.director ?? { model: null, runtime: null } } : null;
  const members = team?.members ?? [];

  useLayoutEffect(() => tellBox(win.current), [open]);
  // The window's width class, for what Escape, the rail's switch and the first choice do.
  useEffect(() => {
    const el = win.current;
    if (!open || !el) return;
    const seenSize = new ResizeObserver(() => setSize(sizeOf(el.clientWidth)));
    seenSize.observe(el);
    return () => seenSize.disconnect();
  }, [open]);

  const setView = (v: OrdersView) => {
    setShowSettings(false);
    setViewState(v);
    setRailOver(false);
  };

  /** Open the topic of an order (a link, a schedule's last run): in the archive when it is archived, on its waiting delegation. */
  const openOrder = (order: number, at = Date.now()) =>
    getJson<{ order: OrderView; topic: TopicView | null }>(`/api/orders/${order}`)
      .then((d) => {
        if (!d.topic) return;
        chosen.current = true;
        setShowSettings(false);
        setViewState("topics");
        if (d.topic.archived !== archived) {
          setList(null);
          setArchived(d.topic.archived);
        }
        const waits = d.topic.delegations?.find((x) => x.state === "waiting");
        setSel(waits ? { kind: "delegation", topic: d.topic.id, delegation: waits.id } : { kind: "topic", topic: d.topic.id });
        setRailOver(false);
        setFocused({ topic: d.topic.id, at });
      })
      .catch((e) => setErr(String((e as Error).message || e)));

  /** Open a group (a notification's link): in the archive when it is archived. */
  const openGroup = (id: number, at = Date.now()) =>
    getJson<{ group: GroupView }>(`/api/orders/groups/${id}`)
      .then((d) => {
        chosen.current = true;
        setShowSettings(false);
        setViewState("topics");
        if (d.group.archived !== archived) {
          setList(null);
          setArchived(d.group.archived);
        }
        setSel({ kind: "group", group: d.group.id });
        setRailOver(false);
        setFocused({ topic: d.group.id, at });
      })
      .catch((e) => setErr(String((e as Error).message || e)));

  // A focus is acted on once: the window opened again (a host's tab back in front) stays where it was.
  const focusDone = useRef<number | null>(null);
  useEffect(() => {
    if (!open || !focus || focus.at === focusDone.current) return;
    focusDone.current = focus.at;
    if (focus.group) void openGroup(focus.group, focus.at);
    else if (focus.order) void openOrder(focus.order, focus.at);
  }, [open, focus?.at]);

  // Once per opening a wide window opens the topic that most needs the person (with no topics at
  // all, New order); after that what is open stays open while the list still has it.
  useEffect(() => {
    if (!list) return;
    if (!chosen.current) {
      chosen.current = true;
      const first = defaultTopic(list.topics);
      if (sel === null && first === null && !archived) setSel({ kind: "new" });
      else if (sel === null && first !== null && sizeOf(win.current?.clientWidth ?? 0) !== "phone") setSel({ kind: "topic", topic: first });
      return;
    }
    const next = resolveSelection(sel, list.topics, list.groups ?? []);
    if (next !== sel) setSel(next);
  }, [list]);

  const topics = list?.topics ?? [];
  const [keepOpen, setKeepOpen] = useState(() => stored.get(KEEP_TOLD) === null);
  const keep = open && !!onKeep && keepOpen && sel?.kind === "topic" && !archived && isFirstOrder(topics, list?.groups?.length ?? 0);
  const topic = sel && (sel.kind === "topic" || sel.kind === "delegation") ? topics.find((tp) => tp.id === sel.topic) ?? null : null;
  const groups = list?.groups ?? [];
  const group = sel?.kind === "group" ? groups.find((g) => g.id === sel.group) ?? null : null;
  const gdata = useGroupData(group);
  const groupRunner = group?.members.find((m) => m.runId) ?? null;
  const groupRun = useLiveRun(groupRunner ? agentPath(groupRunner.agent) : null, groupRunner?.runId ?? null, !!groupRunner, () => { void load(); gdata.reload(); });
  const [groupStopping, setGroupStopping] = useState(false);
  useEffect(() => setGroupStopping(false), [groupRunner?.runId, group?.id]);
  const stopGroup = () => {
    if (!group) return;
    setGroupStopping(true);
    sendJson("POST", `/api/orders/groups/${group.id}/stop`).then(() => { void load(); gdata.reload(); }).catch((e) => { setGroupStopping(false); gdata.setErr(t("chat.stopFailed", { error: (e as Error).message })); });
  };
  const data = useTopicData(topic, load);
  const shownDelegations = topic?.delegations ?? data.delegations ?? [];
  const delegation = sel?.kind === "delegation" ? shownDelegations.find((d) => d.id === sel.delegation) ?? null : null;
  const delegate = useDelegateData(delegation, load);
  const lead = topic ? leadOf(topic) : null;
  const leadBase = lead ? agentPath(lead.agent) : null;
  // The lead's turn, followed while it runs; at its end the transcript holds it.
  const watching = !!topic?.runId && (topic.state === "working" || topic.state === "needs-you");
  const run = useLiveRun(leadBase, topic?.runId ?? null, watching, () => { void load(); data.reload(); });
  useEffect(() => setStopping(false), [topic?.runId, run.live]);
  const stop = () => {
    if (!topic?.runId || !leadBase) return;
    setStopping(true);
    stopRunAt(leadBase, topic.runId).catch((e) => { setStopping(false); data.setErr(t("chat.stopFailed", { error: (e as Error).message })); });
  };

  // An open topic is read: what it says now is seen (kept in the browser).
  useEffect(() => {
    const open = topic ?? group;
    if (!open || !seen || view !== "topics") return;
    const next = markSeen(seen, open);
    if (next === seen) return;
    setSeen(next);
    stored.setJson(SEEN_KEY, next);
  }, [topic?.id, topic?.lastActiveAt, group?.id, group?.lastActiveAt, view, seen]);

  const hasRail = view === "topics" && (!!topic || !!group) && !showSettings;
  const railOn = size === "wide" ? !railHidden : railOver;
  const toggleRail = () => (size === "wide" ? setRailHidden((h) => !h) : setRailOver((o) => !o));
  const pane: Pane = showSettings || view !== "topics" ? "main" : railOver && hasRail ? "rail" : sel ? "main" : "list";
  const select = (s: Selection) => {
    setShowSettings(false);
    setViewState("topics");
    setSel(s);
    setBoxErr("");
    if (size !== "wide") setRailOver(false);
  };
  const newOrderTo = (role: string) => {
    setNewTo(role);
    select({ kind: "new" });
    setTimeout(() => box.current?.focus(), 0);
  };

  // Escape closes the shortcut sheet, then the rail where it lies over the centre, then goes back
  // to the list where the centre replaced it; then the shell closes the window. A menu that closed
  // on this Escape (a pill's, the box's command list) took it already.
  const onEscape = () => {
    if (help) setHelp(false);
    else if (hasRail && railOver && size !== "wide") setRailOver(false);
    else if (size === "phone" && showSettings) setShowSettings(false);
    else if (size === "phone" && view !== "topics") setView("topics");
    else if (size === "phone" && sel) setSel(null);
    else return false;
    return true;
  };

  // The window's keys. None fires while an IME composes, or (the bare ones) while typing in a field.
  const keys = useRef((_e: KeyboardEvent) => {});
  keys.current = (e) => {
    if (imeKey(e) || keyIsElsewhere(page, win.current, e.target)) return;
    const stopIt = () => {
      e.preventDefault();
      e.stopPropagation();
    };
    if ((e.metaKey || e.ctrlKey) && !e.altKey && !e.shiftKey && letterKey(e) === "k") {
      stopIt();
      setShowSettings(false);
      if (size === "phone") {
        setViewState("topics");
        setSel(null);
      }
      setTimeout(() => search.current?.focus(), 0);
      return;
    }
    if (e.altKey && !e.metaKey && !e.ctrlKey) {
      const go = (id: number | null) => id !== null && select({ kind: "topic", topic: id });
      const current = topic?.id ?? null;
      const letter = letterKey(e);
      if (letter === "n") return (stopIt(), newOrderTo(newTo));
      if (letter === "a") return (stopIt(), go(nextNeedsYou(topics, current)));
      if (e.code === "ArrowUp" || e.code === "ArrowDown") return (stopIt(), go(neighbourTopic(topics, current, e.code === "ArrowDown" ? 1 : -1)));
      if (e.code === "Digit1" || e.code === "Digit2" || e.code === "Digit3") return (stopIt(), setView(e.code === "Digit1" ? "topics" : e.code === "Digit2" ? "board" : "scheduled"));
      return;
    }
    if (e.metaKey || e.ctrlKey || e.altKey || typing(e.target)) return;
    if (e.key === "/" && box.current) return (stopIt(), box.current.focus());
    if (e.key === "?") return (stopIt(), setHelp(true));
  };
  useEffect(() => {
    if (!open) return;
    const onKey = (e: KeyboardEvent) => keys.current(e);
    document.addEventListener("keydown", onKey, true);
    return () => document.removeEventListener("keydown", onKey, true);
  }, [open]);

  // ---------------------------------------------------------------- the composer's pills

  const memberOf = (role: string) => members.find((m) => m.role === role);
  const setPermission = (m: Member) => (p: Permission) =>
    void sendJson<TeamView>("PUT", "/api/team", { members: [{ role: m.role, permission: p }] })
      .then((d) => { setTeam(d); setPermErr(""); void load(); })
      .catch((e) => setPermErr(t("chat.permTeamFailed", { error: (e as Error).message })));
  // `current`: the permission as the last poll gave it (a topic's lead), newer than the team read when the window opened.
  const permPick = (role: string, current: Permission | undefined, name: string) => {
    const m = memberOf(role);
    return m ? { value: current ?? m.permission, name, onChange: setPermission(m), error: permErr } : { value: current ?? "ask", name, onChange: () => {}, readOnly: true };
  };
  const toOptions: ToOption[] = members.map((m) => ({ role: m.role, title: m.title, i18n: m.i18n, agent: m.agent, machine: machineOf(m.agent), director: m.agent === DIRECTOR_AGENT, enabled: m.enabled }));
  const directorDefault = (): string => {
    if (!models) return t("orders.modelDefault");
    const d = models.director;
    const o = d.model ? models.options.find((x) => x.value === d.model) : undefined;
    return o ? optionLabel(o, t) : d.model ?? d.runtime ?? t("orders.modelDefault");
  };
  const memberDefault = (m: Member | undefined): string => {
    if (!m || m.agent === DIRECTOR_AGENT) return directorDefault();
    const o = m.model ? models?.options.find((x) => x.value === m.model) : undefined;
    return o ? optionLabel(o, t) : m.model ?? runtimes[m.agent] ?? t("orders.modelDefault");
  };
  const caps = list?.capabilities;
  const command = (c: SlashCommand, rest?: string) => {
    if (c === "new") return select({ kind: "new" });
    if (c === "schedule") return (setView("scheduled"), setSchedulePrefill({ text: rest ?? "", at: Date.now() }));
    if (c === "board") return setView("board");
    if (c === "settings") return setShowSettings(true);
    if (c === "help") return setHelp(true);
    if (c === "rename" && (topic || group)) {
      if (size === "wide") setRailHidden(false);
      else setRailOver(true);
      return setRenameAt(Date.now());
    }
    if (c === "archive" && topic) return void data.act(sendJson("PATCH", `/api/orders/topics/${topic.id}`, { archived: !topic.archived }));
    if (c === "done" && topic) return void data.act(sendJson("POST", `/api/orders/topics/${topic.id}/done`));
  };

  let composer: ReactNode = null;
  if (group) {
    composer = <GroupComposer key={`g${group.id}`} group={group} inputRef={box} running={groupRunner ? { onStop: stopGroup, stopping: groupStopping } : null} onSent={() => { void load(); gdata.reload(); }} />;
  } else if (topic && lead) {
    const m = memberOf(lead.role);
    const name = nameIn(lang, lead) || lead.agent;
    const runtime = leadRuntime({ topicRuntime: topic.runtime, chosenModel: topic.model, memberModel: m?.model, director: lead.agent === DIRECTOR_AGENT, directorRuntime: list?.director?.runtime, agentRuntime: runtimes[lead.agent] });
    const feats = featuresOf(caps, runtime);
    const patch = (body: Record<string, unknown>) => sendJson("PATCH", `/api/orders/topics/${topic.id}`, body).then(() => { setBoxErr(""); void load(); }).catch((e) => setBoxErr(String((e as Error).message || e)));
    const picker: ModelPick | undefined = models ? {
      value: topic.model ?? null,
      onChange: (v) => void patch({ model: v }),
      options: topic.runtime ? models.options.filter((o) => o.runtime === topic.runtime) : models.options,
      // With a conversation and no model of its own, a turn keeps what the conversation last ran on.
      defaultName: topic.runtime ? t("orders.model.asBefore", { runtime: topic.runtime }) : memberDefault(m),
      notes: [t("orders.model.nextTurn"), ...(topic.runtime ? [t("orders.model.oneRuntime", { runtime: topic.runtime })] : [])],
    } : undefined;
    const props: ComposerProps = {
      topic: topic.id,
      draftKey: `topic:${topic.id}`,
      label: t("orders.followUpLabel"),
      placeholder: t("orders.followUpTo", { name }),
      lead,
      mode: { value: topic.mode ?? null, can: feats.plan, onChange: (v) => void patch({ mode: v }) },
      model: picker,
      effort: feats.effort ? { value: topic.effort ?? null, onChange: (v) => void patch({ effort: v }) } : null,
      permission: permPick(lead.role, lead.permission, name),
      running: run.live ? { canSteer: feats.steer, onStop: stop, stopping } : null,
      canFinish: canFinish(topic, run.live),
      goal: topic.archived ? undefined : { on: !!topic.goal, onOpen: () => setGoalEditAt(Date.now()) },
      queued: data.orders ?? [],
      onCommand: command,
      onSent: () => { void load(); data.reload(); },
      inputRef: box,
      error: boxErr,
    };
    composer = <Composer key={`c${topic.id}`} {...props} />;
  } else {
    const m = memberOf(newTo) ?? members.find((x) => x.agent === DIRECTOR_AGENT);
    const director = !m || m.agent === DIRECTOR_AGENT;
    const name = m ? nameIn(lang, m) : t("orders.director");
    const offered = models?.options.find((o) => o.value === newModel && !o.unavailable);
    const chosenModel = offered ? newModel : null;
    const runtime = leadRuntime({ chosenModel, memberModel: m?.model, director, directorRuntime: list?.director?.runtime, agentRuntime: m ? runtimes[m.agent] : null });
    const feats = featuresOf(caps, runtime);
    const props: ComposerProps = {
      draftKey: "new",
      label: t("orders.newOrder"),
      placeholder: director ? t("orders.placeholder") : t("orders.placeholderTo", { name }),
      to: members.length ? { value: m?.role ?? "director", options: toOptions, onChange: setNewTo } : undefined,
      mode: { value: feats.plan ? newMode : null, can: feats.plan, onChange: setNewMode },
      model: models ? { value: chosenModel, onChange: (v) => { setNewModel(v); saveNewModel(v); }, options: models.options, defaultName: memberDefault(m), notes: [t("orders.model.newNote")] } : undefined,
      effort: feats.effort ? { value: newEffort, onChange: setNewEffort } : null,
      permission: m ? permPick(m.role, undefined, name) : null,
      onCommand: command,
      onSent: (id) => { if (id) select({ kind: "topic", topic: id }); void load(); },
      seed,
      inputRef: box,
      hero: true,
      goal: true,
    };
    composer = <Composer {...props} />;
  }

  const head: HeadActions = { onBack: () => (view !== "topics" ? setView("topics") : setSel(null)), rail: hasRail ? { on: railOn, toggle: toggleRail } : undefined };
  const focusAt = (topic ?? group) && focused?.topic === (topic ?? group)!.id ? focused.at : null;
  const quick = members.filter((m) => m.enabled && !machineOf(m.agent)).map((m) => ({ role: m.role, name: nameIn(lang, m), on: m.role === newTo }));
  const main = showSettings ? (
    <>
      <OrdersHead onBack={() => setShowSettings(false)} backAlways>
        <span className="orders-title">{t("orders.settings")}</span>
      </OrdersHead>
      <div className="orders-scroll">
        <div className="orders-col">{list ? <OrdersSettings settings={list.settings} channels={list.channels} onSaved={() => { void load(); void loadTeam(); }} /> : <Loading />}</div>
      </div>
    </>
  ) : view === "board" ? (
    <OrdersBoard topics={list ? list.topics : null} members={members} head={head} onOpenTopic={(id) => select({ kind: "topic", topic: id })} onOpenDelegation={(tp, d) => select({ kind: "delegation", topic: tp, delegation: d })} onNewTo={newOrderTo} onChanged={() => void load()} />
  ) : view === "scheduled" ? (
    <OrdersSchedules members={members} options={team?.options ?? []} head={head} onOpenOrder={(id) => void openOrder(id)} prefill={schedulePrefill} />
  ) : sel?.kind === "newGroup" ? (
    <NewGroupCentre key="new-group" head={head} team={members} onCreated={(id) => { void load().then(() => select({ kind: "group", group: id })); }} />
  ) : group ? (
    <GroupCentre key={`g${group.id}`} group={group} messages={gdata.messages} run={groupRun} stopping={groupStopping} onStop={stopGroup} err={gdata.err} focusAt={focusAt} head={head} composer={composer} />
  ) : topic && delegation ? (
    <DelegationCentre key={`d${delegation.id}`} topic={topic} d={delegation} messages={delegate.messages} unread={delegate.unread} run={delegate.run} focusAt={focusAt} onTopic={() => select({ kind: "topic", topic: topic.id })} onChanged={load} head={head} />
  ) : topic ? (
    <TopicCentre key={`t${topic.id}`} open={open} topic={topic} messages={data.messages} imported={data.imported} orders={data.orders} known={shownDelegations} run={run} stopping={stopping} onStop={stop} err={data.err} focusAt={focusAt} head={head} composer={composer} onChanged={() => { void load(); data.reload(); }} goalEditAt={goalEditAt} note={keep && onKeep ? <KeepNote name={nameIn(lang, leadOf(topic))} onKeep={onKeep} onClose={() => setKeepOpen(false)} /> : null} />
  ) : (
    <NewCentre head={head} composer={composer} quick={quick} onQuick={setNewTo} onExample={(text) => setSeed({ text, at: Date.now() })} onSchedule={(text) => { setView("scheduled"); setSchedulePrefill({ text, at: Date.now() }); }} archivedEmpty={archived && !!list && !topics.length} extra={<FromIssue onOpened={(id) => void load().then(() => select({ kind: "topic", topic: id }))} />} />
  );

  return (
    <TeamContext.Provider value={members}>
    <Window open={open} onClose={onClose} keepMounted size="xl" head="none" className="tasks orders" title={t("orders.title")} surfaceRef={win} onEscape={onEscape}>
      <OrdersLayout
        pane={pane}
        railHidden={railHidden}
        railOver={railOver}
        side={<OrdersList topics={list?.topics ?? null} groups={groups} err={err} selection={sel} onSelect={select} archived={archived} onArchived={setArchived} sorting={list?.sorting ?? 0} settingsOn={showSettings} onSettings={() => setShowSettings((s) => !s)} view={view} onView={setView} seen={seen} query={query} onQuery={setQuery} searchRef={search} onRetry={() => void load()} />}
        main={main}
        rail={hasRail && group ? <GroupRail key={group.id} group={group} team={members} act={(p) => void p.then(() => { gdata.setActErr(""); void load(); gdata.reload(); }).catch((e) => gdata.setActErr(String((e as Error).message || e)))} err={gdata.actErr} onHide={() => setRailOver(false)} renameAt={renameAt} /> : hasRail && topic ? <OrdersRail key={topic.id} topic={topic} delegations={shownDelegations} orders={data.orders} picked={delegation?.id ?? null} pickedRun={delegation ? delegate.run : undefined} onPick={(id) => select({ kind: "delegation", topic: topic.id, delegation: id })} act={data.act} onChanged={load} err={data.actErr} onHide={() => setRailOver(false)} renameAt={renameAt} modelName={team?.options.find((o) => o.value === topic.model)?.model} canFinish={canFinish(topic, run.live)} onForked={(id) => select({ kind: "topic", topic: id })} /> : null}
        overlay={help ? <ShortcutSheet onClose={() => setHelp(false)} /> : null}
      />
    </Window>
    </TeamContext.Provider>
  );
}

const SHORTCUTS: [string, Key][] = [
  ["⌘/Ctrl K", "orders.keys.search"],
  ["Alt N", "orders.keys.new"],
  ["Alt A", "orders.keys.needs"],
  ["Alt ↑ ↓", "orders.keys.move"],
  ["Alt 1 2 3", "orders.keys.views"],
  ["/", "orders.keys.box"],
  ["Enter", "orders.keys.send"],
  ["Alt Enter", "orders.keys.queue"],
  ["Shift Enter", "orders.keys.line"],
  ["?", "orders.keys.help"],
  ["Esc", "orders.keys.escape"],
];

/** The keys, in a small sheet over the window; the Develop page passes its own rows, and a note or none. */
export function ShortcutSheet({ onClose, rows = SHORTCUTS, note = "orders.keys.slash" }: { onClose: () => void; rows?: [string, Key][]; note?: Key | null }) {
  const { t } = useLang();
  const ref = useRef<HTMLDivElement>(null);
  useEffect(() => ref.current?.focus(), []);
  return (
    <div className="orders-sheet-scrim" onClick={(e) => e.target === e.currentTarget && onClose()}>
      <div className="orders-sheet" role="dialog" aria-label={t("orders.keys.title")} tabIndex={-1} ref={ref}>
        <div className="orders-sheet-head">
          <Glyph name="keyboard" size={16} />
          <b>{t("orders.keys.title")}</b>
          <IconButton icon="close" label={t("common.close")} onClick={onClose} />
        </div>
        <dl className="orders-keys">
          {rows.map(([k, key]) => (
            <div key={key}>
              <dt>{k.split(" ").map((p, i) => <kbd key={i}>{p}</kbd>)}</dt>
              <dd>{t(key)}</dd>
            </div>
          ))}
        </dl>
        {note && <p className="orders-quiet">{t(note)}</p>}
      </div>
    </div>
  );
}

/** The two settings, and the team. */
function OrdersSettings({ settings, channels, onSaved }: { settings: Settings; channels: string[]; onSaved: () => void }) {
  const { t } = useLang();
  const [err, setErr] = useState("");
  const save = (body: Partial<Settings>) => sendJson("PUT", "/api/orders/settings", body).then(() => { setErr(""); onSaved(); }).catch((e) => setErr(String((e as Error).message || e)));
  return (
    <div className="orders-settings">
      <label>
        <span>{t("orders.topicDays")}</span>
        <select className="setselect" value={settings.topicDays} onChange={(e) => void save({ topicDays: Number(e.target.value) })}>
          {[1, 2, 3, 5, 7, 14, 30].map((d) => (
            <option key={d} value={d}>
              {t("orders.days", { n: d })}
            </option>
          ))}
        </select>
      </label>
      <label>
        <span>{t("orders.notify")}</span>
        <select className="setselect" value={settings.notify} onChange={(e) => void save({ notify: e.target.value })}>
          <option value="default">{t("orders.notifyDefault")}</option>
          {channels.filter((c) => c !== "default").map((c) => (
            <option key={c} value={c}>
              {c}
            </option>
          ))}
          <option value="off">{t("orders.notifyOff")}</option>
        </select>
      </label>
      {err && <p className="orders-err" role="alert">{err}</p>}
      <TeamSection onSaved={onSaved} />
      <IssueWatchSection />
    </div>
  );
}

type MemberChange = { role: string; title?: string; i18n?: Member["i18n"]; agent?: string; summary?: string; model?: string | null; permission?: Permission; enabled?: boolean };

/**
 * The team (docs/orders.md#team): every member with its title, what it is given, its model and
 * permission and whether the Director may use it; a member added from this Space's agents; one
 * the person added removed. Every change is one `PUT /api/team`; a refusal is shown as it came.
 */
function TeamSection({ onSaved }: { onSaved: () => void }) {
  const { t } = useLang();
  const [team, setTeam] = useState<TeamView | null>(null);
  const [err, setErr] = useState("");
  useEffect(() => {
    getJson<TeamView>("/api/team").then(setTeam).catch((e) => setErr(String((e as Error).message || e)));
  }, []);
  const put = (body: { members?: MemberChange[]; remove?: string[] }) =>
    sendJson<TeamView>("PUT", "/api/team", body)
      .then((d) => { setTeam(d); setErr(""); onSaved(); return true; })
      .catch((e) => { setErr(String((e as Error).message || e)); return false; });
  return (
    <section className="orders-team" aria-label={t("orders.team")}>
      <p className="orders-head">{t("orders.team")}</p>
      <p className="task-desc">{t("orders.team.blurb")}</p>
      {team === null && !err && <Loading small />}
      {team?.members.map((m) => <MemberRow key={`${m.role}:${m.updatedAt}`} member={m} team={team} put={put} />)}
      {team && <AddMember team={team} put={put} />}
      <p className="task-desc">{t("orders.team.rulesNote")}</p>
      <p className="task-desc">{t("orders.modelNote")}</p>
      {err && <p className="orders-err" role="alert">{err}</p>}
    </section>
  );
}

function MemberRow({ member: m, team, put }: { member: Member; team: TeamView; put: (body: { members?: MemberChange[]; remove?: string[] }) => Promise<boolean> }) {
  const { lang, t } = useLang();
  const director = m.role === "director";
  // The title is edited in the panel's language: Chinese goes to `i18n.zh`, else the plain title.
  const shownTitle = (lang === "zh" && m.i18n?.zh?.title) || m.title;
  const [title, setTitle] = useState(shownTitle);
  const [summary, setSummary] = useState(m.summary);
  const change = (patch: Omit<MemberChange, "role">) => put({ members: [{ role: m.role, ...patch }] });
  const saveTitle = () => {
    const v = title.trim();
    if (!v || v === shownTitle) return setTitle(shownTitle);
    void change(lang === "zh" ? { i18n: { ...m.i18n, zh: { ...m.i18n?.zh, title: v } } } : { title: v });
  };
  const saveSummary = () => {
    if (summary.trim() !== m.summary.trim()) void change({ summary });
  };
  const info = team.agents.find((a) => a.id === m.agent);
  const agentTitle = info?.title;
  // A member on another machine takes that machine's models; its permission applies there.
  const machine = machineOf(m.agent);
  const options = machine ? (info?.models ?? []) : team.options;
  return (
    <div className={`orders-member${m.enabled ? "" : " off"}${m.permission === "full" ? " full" : ""}`}>
      <div className="orders-member-head">
        <input className="field sm orders-member-title" value={title} aria-label={t("orders.team.title")} onChange={(e) => setTitle(e.target.value)} onBlur={saveTitle} onKeyDown={(e) => e.key === "Enter" && !imeKey(e) && (e.target as HTMLInputElement).blur()} />
        <span className="task-badge" title={m.agent}>{m.role}</span>
        {m.builtin && <span className="task-badge">{t("orders.team.builtin")}</span>}
        {m.permission === "full" && <FullMark />}
        {!m.builtin && <ConfirmButton className="btn2 sm ghost orders-member-remove" label={t("orders.team.remove")} ask={t("orders.team.removeAsk")} onConfirm={() => void put({ remove: [m.role] })} />}
      </div>
      <small className="orders-member-agent">
        {agentTitle ? `${agentTitle} · ${m.agent}` : m.agent}
        {machine && ` · ${t("orders.team.onMachine", { machine })}`}
        {machine && info?.offline && ` · ${t("orders.team.offline")}`}
        {machine && !info && ` · ${t("orders.team.gone", { machine })}`}
      </small>
      {machine && info?.unavailable && <p className="orders-warn">{info.unavailable}</p>}
      <textarea className="field sm orders-member-summary" rows={2} value={summary} placeholder={t("orders.team.summaryHint")} aria-label={t("orders.team.summary")} onChange={(e) => setSummary(e.target.value)} onBlur={saveSummary} />
      <div className="orders-member-opts">
        <label>
          <span>{t("orders.team.model")}</span>
          <select className="setselect" value={m.model ?? ""} onChange={(e) => void change({ model: e.target.value || null })}>
            <option value="">{t("orders.modelDefault")}</option>
            {m.model && !options.some((o) => o.value === m.model) && <option value={m.model}>{m.model}</option>}
            {options.map((o) => (
              <option key={o.value} value={o.value} disabled={!!o.unavailable && o.value !== m.model}>
                {o.value} · {o.model}
              </option>
            ))}
          </select>
        </label>
        <label>
          <span>{t("orders.team.permission")}</span>
          <select className="setselect" value={m.permission} onChange={(e) => void change({ permission: e.target.value as Permission })}>
            {(team.permissions?.length ? team.permissions : (["ask", "edit", "full"] as Permission[])).map((p) => (
              <option key={p} value={p}>
                {t(PERM_KEY[p])}
              </option>
            ))}
          </select>
        </label>
        {director ? (
          <span className="task-desc orders-member-always">{t("orders.team.directorAlways")}</span>
        ) : (
          <label className="orders-member-enabled">
            <input type="checkbox" checked={m.enabled} onChange={(e) => void change({ enabled: e.target.checked })} />
            <span>{t("orders.team.enabled")}</span>
          </label>
        )}
      </div>
      {m.permission === "full" && <p className="orders-warn">{t("orders.team.fullWarning", { name: shownTitle })}</p>}
      {machine && m.permission !== "ask" && <p className="orders-warn">{t("orders.team.peerTrust", { name: shownTitle, machine })}</p>}
    </div>
  );
}

/** A short lowercase role from an agent's name: `ai-design/designer` → `designer`. */
const roleOf = (agent: string) => (agent.split("/").pop() ?? "").toLowerCase().replace(/[^a-z0-9-]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 32);

function AddMember({ team, put }: { team: TeamView; put: (body: { members?: MemberChange[] }) => Promise<boolean> }) {
  const { t } = useLang();
  const [agent, setAgent] = useState("");
  const [role, setRole] = useState("");
  const [title, setTitle] = useState("");
  const [summary, setSummary] = useState("");
  const [busy, setBusy] = useState(false);
  const choices = team.agents.filter((a) => a.id !== DIRECTOR_AGENT);
  const pick = (id: string) => {
    const a = choices.find((x) => x.id === id);
    setAgent(id);
    setRole(id ? roleOf(id) : "");
    setTitle(a?.title ?? "");
    setSummary(a?.description ?? "");
  };
  const add = async () => {
    if (!agent || !role.trim() || !title.trim() || busy) return;
    setBusy(true);
    const ok = await put({ members: [{ role: role.trim(), agent, title: title.trim(), summary }] });
    setBusy(false);
    if (ok) pick("");
  };
  return (
    <div className="orders-member orders-add">
      <label>
        <span>{t("orders.team.add")}</span>
        <select className="setselect" value={agent} onChange={(e) => pick(e.target.value)}>
          <option value="">{t("orders.team.pickAgent")}</option>
          {choices.filter((a) => !a.peer).map((a) => (
            <option key={a.id} value={a.id}>
              {a.title} · {a.id}
            </option>
          ))}
          {[...new Set(choices.filter((a) => a.peer).map((a) => a.peer!))].map((peer) => (
            <optgroup key={peer} label={t("orders.team.machineGroup", { machine: peer })}>
              {choices.filter((a) => a.peer === peer).map((a) => (
                <option key={a.id} value={a.id} disabled={!!a.offline || !!a.unavailable} title={a.unavailable}>
                  {a.title} · {a.id}{a.offline ? ` (${t("orders.team.offline")})` : a.unavailable ? ` (${t("orders.team.unavailable")})` : ""}
                </option>
              ))}
            </optgroup>
          ))}
        </select>
      </label>
      {agent && (
        <>
          <div className="orders-member-opts">
            <label>
              <span>{t("orders.team.role")}</span>
              <input className="field sm orders-add-role" value={role} placeholder="designer" aria-describedby="orders-role-hint" onChange={(e) => setRole(e.target.value.toLowerCase())} />
            </label>
            <label>
              <span>{t("orders.team.title")}</span>
              <input className="field sm" value={title} onChange={(e) => setTitle(e.target.value)} />
            </label>
          </div>
          <small id="orders-role-hint" className="orders-member-agent">{t("orders.team.roleHint")}</small>
          <textarea className="field sm orders-member-summary" rows={2} value={summary} placeholder={t("orders.team.summaryHint")} aria-label={t("orders.team.summary")} onChange={(e) => setSummary(e.target.value)} />
          <div className="orders-order-actions">
            <button type="button" className="btn2 sm primary" disabled={busy || !role.trim() || !title.trim()} onClick={() => void add()}>
              {t("orders.team.addButton")}
            </button>
            <button type="button" className="btn2 sm" onClick={() => pick("")}>
              {t("common.cancel")}
            </button>
          </div>
        </>
      )}
    </div>
  );
}
