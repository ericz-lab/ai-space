import { LongWords } from "./LongWords.tsx";
import { mdHtml, BARE_URL, trimUrl, type MdOptions } from "./chat-markdown.ts";
import { savesFile } from "./reply-file.ts";
import { addChatImages, imageURL, leftWords, type ChatImage } from "./chat-images.ts";
import { applyJobs, ChatSteps, historySteps, ReplyActivity, statusVars, stepGroups, type ChatJob, type ChatStep, type HistoryStep } from "../space/agents/steps.ts";
import { submitsChat } from "./ime-keys.ts";
import { JobsBadge, NoticeStep, ToolGroup, WorkStep } from "./ChatToolRow.tsx";
import { Glyph } from "./Glyph.tsx";
import { ApprovalStep, DelegationResult, DelegationStep, QuestionStep } from "./ChatWork.tsx";
import type { ApprovalScope } from "../space/runtimes/types.ts";
import { agentPath, followRun, historyBeforeRun, postAnswer, steerRun, stopRunAt } from "./run-follow.ts";
import { parseResultHeader } from "../space/agents/delegation-view.ts";
import { cardApp, ChatCards, type ShownCard } from "./ChatCards.tsx";
import type { Card } from "../space/agents/cards.ts";
import { browserZone } from "./shortcuts.ts";
import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { type AgentGroup, conversationTabs, groupAgents, groupKeyOf, groupOf, preferredMachine, rememberMachine } from "./agent-groups.ts";
import { type AgentInfo, type AppInfo, type ChatSession, getJson, isImgIcon, peerApi, sendJson, type ChatRun, type MachineInventory, type SessionHit } from "./api.ts";
import { relTime } from "./format.ts";
import { Latest } from "./latest.ts";
import { ChatSearch } from "./ChatSearch.tsx";
import { ChoiceOption, SavedChoice } from "./model-choices.tsx";
import { chatPermOfTeam, queuedChatTurn, teamMemberOf, teamPermOfChat, type QueuedChatTurn, type TeamPermissionMember } from "./chat-request.ts";
import { localized, useLang } from "./i18n.ts";
import { chatHref, withDraft } from "./panel-link.ts";
import { IconButton, Window } from "./Window.tsx";
import { EmptyState, Notice } from "./States.tsx";
import { AnswerLost, postOf, sendOnce } from "./send-once.ts";
import { stored } from "./storage.ts";
import { type AssistantOptionsAnswer, type AssistantPick, forgetLegacy, legacyPick, pickFor } from "./assistant-choice.ts";
import { watchWhileVisible } from "./watch-stream.ts";

// Chat window (a floating panel). The server streams the runtime's stream-json events over SSE.
// - Every turn is a background run on the server (docs/panel.md#chat): closing or refreshing the page
//   does not stop it. On load, each agent's running or recently ended run is restored and followed.
// - Mounted permanently (closing only slides it away) so conversations and session ids survive.
// - Conversations are keyed by agent id and run in parallel: each has its own queue and in-flight turn;
//   the sidebar lists the agents (a busy one shows a pulsing dot) and the shown agent's recent sessions;
//   on a phone it gives way to the avatar bar and the history button.
// - Text and tool events render independently, in order; a turn being followed shows every call,
//   while a past session restored from its transcript folds each run of calls into one line.
// - A message sent while a turn runs goes into that turn (docs/runtimes.md#live-chat): the agent reads
//   it after its current step. A runtime that cannot take it (no live chat, or the turn just ended)
//   gets it queued in the page and sent next, in order. ⏹ stops the current run.
// - An action the permission tier does not cover waits for the person: an approval card in the reply.
// - Model and write-permission tier are picked in the header. The runtime/model pick is kept by the Space, one per
//   app agent (docs/assistant.md#choices-and-options), so every device and the app's assistant widget share it; the
//   permission tier (and an older peer's Claude model) stays in localStorage.
// - Background work (docs/runtimes.md#background-work): one stream per space (`GET …/agents/watch`) says
//   when an agent starts a turn by itself to answer a background job's report; the conversation it
//   belongs to attaches to it like to any run. The same stream carries each conversation's job list:
//   the header's badge, and the end of a Monitor or background command row.
// - A turn started elsewhere on a shown session (an order's, a delegation's result) is followed too,
//   after the session's transcript up to it is read again; one that ended unseen reloads the transcript.
// - For a member of the team (docs/orders.md#team) the permission menu is the team's setting.

// User messages render as text; URLs inside become links without HTML injection.
const linkNodes = (text: string) =>
  String(text)
    .split(new RegExp(`(${BARE_URL.source})`))
    .map((part, i) =>
      i % 2 ? (
        <a key={i} href={trimUrl(part)} target="_blank" rel="noopener noreferrer">
          {part}
        </a>
      ) : (
        part
      ),
    );

type Tool = { name: string; hint: string };
const toolHint = (input: Record<string, unknown> = {}) => {
  const v = input.command || input.file_path || input.pattern || input.url || input.path || input.query || "";
  return String(v).replace(/\s+/g, " ").slice(0, 42);
};

const Ava = ({ icon, fallback = "✨" }: { icon?: string; fallback?: string }) => (isImgIcon(icon) ? <img src={icon} alt="" /> : <>{icon || fallback}</>);

type Msg = { role: "user"; text: string; images?: ChatImage[] } | { role: "ai"; text: string; tools: Tool[]; denied: string[]; steps?: ChatStep[]; note?: string; status?: string | null; live?: boolean; pending?: string[]; historic?: boolean; background?: boolean; cards?: ShownCard[] };
/** `forkOf`: the person chose Fork: the next message starts a fork of this session (docs/sessions.md#fork). */
type Conv = { agent: AgentInfo | null; msgs: Msg[]; sid: string | null; busy: boolean; queued: number; jobs?: ChatJob[]; forkOf?: string };
/** A message of a restored transcript; `steps` keeps the assistant's text and tool calls in order. */
type HistoryMessage = { role: "user"; text: string; images?: ChatImage[] } | { role: "ai"; text: string; tools: Tool[]; steps?: HistoryStep[]; cards?: Card[] };
const fromHistory = (m: HistoryMessage): Msg => {
  if (m.role === "user") return m;
  const { steps, cards, ...rest } = m;
  // A restored card has no token: it shows its items' state, read-only (docs/chat-cards.md).
  return { ...rest, denied: [], historic: true, ...(steps?.length ? { steps: historySteps(steps) } : {}), ...(cards?.length ? { cards: cards.map((card, index) => ({ card, index })) } : {}) };
};
/** A message of an old conversation the search index kept only the place of (src/space/agents/search.ts `stored`): there is nothing to show. */
const wordless = (m: Msg) => m.role === "ai" && !!m.historic && !m.live && !m.text?.trim() && !m.steps?.length && !m.cards?.length && !m.note && !m.background;
const EMPTY_CONV: Conv = { agent: null, msgs: [], sid: null, busy: false, queued: 0 };
/** What a new turn names of its conversation: the session it resumes, or the one it forks. */
const turnSession = (c: Conv | undefined): { sessionId?: string; fork?: true } => (c?.forkOf ? { sessionId: c.forkOf, fork: true } : { sessionId: c?.sid || undefined });
/** The turn a conversation is following: its run (once the server named it) and the stream's abort. */
type Active = { ctrl: AbortController; typer: { target: string }; base: string; runId: string | null; stopRequested: boolean; elsewhere?: boolean };
/** `attach`: runs the agent started by itself while a turn was being followed, followed next. */
type Runner = { queue: QueuedChatTurn[]; attach: { base: string; source: TurnSource }[]; running: boolean; active: Active | null };
/**
 * A turn to follow: a new message, or a run on the server (`background`: one the agent started by
 * itself; `elsewhere`: one started outside this window, an order's say, which leaving the
 * conversation detaches from without stopping).
 */
type TurnSource = { kind: "new"; turn: QueuedChatTurn } | { kind: "attach"; runId: string; background?: boolean; elsewhere?: boolean };
/** What `GET …/watch` sends (docs/runtimes.md#background-work). */
type WatchNews = { type: "run"; run: ChatRun } | { type: "jobs"; agent?: string; sessionId: string; jobs: ChatJob[] };
/** Runs that ended this long ago (seconds) still come back after a page load. */
const RESTORE_RECENT_S = 1800;
/** After a watch stream reopens, how long its replay of the job lists has to arrive (it is sent first, at once). */
const RESYNC_SETTLE_MS = 2000;

/**
 * Stop a run on the server; before the server has named it, the stop is sent as soon as it does.
 * Rejects when the stop did not reach the server: the caller that shows it says so.
 */
async function stopRun(a: Active): Promise<void> {
  if (!a.runId) {
    a.stopRequested = true;
    return;
  }
  await stopRunAt(a.base, a.runId);
}

/** A question from the home screen's box; a new `id` sends `text` once. */
export type Ask = { id: number; text: string; intentId?: string };
/** Text from a link into the panel (panel-link.ts); a new `id` adds it to the message field, unsent. */
export type Draft = { id: number; text: string };

export default function Chat({ open, agent, agents = [], apps = [], onClose, onSwitch, newTab, session, ask, draft, onTurnSettled }: { open: boolean; agent: AgentInfo; agents?: AgentInfo[]; /** The panel's apps, for the icon and name heading a chat card. */ apps?: AppInfo[]; onClose: () => void; onSwitch?: (a: AgentInfo) => void; /** Shows the button that opens this chat as a page in a new tab. */ newTab?: boolean; /** A session of the agent to resume once shown (a chat page opened from a conversation). */ session?: string; ask?: Ask | null; draft?: Draft | null; onTurnSettled?: () => void }) {
  const { lang, t } = useLang();
  // Status lines are written into the message state while a turn streams, so they read `t` through a
  // ref: a language change mid-turn applies from the next status on.
  const tRef = useRef(t);
  tRef.current = t;
  const settledRef = useRef(onTurnSettled);
  settledRef.current = onTurnSettled;
  const [convs, setConvs] = useState<Record<string, Conv>>({});
  // What is being typed belongs to its agent, as the attached pictures do: switching agent neither
  // carries a half-written message over nor loses it.
  const [inputDrafts, setInputDrafts] = useState<Record<string, string>>({});
  const input = inputDrafts[agent.id] ?? "";
  const setInput = (next: string | ((cur: string) => string)) => setInputDrafts((d) => ({ ...d, [agent.id]: typeof next === "function" ? next(d[agent.id] ?? "") : next }));
  // Which conversations were told to stop, and one whose stop did not reach the Space.
  const [stopping, setStopping] = useState<Record<string, boolean>>({});
  const [stopFailed, setStopFailed] = useState("");
  const [histFailed, setHistFailed] = useState(false);
  const [imageDrafts, setImageDrafts] = useState<Record<string, ChatImage[]>>({});
  const [imageError, setImageError] = useState("");
  const [readingImages, setReadingImages] = useState(false);
  const readingImagesRef = useRef(false);
  const fileRef = useRef<HTMLInputElement>(null);
  const [stick, setStick] = useState(true); // stick to the bottom unless the user scrolled up
  const [model, setModel] = useState(stored.get("chat-model") || "");
  // The runtime/model pick is the Space's, one per app agent whatever the machine (docs/assistant.md#choices-and-options):
  // read per agent group, null for no pick; until it is read, the pick this browser kept before is used.
  const [serverChoices, setServerChoices] = useState<Record<string, AssistantPick | null>>({});
  const choicesRef = useRef<Record<string, AssistantPick | null>>({});
  const [modelSaveError, setModelSaveError] = useState("");
  const putChoices = (next: Record<string, AssistantPick | null>) => {
    choicesRef.current = next;
    setServerChoices(next);
  };
  const baseChoice = (a: AgentInfo) => pickFor(choicesRef.current, a);
  // Picks made here while the Space's was being read: that answer is older and does not replace them.
  const picksMadeRef = useRef(0);
  /** Keep a pick for `a`'s agent on `a`'s machine; `quiet`: one taken from a past session, whose refusal is not shown. */
  const saveBaseChoice = (a: AgentInfo, value: string, quiet = false) => {
    picksMadeRef.current++;
    const machine = a.peer ?? "";
    putChoices({ ...choicesRef.current, [groupKeyOf(a)]: machine || value ? { machine, model: value } : null });
    sendJson<AssistantOptionsAnswer>("PUT", "/api/assistant/choice", { app: a.app, agent: a.name, machine, model: value })
      .then(() => setModelSaveError(""))
      .catch((e) => { if (!quiet) setModelSaveError(tRef.current("chat.modelSaveFailed", { error: (e as Error).message })); });
  };
  const [perm, setPerm] = useState(stored.get("chat-perm") || ""); // '' read-only | acceptEdits | bypassPermissions
  const [hist, setHist] = useState<ChatSession[] | null>(null); // null = history panel closed
  const histRef = useRef(hist);
  histRef.current = hist;
  // The sidebar's recent sessions of the shown agent; refreshed when it changes and when a turn ends.
  // Kept with the agent they were read for: another agent's never show, also when its own cannot be read.
  const [recentOf, setRecentOf] = useState<{ key: string; sessions: ChatSession[]; failed: boolean } | null>(null);
  const recent = recentOf?.key === agent.id ? recentOf.sessions : null;
  const modelRef = useRef(model);
  const permRef = useRef(perm);
  useEffect(() => {
    modelRef.current = model;
  }, [model]);
  useEffect(() => {
    permRef.current = perm;
  }, [perm]);
  // A member of the team (docs/orders.md#team) has one permission, the team's: the turns orders and
  // delegations start use it, so for such an agent the menu shows it, a change writes the team, and
  // a message typed here is sent with it. Unreadable (a caller that is not the owner): the menu alone.
  const [team, setTeam] = useState<TeamPermissionMember[] | null>(null);
  const teamRef = useRef(team);
  teamRef.current = team;
  const [permError, setPermError] = useState("");
  useEffect(() => {
    if (!open) return;
    let live = true;
    getJson<{ members: TeamPermissionMember[] }>("/api/team").then((d) => { if (live) setTeam(d.members); }).catch(() => {});
    return () => { live = false; };
  }, [open]);
  /** The permission mode a turn of `a` is sent with: the team's for a member, else the menu's. */
  const turnPerm = (a: AgentInfo) => {
    const m = teamMemberOf(teamRef.current, a);
    return m ? chatPermOfTeam(m.permission) : permRef.current;
  };
  /** Write a member's permission to the team; false when the team refused it (the reason is shown). */
  const setMemberPerm = async (m: TeamPermissionMember, mode: string): Promise<boolean> => {
    try {
      const d = await sendJson<{ members: TeamPermissionMember[] }>("PUT", "/api/team", { members: [{ role: m.role, permission: teamPermOfChat(mode) }] });
      teamRef.current = d.members;
      setTeam(d.members);
      setPermError("");
      return true;
    } catch (e) {
      setPermError(tRef.current("chat.permTeamFailed", { error: (e as Error).message }));
      return false;
    }
  };
  const convsRef = useRef(convs);
  useEffect(() => {
    convsRef.current = convs;
  }, [convs]);
  const bodyRef = useRef<HTMLDivElement>(null);
  const inputRef = useRef<HTMLTextAreaElement>(null);
  useLayoutEffect(() => {
    const input = inputRef.current;
    if (!input || !open) return;
    const resize = () => {
      input.style.height = "auto";
      input.style.height = `${Math.min(160, input.scrollHeight + 2)}px`;
    };
    resize();
    let width = input.clientWidth;
    const observer = new ResizeObserver(() => {
      if (input.clientWidth !== width) { width = input.clientWidth; resize(); }
    });
    observer.observe(input);
    return () => observer.disconnect();
  }, [input, open]);
  const runnersRef = useRef<Record<string, Runner>>({});
  const runner = (k: string): Runner => (runnersRef.current[k] ||= { queue: [], attach: [], running: false, active: null });
  // Unmounted (a host closed the chat page it showed): its streams are let go; the turns run on, as when a browser's tab closes.
  useEffect(
    () => () => {
      for (const r of Object.values(runnersRef.current)) r.active?.ctrl.abort();
    },
    [],
  );

  const key = agent.id;
  // The same agent on several machines: one entry in the agents list, and a machine menu in the
  // header; each machine keeps its own conversation under its own id (agent-groups.ts).
  const groups = useMemo(() => groupAgents(agents), [agents]);
  const group: AgentGroup = groupOf(groups, agent) ?? { key: groupKeyOf(agent), primary: agent, machines: [agent] };
  const machines = group.machines.some((m) => m.id === agent.id) ? group.machines : [agent, ...group.machines];
  // Which agent CLIs each machine has, for the machine menu (docs/model-machines.md#inventory); read when there is a choice.
  const [inventory, setInventory] = useState<MachineInventory[]>([]);
  const several = machines.length > 1;
  useEffect(() => {
    if (!several || !open) return;
    let live = true;
    getJson<{ machines: MachineInventory[] }>("/api/model/inventory").then((d) => { if (live) setInventory(d.machines); }).catch(() => {});
    return () => { live = false; };
  }, [several, open, group.key]);
  const machineLabel = (m: AgentInfo) => {
    const row = inventory.find((r) => r.machine === (m.peer ?? ""));
    const clis = row?.clis.filter((c) => c.installed && c.signedIn !== false).map((c) => c.cli) ?? [];
    return `${m.peer ?? t("chat.thisMachine")}${clis.length ? ` · ${clis.join(", ")}` : ""}${m.stale ? ` (${t("chat.machineOffline")})` : ""}`;
  };
  const pickMachine = (peer: string) => {
    const m = machines.find((x) => (x.peer ?? "") === peer);
    if (!m || m.id === key || m.stale) return;
    rememberMachine(group.key, m.peer);
    onSwitch?.(m);
  };
  const images = imageDrafts[key] ?? [];
  const addImages = async (files: File[]) => {
    if (!files.length || readingImagesRef.current) return;
    readingImagesRef.current = true;
    setReadingImages(true);
    setImageError("");
    try {
      const { added, left } = await addChatImages(files, images);
      setImageDrafts((drafts) => ({ ...drafts, [key]: [...(drafts[key] ?? []), ...added] }));
      setImageError(leftWords(left, t));
    }
    finally { readingImagesRef.current = false; setReadingImages(false); }
  };
  const conv = convs[key] || EMPTY_CONV;
  const patch = (k: string, fn: (v: Conv) => Conv) => setConvs((c) => ({ ...c, [k]: fn(c[k] || { ...EMPTY_CONV }) }));
  const base = agentPath(`${agent.app}/${agent.name}`, agent.peer);
  // A picture the agent names by its path on its machine, and a file it links to, fetched through its conversation (docs/panel.md#chat).
  const shownSid = conv.sid;
  const md: MdOptions = shownSid ? {
    localImage: (path) => `${base}/sessions/${encodeURIComponent(shownSid)}/image?path=${encodeURIComponent(path)}`,
    localFile: (path) => `${base}/sessions/${encodeURIComponent(shownSid)}/file?path=${encodeURIComponent(path)}`,
  } : {};
  const selectedBaseModel = pickFor(serverChoices, agent);
  // The group's pick from the Space; the first time it has none, this browser's earlier pick is moved there once.
  useEffect(() => {
    if (!open) return;
    let live = true;
    const variants = machines;
    const picksMade = picksMadeRef.current;
    getJson<AssistantOptionsAnswer>(`/api/assistant/options?app=${encodeURIComponent(agent.app)}&agent=${encodeURIComponent(agent.name)}`)
      .then(async (d) => {
        if (!live || picksMadeRef.current !== picksMade) return;
        const legacy = legacyPick(variants, agent);
        if (d.choice || !legacy) {
          putChoices({ ...choicesRef.current, [group.key]: d.choice ? { machine: d.choice.machine, model: d.choice.model } : null });
          forgetLegacy(variants);
          return;
        }
        try {
          const m = await sendJson<AssistantOptionsAnswer>("PUT", "/api/assistant/choice", { app: agent.app, agent: agent.name, machine: legacy.machine, model: legacy.model });
          if (live) putChoices({ ...choicesRef.current, [group.key]: m.choice ? { machine: m.choice.machine, model: m.choice.model } : null });
          forgetLegacy(variants);
        } catch (e) {
          // The Space refused the old pick (no longer offered): it is dropped. Unreachable: tried again next time.
          if (!(e instanceof TypeError)) forgetLegacy(variants);
          if (live && !(e instanceof TypeError)) putChoices({ ...choicesRef.current, [group.key]: null });
        }
      })
      .catch(() => {});
    return () => { live = false; };
  }, [open, group.key]);
  const pickBaseModel = (value: string) => {
    const previousRuntime = (selectedBaseModel || agent.runtime).split("/")[0];
    const nextRuntime = (value || agent.runtime).split("/")[0];
    if (previousRuntime !== nextRuntime) {
      patch(key, (v) => ({ ...v, msgs: [], sid: null, jobs: undefined, forkOf: undefined }));
      setHist(null);
    }
    saveBaseChoice(agent, value);
  };

  useEffect(() => {
    patch(key, (v) => ({ ...v, agent }));
  }, [agent]);

  useEffect(() => {
    setHist(null);
    setStick(true);
    inputRef.current?.focus();
  }, [key]);

  useEffect(() => {
    if (stick) bodyRef.current?.scrollTo(0, 1e9);
  }, [conv.msgs, stick]);

  const onScroll = () => {
    const el = bodyRef.current;
    if (el) setStick(el.scrollHeight - el.scrollTop - el.clientHeight < 60);
  };
  const toLatest = () => {
    bodyRef.current?.scrollTo({ top: 1e9, behavior: "smooth" });
    setStick(true);
  };
  const pickModel = (e: React.ChangeEvent<HTMLSelectElement>) => {
    setModel(e.target.value);
    modelRef.current = e.target.value;
    stored.set("chat-model", e.target.value);
  };
  const pickPerm = (e: React.ChangeEvent<HTMLSelectElement>) => {
    const m = teamMemberOf(teamRef.current, agent);
    if (m) return void setMemberPerm(m, e.target.value);
    setPerm(e.target.value);
    permRef.current = e.target.value;
    stored.set("chat-perm", e.target.value);
  };

  // One turn: append an AI bubble to the agent's conversation and fill it from the run's SSE stream.
  // The turn is a background run on the server: a new one is started by POST /chat, a restored one
  // is attached by id. A dropped stream reattaches after the last event seen; only ⏹ stops the run.
  const runTurn = async (turnKey: string, chatBase: string, source: TurnSource) => {
    let aiIdx = -1;
    const background = source.kind === "attach" && !!source.background;
    patch(turnKey, (v) => {
      aiIdx = v.msgs.length;
      return { ...v, msgs: [...v.msgs, { role: "ai", text: "", tools: [], denied: [], status: tRef.current(source.kind === "new" ? "chat.starting" : background ? "chat.backgroundReply" : "chat.reconnecting"), live: true, ...(background ? { background } : {}) }] };
    });
    const upd = (fn: (m: Extract<Msg, { role: "ai" }>) => Msg) =>
      patch(turnKey, (v) => {
        const cur = v.msgs[aiIdx];
        if (aiIdx < 0 || !cur || cur.role !== "ai") return v;
        const m = v.msgs.slice();
        m[aiIdx] = fn(cur);
        return { ...v, msgs: m };
      });
    const typer = { target: "" };
    const steps = new ChatSteps();
    const activity = new ReplyActivity();
    const setTarget = (text: string) => {
      typer.target = text;
      upd((x) => ({ ...x, text }));
    };
    const setNote = (note: string) => upd((x) => ({ ...x, note }));
    const ctrl = new AbortController();
    const active: Active = { ctrl, typer, base: chatBase, runId: source.kind === "attach" ? source.runId : null, stopRequested: false, elsewhere: source.kind === "attach" && !!source.elsewhere };
    runner(turnKey).active = active;
    // The session the runtime names: a fork's own once it has started.
    const setSid = (sid: string) => patch(turnKey, (v) => ({ ...v, sid, forkOf: undefined }));
    let acc = ""; // finished text of this turn (tool calls split it into several assistant messages)
    let streamed = ""; // delta of the current message
    const seenTools = new Set<string>();
    const toolNames = new Map<string, string>();
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const handle = (ev: any) => {
      steps.apply(ev);
      const snapshot = steps.snapshot();
      upd((x) => ({ ...x, steps: snapshot }));
      const status = activity.next(ev, snapshot);
      if (status !== undefined) upd((x) => ({ ...x, status: status && tRef.current(status.key, statusVars(status)) }));
      if (ev.type === "cards" && Array.isArray(ev.cards)) {
        // What a tool did, checked by ai-space (docs/chat-cards.md); the token lets this reply's cards act.
        const shown: ShownCard[] = ev.cards.map((card: Card, index: number) => ({ card, index, ...(typeof ev.token === "string" ? { token: ev.token } : {}) }));
        upd((x) => ({ ...x, cards: [...(x.cards ?? []), ...shown] }));
      } else if (ev.type === "steer") {
        // The agent read a message added to the turn: it is a step now, no longer waiting.
        upd((x) => {
          const pending = x.pending ?? [];
          const at = pending.findIndex((p) => p.trim() === String(ev.text ?? "").trim());
          return { ...x, pending: pending.filter((_, i) => i !== (at >= 0 ? at : 0)) };
        });
      } else if (ev.type === "approval_request") {
        upd((x) => ({ ...x, status: tRef.current(ev.questions?.length ? "chat.waitingAnswer" : "chat.waitingApproval") }));
      } else if (ev.type === "system" && ev.subtype === "init") {
        setSid(ev.session_id);
        upd((x) => ({ ...x, status: tRef.current("chat.thinkingModel", { model: ev.model || "claude" }) }));
      } else if (ev.type === "stream_event" && ev.event?.delta?.type === "text_delta") {
        streamed += ev.event.delta.text;
        setTarget(acc + streamed);
      } else if (ev.type === "assistant") {
        const blocks: { type: string; text?: string; id?: string; name?: string; input?: Record<string, unknown> }[] = ev.message?.content || [];
        const txt = blocks
          .filter((b) => b.type === "text")
          .map((b) => b.text)
          .join("");
        if (txt) {
          acc += (acc ? "\n\n" : "") + txt;
          streamed = "";
          setTarget(acc);
        }
        for (const b of blocks)
          if (b.type === "tool_use" && b.id && !seenTools.has(b.id)) {
            seenTools.add(b.id);
            toolNames.set(b.id, b.name || "tool");
            upd((x) => ({ ...x, tools: [...x.tools, { name: b.name || "tool", hint: toolHint(b.input) }] }));
          }
      } else if (ev.type === "user") {
        // Tool results: a call the headless run was not allowed to make comes back as an error; show it.
        // The CLI words it as "requires approval" for commands and "permission … denied" for edits.
        for (const b of ev.message?.content || []) {
          if (b.type !== "tool_result" || !b.is_error) continue;
          const rtxt = typeof b.content === "string" ? b.content : Array.isArray(b.content) ? b.content.map((c: { text?: string }) => c.text || "").join(" ") : "";
          if (/requires approval|permission|granted|denied/i.test(rtxt)) {
            const name = toolNames.get(b.tool_use_id) || "tool";
            upd((x) => (x.denied.includes(name) ? x : { ...x, denied: [...x.denied, name] }));
          }
        }
      } else if (ev.type === "result") {
        if (ev.session_id) setSid(ev.session_id);
        if (ev.is_error) setNote(String(ev.result || ev.subtype || tRef.current("chat.wentWrong")));
      } else if (ev.type === "error") {
        const note = ev.status === "stopped" ? tRef.current("chat.interrupted") : `⚠️ ${ev.error}`;
        setNote(note);
      }
    };
    // A dropped stream reattaches after the last event seen (followRun), the status saying so.
    try {
      await followRun(chatBase, active.runId, handle, {
        signal: ctrl.signal,
        ...(source.kind === "new"
          ? {
              start: (signal) =>
                sendOnce(postOf(`${chatBase}/chat`, { ...source.turn, ...turnSession(convsRef.current[turnKey]) }), { signal, onLost: () => upd((x) => ({ ...x, status: tRef.current("chat.reconnecting") })) }),
            }
          : {}),
        onResponse: (runId) => {
          active.runId ||= runId;
          // This window's own turn: its news on the watch stream is not a turn started elsewhere.
          if (active.runId) attachedRef.current.add(active.runId);
          if (active.stopRequested) void stopRun(active).catch(() => {});
        },
        onRetry: () => upd((x) => ({ ...x, status: tRef.current("chat.reconnecting") })),
        lost: () => tRef.current("chat.streamLost"),
      });
    } catch (e) {
      const err = e as Error;
      if (err.name === "AbortError") setNote(tRef.current("chat.detached"));
      else setNote(`⚠️ ${err instanceof AnswerLost ? tRef.current("chat.mayHave") : err.message || err}`);
    }
    steps.finish();
    const snapshot = steps.snapshot();
    if (!typer.target && !snapshot.length) typer.target = tRef.current("chat.noOutput");
    upd((x) => ({ ...x, text: typer.target, steps: snapshot, status: null, live: false, pending: [] }));
    if (runner(turnKey).active === active) runner(turnKey).active = null;
    settledRef.current?.();
  };

  const drain = async (k: string, chatBase: string, first?: TurnSource) => {
    const r = runner(k);
    if (r.running) return;
    r.running = true;
    patch(k, (v) => ({ ...v, busy: true }));
    if (first) await runTurn(k, chatBase, first);
    while (r.queue.length || r.attach.length) {
      // A turn the agent started by itself runs now; the person's next message would wait for it anyway.
      const attach = r.attach.shift();
      if (attach) {
        await runTurn(k, attach.base, attach.source);
        continue;
      }
      const turn = r.queue.shift()!;
      const queued = r.queue.length; // read before the lazy state update runs
      patch(k, (v) => ({ ...v, queued }));
      await runTurn(k, chatBase, { kind: "new", turn });
    }
    r.running = false;
    patch(k, (v) => ({ ...v, busy: false, queued: 0 }));
  };

  // After a page load: the latest run of each agent that is still going, or ended in the last half
  // hour, comes back as that agent's conversation: the session's earlier turns from its transcript,
  // the run's message, then its events replayed and followed live.
  const restoreRuns = async (list: AgentInfo[]) => {
    const peers = [...new Set(list.map((a) => a.peer).filter((p): p is string => !!p))];
    const sources = [undefined, ...peers];
    const found = await Promise.all(
      sources.map((peer) =>
        getJson<{ runs: ChatRun[] }>(peerApi(peer, `/agents/runs?recent=${RESTORE_RECENT_S}`))
          .then((j) => j.runs.map((run) => ({ peer, run })))
          .catch(() => []),
      ),
    );
    const latest = new Map<string, { agent: AgentInfo; run: ChatRun }>();
    for (const { peer, run } of found.flat()) {
      const a = list.find((x) => (x.peer ?? undefined) === peer && `${x.app}/${x.name}` === run.agent);
      if (a && !latest.has(a.id)) latest.set(a.id, { agent: a, run }); // newest first
    }
    for (const { agent: a, run } of latest.values()) {
      const k = a.id;
      if (runner(k).running || convsRef.current[k]?.msgs.length) continue;
      const b = agentPath(`${a.app}/${a.name}`, a.peer);
      let history: Msg[] = [];
      if (run.sessionId) {
        try {
          const j = await getJson<{ messages: HistoryMessage[] }>(`${b}/sessions/${encodeURIComponent(run.sessionId)}`);
          history = j.messages.map(fromHistory);
          // The transcript may already hold this turn: cut it at the run's own message.
          history = historyBeforeRun(history, run.message);
        } catch {
          /* no transcript: the run alone */
        }
      }
      if (runner(k).running || convsRef.current[k]?.msgs.length) continue;
      attachedRef.current.add(run.id);
      // A turn the agent started by itself has no message of the person's; one that has ended is in the transcript already.
      if (run.trigger === "background") {
        patch(k, (v) => ({ ...v, agent: v.agent || a, msgs: history, sid: run.sid ?? run.sessionId }));
        if (run.status === "running") void drain(k, b, { kind: "attach", runId: run.id, background: true });
        continue;
      }
      patch(k, (v) => ({ ...v, agent: v.agent || a, msgs: [...history, { role: "user", text: run.message }], sid: run.sid ?? run.sessionId }));
      void drain(k, b, { kind: "attach", runId: run.id });
    }
  };
  const restoredRef = useRef(false);
  useEffect(() => {
    if (restoredRef.current || !agents.length) return;
    restoredRef.current = true;
    void restoreRuns(agents);
  }, [agents]);

  // Background work: the runs agents start by themselves, and their conversations' jobs.
  const attachedRef = useRef(new Set<string>());
  const agentsRef = useRef(agents);
  agentsRef.current = agents;
  const onNews = (peer: string | undefined, news: WatchNews) => {
    if (news.type === "jobs") jobsSeenRef.current.get(peer ?? "")?.add(news.sessionId);
    const agentId = news.type === "run" ? news.run.agent : news.agent;
    const candidates = [...agentsRef.current, ...Object.values(convsRef.current).flatMap((c) => (c.agent ? [c.agent] : []))];
    const a = candidates.find((x) => (x.peer ?? undefined) === peer && `${x.app}/${x.name}` === agentId);
    if (!a) return;
    const k = a.id;
    const conv = convsRef.current[k];
    if (!conv?.sid) return;
    if (news.type === "jobs") {
      if (news.sessionId !== conv.sid) return;
      patch(k, (v) => ({ ...v, jobs: news.jobs, msgs: v.msgs.map((m) => (m.role === "ai" && m.steps && !m.live ? { ...m, steps: applyJobs(m.steps, news.jobs) } : m)) }));
      return;
    }
    const run = news.run;
    const sid = conv.sid;
    if (run.sessionId !== sid && run.sid !== sid) return;
    if (attachedRef.current.has(run.id)) return;
    const b = agentPath(`${a.app}/${a.name}`, a.peer);
    if (run.status !== "running") {
      // A turn on this conversation that started and ended without this window following it (its
      // start went by unseen): the transcript, which now holds it, replaces what is shown.
      if (runner(k).running) return;
      attachedRef.current.add(run.id);
      void readTranscript(b, sid).then((history) => {
        if (history && convsRef.current[k]?.sid === sid && !runner(k).running) patch(k, (v) => ({ ...v, msgs: history }));
      });
      return;
    }
    // A turn of the person's while this window follows one is this window's own (the session runs one turn at a time).
    if (run.trigger !== "background" && run.trigger !== "delegation" && runner(k).running) return;
    attachedRef.current.add(run.id);
    void followElsewhere(k, b, sid, run);
  };

  /** A session's transcript as messages; null when it cannot be read. */
  const readTranscript = async (b: string, sid: string): Promise<Msg[] | null> => {
    try {
      return (await getJson<{ messages: HistoryMessage[] }>(`${b}/sessions/${encodeURIComponent(sid)}`)).messages.map(fromHistory);
    } catch {
      return null;
    }
  };
  // A turn started elsewhere on an open conversation's session: an order's (docs/orders.md), the
  // agent answering a background job, or a delegation's result delivered to it
  // (docs/orders.md#the-result-comes-back). What is shown may be older than the session (a turn
  // came and went unseen), so the transcript up to the run's own message is read first, then the
  // run's message and its events. A turn the agent started by itself has no message to cut the
  // transcript at; it, and a turn arriving while this window follows another, goes after what is shown.
  const followElsewhere = async (k: string, b: string, sid: string, run: ChatRun) => {
    const background = run.trigger === "background";
    const source: TurnSource = { kind: "attach", runId: run.id, background, elsewhere: !background };
    const history = background || runner(k).running ? null : await readTranscript(b, sid);
    if (convsRef.current[k]?.sid !== sid) return; // the conversation moved on meanwhile
    const own: Msg[] = background ? [] : [{ role: "user", text: run.message }];
    if (history && !runner(k).running) patch(k, (v) => ({ ...v, msgs: [...historyBeforeRun(history, run.message), ...own] }));
    else patch(k, (v) => ({ ...v, msgs: [...v.msgs, ...own] }));
    if (runner(k).running) runner(k).attach.push({ base: b, source });
    else void drain(k, b, source);
  };
  const newsRef = useRef(onNews);
  newsRef.current = onNews;
  // A watch stream that opens again after a gap (the page was hidden, the network dropped it) gets
  // the server's replay: the runs going now, which attach as any run news does, and the last job
  // list of every conversation it knows. What the replay cannot say is read here: a turn that
  // started and ended within the gap (from the recent runs: its news reloads the transcript), and a
  // job list the server no longer has (restarted, or the list aged out), whose running jobs would
  // otherwise stay shown as running. A turn this window follows keeps its own stream and needs neither.
  const jobsSeenRef = useRef(new Map<string, Set<string>>());
  const resync = (peer: string | undefined, gapS: number) => {
    const seen = new Set<string>();
    jobsSeenRef.current.set(peer ?? "", seen);
    setTimeout(() => {
      if (jobsSeenRef.current.get(peer ?? "") !== seen) return;
      jobsSeenRef.current.delete(peer ?? "");
      for (const [k, c] of Object.entries(convsRef.current)) {
        const a = c.agent ?? agentsRef.current.find((x) => x.id === k);
        if (!a || (a.peer ?? undefined) !== peer || !c.sid || seen.has(c.sid) || !c.jobs?.some((j) => j.status === "running")) continue;
        patch(k, (v) => ({ ...v, jobs: undefined }));
      }
    }, RESYNC_SETTLE_MS);
    void getJson<{ runs: ChatRun[] }>(peerApi(peer, `/agents/runs?recent=${gapS + 5}`))
      .then((j) => {
        for (const run of j.runs.slice().reverse()) if (run.status !== "running") newsRef.current(peer, { type: "run", run });
      })
      .catch(() => {});
  };
  const resyncRef = useRef(resync);
  resyncRef.current = resync;
  // One stream for this space's agents while the page is visible (watch-stream.ts: a hidden tab
  // lets it go, so panel tabs do not use up the browser's connections to the host); a peer's agent
  // shown in the chat gets its own, through the peer route.
  useEffect(
    () => watchWhileVisible("/api/agents/watch", { news: (n) => newsRef.current(undefined, n as WatchNews), resync: (s) => resyncRef.current(undefined, s) }),
    [],
  );
  const shownPeer = agent.peer;
  useEffect(() => {
    if (!shownPeer || !open) return;
    return watchWhileVisible(`${agentPath(`${agent.app}/${agent.name}`, agent.peer)}/watch`, { news: (n) => newsRef.current(shownPeer, n as WatchNews), resync: (s) => resyncRef.current(shownPeer, s) });
  }, [shownPeer, open, key]);

  // A past session still loading gives way to what the person did after picking it: another pick, a new
  // conversation, a question from the box, a message.
  const acts = useRef(new Latest());
  const send = (text: string, intentId?: string, images?: ChatImage[]) => {
    acts.current.take(key);
    patch(key, (v) => ({ ...v, agent: agent || v.agent, msgs: [...v.msgs, { role: "user", text, images }] }));
    runner(key).queue.push({ ...queuedChatTurn(agent, text, modelRef.current, baseChoice(agent), turnPerm(agent), intentId ? { intentId, timezone: browserZone() } : undefined), images });
    const queued = runner(key).queue.length;
    patch(key, (v) => ({ ...v, queued }));
    void drain(key, base);
  };
  // A question from the box starts a new conversation, unless the current one is still working:
  // then it waits in that conversation's queue rather than stopping what runs.
  const askedRef = useRef(0);
  useEffect(() => {
    if (!ask || ask.id === askedRef.current) return;
    askedRef.current = ask.id;
    if (!runner(key).running) {
      patch(key, (v) => ({ ...v, msgs: [], sid: null, forkOf: undefined, jobs: undefined }));
      setHist(null);
    }
    setStick(true);
    send(ask.text, ask.intentId);
  }, [ask]);

  const draftedRef = useRef(0);
  useEffect(() => {
    if (!draft || draft.id === draftedRef.current) return;
    draftedRef.current = draft.id;
    setInput((cur) => withDraft(cur, draft.text));
    inputRef.current?.focus();
  }, [draft]);

  const submit = () => {
    const text = input.trim();
    if ((!text && !images.length) || readingImagesRef.current || agent.stale) return;
    setInput("");
    setImageDrafts((drafts) => ({ ...drafts, [key]: [] }));
    setImageError("");
    setStick(true);
    const r = runner(key);
    if (r.active?.runId && !r.active.stopRequested && !r.queue.length) void steer(key, r.active, text, images);
    else send(text, undefined, images);
  };

  // A message for the running turn: shown in its reply as waiting until the agent reads it (a
  // `steer` event). A turn that cannot take it (runtime without live chat or steering, the turn just ended)
  // gets it as the next message instead.
  const steer = async (k: string, a: Active, text: string, images: ChatImage[]) => {
    acts.current.take(k);
    const label = text || `🖼 ×${images.length}`;
    const mark = (fn: (pending: string[]) => string[]) =>
      patch(k, (v) => {
        const at = v.msgs.findLastIndex((m) => m.role === "ai" && m.live);
        const cur = v.msgs[at];
        if (at < 0 || !cur || cur.role !== "ai") return v;
        const msgs = v.msgs.slice();
        msgs[at] = { ...cur, pending: fn(cur.pending ?? []) };
        return { ...v, msgs };
      });
    mark((p) => [...p, label]);
    // Refused: it goes as the next message. Without an answer nobody can say: the words are in the box again, for the person.
    const refused = await steerRun(a.base, a.runId!, text, images).catch((e: unknown) => e);
    if (refused === null) return;
    if (refused instanceof AnswerLost) {
      setInput((cur) => withDraft(cur, text));
      setImageDrafts((drafts) => ({ ...drafts, [k]: [...images, ...(drafts[k] ?? [])] }));
      setImageError(t("chat.mayHave"));
    }
    mark((p) => { const i = p.lastIndexOf(label); return i < 0 ? p : p.filter((_, j) => j !== i); });
    if (refused instanceof AnswerLost) return;
    if (runner(k).active === a || runner(k).running) {
      patch(k, (v) => ({ ...v, msgs: [...v.msgs, { role: "user", text, images }] }));
      runner(k).queue.push({ ...queuedChatTurn(agent, text, modelRef.current, baseChoice(agent), turnPerm(agent)), images });
      patch(k, (v) => ({ ...v, queued: runner(k).queue.length }));
      void drain(k, a.base);
    } else send(text, undefined, images);
  };

  // The person's answer to an approval or question card of the running turn; the run's stream then reports it.
  const answer = async (k: string, id: string, decision: "allow" | "deny", answers?: Record<string, string[]>, scope?: ApprovalScope): Promise<string | null> => {
    const a = runner(k).active;
    if (!a?.runId) return t("chat.approval.failed", { error: "no run" });
    const error = await postAnswer(a.base, a.runId, id, decision, answers, scope);
    return error === null ? null : t("chat.approval.failed", { error });
  };

  // ⏹ stops the run on the server; its stream then ends with the "stopped" error and "done".
  const stop = () => {
    const a = runner(key).active;
    if (!a || stopping[key]) return;
    const k = key;
    setStopFailed("");
    setStopping((s) => ({ ...s, [k]: true }));
    stopRun(a).catch((e) => {
      setStopping((s) => ({ ...s, [k]: false }));
      setStopFailed(t("chat.stopFailed", { error: (e as Error).message }));
    });
  };
  useEffect(() => {
    if (conv.busy) return;
    setStopping((s) => (s[key] ? { ...s, [key]: false } : s));
    setStopFailed("");
  }, [conv.busy, key]);
  // Leaving a conversation (new one, a past session) stops its running turn and detaches; a turn
  // started elsewhere (an order's) is only detached from: it is not this window's to stop.
  const leave = (k: string) => {
    const r = runner(k);
    r.queue = [];
    r.attach = [];
    if (r.active) {
      if (!r.active.elsewhere) void stopRun(r.active).catch(() => {});
      r.active.ctrl.abort();
    }
  };

  const reset = () => {
    acts.current.take(key);
    leave(key);
    patch(key, (v) => ({ ...v, msgs: [], sid: null, jobs: undefined, forkOf: undefined }));
    setHist(null);
    inputRef.current?.focus();
  };

  // After a refusal: raise the tier the refused tool needs (commands need every permission, edits just
  // "edit files") and ask the agent to redo the refused step in the same session.
  const retryWithPerm = async (denied: string[]) => {
    const v = denied.includes("Bash") || turnPerm(agent) === "acceptEdits" ? "bypassPermissions" : "acceptEdits";
    const m = teamMemberOf(teamRef.current, agent);
    if (m) {
      if (await setMemberPerm(m, v)) send(t("chat.retryMessage"));
      return;
    }
    setPerm(v);
    permRef.current = v;
    stored.set("chat-perm", v);
    send(t("chat.retryMessage"));
  };

  useEffect(() => {
    if (!open || (conv.busy && recent)) return;
    let live = true;
    getJson<{ sessions: ChatSession[] }>(`${base}/sessions`)
      .then((j) => { if (live) setRecentOf({ key, sessions: j.sessions, failed: false }); })
      .catch(() => { if (live) setRecentOf((cur) => ({ key, sessions: cur?.key === key ? cur.sessions : [], failed: true })); });
    return () => { live = false; };
  }, [open, key, base, conv.busy, conv.sid]);

  const toggleHist = async () => {
    if (hist) return setHist(null);
    try {
      const j = await getJson<{ sessions: ChatSession[] }>(`${base}/sessions`);
      setHist(j.sessions);
      setHistFailed(false);
    } catch {
      setHist([]);
      setHistFailed(true);
    }
  };
  // Pick a past session: restore its transcript and resume it; without a transcript the session still resumes.
  const pickSession = async (s: ChatSession) => {
    const newest = acts.current.take(key);
    setHist(null);
    // The conversation shown, with its turn followed: nothing to leave or load.
    if (s.sid === convsRef.current[key]?.sid && runner(key).running) return;
    if (agent.modelOptions) {
      const runtime = s.runtime ?? agent.runtime;
      const option = agent.modelOptions.find((o) => o.runtime === runtime && o.model === s.model);
      saveBaseChoice(agent, option?.value ?? (s.model ? `${runtime}/${s.model}` : ""), true);
    }
    leave(key);
    let msgs: Msg[];
    try {
      const j = await getJson<{ messages: HistoryMessage[] }>(`${base}/sessions/${encodeURIComponent(s.sid)}`);
      msgs = j.messages.map(fromHistory);
    } catch (e) {
      msgs = [{ role: "ai", text: t("chat.transcriptUnavailable", { error: (e as Error).message }), tools: [], denied: [] }];
    }
    if (!newest()) return;
    // Restored after a page load meanwhile (`restoreRuns`): it is followed already.
    if (s.sid === convsRef.current[key]?.sid && runner(key).running) return;
    // A turn running on the session (an order's, one in another window): the transcript up to it,
    // then the run followed, so the turn is shown once.
    const run = await getJson<{ runs: ChatRun[] }>(`${base}/runs?recent=0`)
      .then((j) => j.runs.find((r) => r.status === "running" && (r.sessionId === s.sid || r.sid === s.sid) && !attachedRef.current.has(r.id)))
      .catch(() => undefined);
    if (!newest()) return;
    if (run && !runner(key).running) {
      attachedRef.current.add(run.id);
      const background = run.trigger === "background";
      patch(key, (v) => ({ ...v, sid: s.sid, msgs: [...historyBeforeRun(msgs, run.message), ...(background ? [] : [{ role: "user" as const, text: run.message }])], jobs: undefined, forkOf: undefined }));
      void drain(key, base, { kind: "attach", runId: run.id, background, elsewhere: !background });
    } else patch(key, (v) => ({ ...v, sid: s.sid, msgs, jobs: undefined, forkOf: undefined }));
    setStick(true);
    inputRef.current?.focus();
  };

  // A chat page opened from a conversation (panel-link.ts `chatHref`) resumes it, once.
  const resumed = useRef(false);
  useEffect(() => {
    if (!session || resumed.current) return;
    resumed.current = true;
    const newest = acts.current.take(key);
    getJson<{ sessions: ChatSession[] }>(`${base}/sessions`)
      .then((j) => { const s = j.sessions.find((x) => x.sid === session); if (s && newest()) void pickSession(s); })
      .catch(() => {});
  }, [session]);

  // A search hit (docs/sessions.md#search): its agent shown, its session opened, its message scrolled to.
  const [searching, setSearching] = useState(false);
  const [histSearching, setHistSearching] = useState(false);
  const pendingHit = useRef<SessionHit | null>(null);
  const focusRef = useRef<{ sid: string; seq: number } | null>(null);
  const openHit = async (hit: SessionHit) => {
    if (hit.agent !== key) {
      const other = agents.find((a) => a.id === hit.agent && !a.peer);
      if (!other || !onSwitch) return;
      pendingHit.current = hit;
      onSwitch(other);
      return;
    }
    setHist(null);
    const newest = acts.current.take(key);
    const listed = await getJson<{ sessions: ChatSession[] }>(`${base}/sessions`).then((j) => j.sessions.find((x) => x.sid === hit.sid)).catch(() => undefined);
    if (!newest()) return;
    focusRef.current = { sid: hit.sid, seq: hit.seq };
    await pickSession(listed ?? { sid: hit.sid, title: hit.title, ts: hit.ts, runtime: hit.runtime });
  };
  useEffect(() => {
    const hit = pendingHit.current;
    if (hit && hit.agent === key) {
      pendingHit.current = null;
      void openHit(hit);
    }
  }, [key]);
  useEffect(() => {
    const focus = focusRef.current;
    if (!focus || conv.sid !== focus.sid || conv.msgs.length <= focus.seq) return;
    focusRef.current = null;
    const el = bodyRef.current?.querySelector<HTMLElement>(`[data-msg="${focus.seq}"]`);
    if (!el) return;
    setStick(false);
    el.scrollIntoView({ block: "center" });
    el.classList.add("msg-hit");
    setTimeout(() => el.classList.remove("msg-hit"), 2400);
  }, [conv.msgs, conv.sid]);

  // Fork (docs/sessions.md#fork): offered on a session whose runtime can fork it; the next message starts the copy.
  const shownSession = conv.sid ? recent?.find((s) => s.sid === conv.sid) : undefined;
  const parentSession = shownSession?.parent ? recent?.find((s) => s.sid === shownSession.parent) : undefined;
  const canFork = Boolean(conv.sid && !conv.busy && shownSession?.forkable);
  const toggleFork = () => {
    patch(key, (v) => ({ ...v, forkOf: v.forkOf ? undefined : v.sid ?? undefined }));
    inputRef.current?.focus();
  };
  const sessionLine = conv.forkOf ? t("chat.forkPending") : shownSession?.parent ? t("chat.forkedFrom", { title: parentSession?.title || t("chat.untitled") }) : conv.sid ? t("chat.inSession") : t("chat.newSession");

  const tabs = Object.entries(convs);
  // Every agent the sidebar can switch to, once whatever the machines: the catalogue, plus any open
  // conversation's agent outside it.
  const sideGroups = [...groups];
  for (const [, v] of tabs) if (v.agent && !groupOf(sideGroups, v.agent)) sideGroups.push({ key: groupKeyOf(v.agent), primary: v.agent, machines: [v.agent] });
  // The phone's avatar bar: the open conversations, one avatar per agent like the sidebar, the shown
  // agent's always among them (agent-groups.ts).
  const avatars = conversationTabs(tabs.flatMap(([, v]) => (v.agent ? [v.agent] : [])), agent);
  const shown = localized(lang, agent);
  const member = teamMemberOf(team, agent);

  return (
    // Always mounted so conversations survive closing; the window is hidden, not removed. Escape
    // closes the history list first; what is typed stays for next time.
    <Window open={open} onClose={onClose} keepMounted size="l" head="none" as="aside" className="chat" title={shown.title} initialFocus={inputRef} onEscape={() => (histRef.current ? (setHist(null), true) : false)}>
      {/* Shown on a phone only (styles.css), and there always, a single conversation too: the agent's
          icon shows nowhere else on a phone. */}
      <div className="chat-tabs">
        {avatars.map((tab) => {
          const name = `${localized(lang, tab.agent).title}${tab.agent.peer ? ` · ${tab.agent.peer}` : ""}`;
          return (
            <button
              key={tab.key}
              className={`chat-tab ${tab.key === group.key ? "on" : ""}`}
              title={name}
              aria-label={name}
              aria-current={tab.key === group.key ? "true" : undefined}
              onClick={() => {
                if (tab.key !== group.key) onSwitch?.(tab.agent);
              }}
            >
              <Ava icon={tab.agent.avatar} />
              {tab.ids.some((id) => convs[id]?.busy) && <i className="tab-busy" />}
            </button>
          );
        })}
      </div>
      <nav className="chat-side" aria-label={t("chat.recent")}>
        <button className="chat-new" onClick={reset}>
          <Glyph name="compose" size={15} weight={1.3} />
          {t("chat.newConversation")}
        </button>
        {sideGroups.length > 1 && (
          <>
            <p className="chat-side-head">{t("chat.agents")}</p>
            <div className="chat-side-agents">
              {sideGroups.map((g) => (
                <button key={g.key} className={`chat-side-item${g.key === group.key ? " on" : ""}`} aria-current={g.key === group.key ? "true" : undefined} onClick={() => { if (g.key !== group.key) onSwitch?.(preferredMachine(g)); }}>
                  <span className="chat-side-ava"><Ava icon={g.primary.avatar} /></span>
                  <span className="chat-side-title">{localized(lang, g.primary).title}</span>
                  {g.machines.some((m) => convs[m.id]?.busy) && <i className="side-busy" aria-label={t("chat.thinking")} />}
                </button>
              ))}
            </div>
          </>
        )}
        <ChatSearch agents={agents} current={key} onOpen={(hit) => void openHit(hit)} onActive={setSearching} className="chat-side-search" />
        {!searching && <p className="chat-side-head">{t("chat.recent")}</p>}
        {!searching && <div className="chat-side-sessions">
          {recent?.length === 0 && (recentOf?.failed ? <Notice tone="danger" className="hist-empty">{t("chat.sessionsFailed")}</Notice> : <EmptyState small className="hist-empty" title={t("chat.noSessions")} />)}
          {recent?.map((s) => (
            <button key={s.sid} type="button" className={`chat-side-item${s.sid === conv.sid ? " on" : ""}`} aria-current={s.sid === conv.sid ? "page" : undefined} title={s.title || t("chat.untitled")} onClick={() => pickSession(s)}>
              {s.parent && <span className="chat-side-fork" title={t("chat.forked")} aria-label={t("chat.forked")}><Glyph name="fork" size={12} weight={1.3} /></span>}
              <span className="chat-side-title">{s.title || t("chat.untitled")}</span>
              <span className="hist-time">{relTime(s.ts, lang)}</span>
            </button>
          ))}
        </div>}
      </nav>
      <div className="chat-main">
        <div className="chat-head">
          <div className="chat-head-top">
            <span className="chat-ava">
              <Ava icon={agent.avatar} />
            </span>
            {/* The name and the state: side by side, or one above the other on a phone (styles.css). */}
            <span className="chat-name">
              <b title={shown.title}>{shown.title}</b>
              <span className={`chat-sub${conv.forkOf ? " chat-sub-fork" : ""}`}>{conv.busy ? `${t("chat.thinking")}${conv.queued ? t("chat.queued", { n: conv.queued }) : ""}` : sessionLine}</span>
            </span>
            <JobsBadge jobs={conv.jobs ?? []} />
            {conv.busy && <IconButton icon="stop" label={t(stopping[key] ? "chat.stopping" : "chat.interrupt")} disabled={!!stopping[key]} onClick={stop} />}
            {canFork && <IconButton icon="fork" label={t(conv.forkOf ? "chat.forkCancel" : "chat.fork")} pressed={!!conv.forkOf} onClick={toggleFork} />}
            <IconButton icon="history" className="chat-narrow" label={t("chat.history")} pressed={!!hist} onClick={() => void toggleHist()} />
            <IconButton icon="compose" className="chat-narrow" label={t("chat.newConversation")} onClick={reset} />
            {/* The chat as a page of its own (docs/panel.md#built-in-pages), on this conversation; the floating one closes. */}
            {newTab && <IconButton icon="popout" href={chatHref(agent.id, conv.sid)} label={t("chat.openTab")} onClick={onClose} />}
          </div>
          <div className="chat-opts">
            {machines.length > 1 && (
              <label className="chat-permission">{t("chat.machine")}
              <select className="setselect chat-model chat-machine" value={agent.peer ?? ""} onChange={(e) => pickMachine(e.target.value)} title={t("chat.machineTitle")} aria-label={t("chat.machineTitle")}>
                {machines.map((m) => <option key={m.id} value={m.peer ?? ""} disabled={m.stale && m.id !== agent.id}>{machineLabel(m)}</option>)}
              </select></label>
            )}
            {/* The model menu is named on a phone only, where the menus stand in rows under their names. */}
            <label className="chat-permission"><span className="chat-opt-name">{t("chat.model")}</span>
            {agent.modelOptions ? (
              <select className="setselect chat-model" value={selectedBaseModel} disabled={conv.busy} onChange={(e) => pickBaseModel(e.target.value)} title={t("chat.runtimeModelTitle")} aria-label={t("chat.runtimeModelTitle")}>
                <option value="">{t("chat.modelDefault")} · {agent.runtime}</option>
                {selectedBaseModel && !agent.modelOptions.some((o) => o.value === selectedBaseModel) && <SavedChoice value={selectedBaseModel} t={t} />}
                {[...new Set(agent.modelOptions.map((o) => o.runtime))].map((runtime) => (
                  <optgroup key={runtime} label={runtime}>
                    {agent.modelOptions!.filter((o) => o.runtime === runtime).map((o) => <ChoiceOption key={o.value} o={o} label={`${runtime} · ${t(`modelTier.${o.tier}`)} · ${o.model}`} t={t} />)}
                  </optgroup>
                ))}
              </select>
            ) : (
              <select className="setselect chat-model" value={model} onChange={pickModel} title={t("chat.modelTitle")} aria-label={t("chat.modelTitle")}>
                <option value="">{t("chat.modelDefault")}</option>
                <option value="haiku">{t("chat.modelHaiku")}</option>
                <option value="sonnet">{t("chat.modelSonnet")}</option>
                <option value="opus">{t("chat.modelOpus")}</option>
                <option value="fable">{t("chat.modelFable")}</option>
              </select>
            )}</label>
            <label className="chat-permission">{t("chat.permTitle")}
            <select className="setselect chat-model" value={member ? chatPermOfTeam(member.permission) : perm} onChange={pickPerm} title={member ? t("chat.permTeam") : t("chat.permTitle")} aria-label={t("chat.permTitle")}>
              <option value="">{t("chat.permRead")}</option>
              <option value="acceptEdits">{t("chat.permEdit")}</option>
              <option value="bypassPermissions">{t("chat.permAll")}</option>
            </select></label>
          </div>
          {member?.permission === "full" && <p className="chat-perm-warn">{t("orders.team.fullWarning", { name: (lang === "zh" && member.i18n?.zh?.title) || member.title })}</p>}
          {member && permError && <p className="chat-perm-warn">{permError}</p>}
          {hist && (
            <div className="chat-hist">
              <ChatSearch agents={agents} current={key} onOpen={(hit) => void openHit(hit)} onActive={setHistSearching} className="chat-hist-search" />
              {!histSearching && hist.length === 0 && (histFailed ? <Notice tone="danger" className="hist-empty">{t("chat.sessionsFailed")}</Notice> : <EmptyState small className="hist-empty" title={t("chat.noSessions")} />)}
              {!histSearching && hist.map((s) => (
                <button key={s.sid} className="hist-item" onClick={() => pickSession(s)}>
                  <span className="hist-title">{s.title || t("chat.untitled")}</span>
                  <span className="hist-time">{relTime(s.ts, lang)}</span>
                </button>
              ))}
            </div>
          )}
        </div>
        <div className="chat-body" ref={bodyRef} onScroll={onScroll}>
          {conv.msgs.length === 0 && (
            <div className="chat-hello">
              <span className="hello-ava">
                <Ava icon={agent.avatar} />
              </span>
              <b>{shown.title}</b>
              <br />
              {shown.description || (agent.app === "space" ? t("chat.helloSpace") : agent.id)}
            </div>
          )}
          {conv.msgs.map((m, i) => m.role === "user" && parseResultHeader(m.text) ? (
            // A delegation's result delivered into this conversation (docs/orders.md#the-result-comes-back): not a message of the person's.
            <div key={i} data-msg={i} className="msg ai"><DelegationResult text={m.text} /></div>
          ) : wordless(m) ? null : (
            <div key={i} data-msg={i} className={`msg ${m.role}`} dir={m.role === "user" ? "auto" : undefined} onClick={m.role === "ai" ? (e) => void savesFile(e, t) : undefined}>
              {m.role === "ai" ? <>
                {m.background && <div className="chat-bg-label"><Glyph name="notice" size={12} weight={1.3} />{t("chat.backgroundRun")}</div>}
                {m.steps?.length ? stepGroups(m.steps).map((step) => Array.isArray(step) ?
                  step.length > 1 && m.historic ?
                  <ToolGroup key={step[0]!.id} steps={step} folded /> :
                  <div key={step[0]!.id} className="chat-tools">{step.map((tool) => <WorkStep key={tool.id} step={tool} />)}</div> :
                  step.kind === "text" ?
                  <div key={step.id} className={`md ${step.state === "running" ? "live" : ""}`} dangerouslySetInnerHTML={{ __html: mdHtml(step.text, md) }} /> :
                  step.kind === "approval" && step.questions ? <QuestionStep key={step.id} step={step} onAnswer={m.live ? (answers) => answer(key, step.id.slice("approval:".length), answers ? "allow" : "deny", answers ?? undefined) : undefined} /> :
                  step.kind === "approval" ? <ApprovalStep key={step.id} step={step} onAnswer={m.live ? (decision, scope) => answer(key, step.id.slice("approval:".length), decision, undefined, scope) : undefined} /> :
                  step.kind === "notice" ? <NoticeStep key={step.id} step={step} /> :
                  step.kind === "delegation" ? <DelegationStep key={step.id} delegation={step.delegation} id={step.delegationId} /> :
                  parseResultHeader(step.text) ? <DelegationResult key={step.id} text={step.text} /> :
                  <div key={step.id} className="chat-steer"><b>↳ {t("chat.steerYou")}</b> {linkNodes(step.text)}</div>
                ) : <>
                  {m.tools.length > 0 && <div className="chat-tools">{m.tools.map((tool, index) => <WorkStep key={index} step={{ id: String(index), kind: "tool", name: tool.name, text: tool.hint, output: "", state: "incomplete" }} />)}</div>}
                  <div className={`md ${m.live ? "live" : ""}`} dangerouslySetInnerHTML={{ __html: mdHtml(m.text, md) }} />
                </>}
                {m.cards?.length ? <ChatCards cards={m.cards} apiBase={peerApi(agent.peer)} agent={`${agent.app}/${agent.name}`} app={cardApp(agent, apps, lang)} actionable={!conv.msgs.slice(i + 1).some((x) => x.role === "user")} /> : null}
                {m.pending?.map((p, j) => <div key={`pending:${j}`} className="chat-steer pending"><b>↳ {t("chat.steerYou")}</b> {linkNodes(p)} <small>· {t("chat.steerPending")}</small></div>)}
                {m.note && <div className="msg-note" role="status">{m.note}</div>}
              </> : <><div className="chat-images">{m.images?.map((image, i) => <a key={i} href={imageURL(image)} download={image.name}><img src={imageURL(image)} alt={image.name} /></a>)}</div><LongWords text={m.text}>{linkNodes(m.text)}</LongWords></>}
              {m.role === "ai" && m.denied.length > 0 && !m.steps?.some((step) => step.kind === "approval") && (
                <span className="msg-denied">
                  {t("chat.denied", { tools: m.denied.join(", ") })}
                  {!m.live && <button type="button" className="btn2 sm" onClick={() => void retryWithPerm(m.denied)}>{t("chat.grantRetry")}</button>}
                </span>
              )}
              {m.role === "ai" && m.live && m.status && <span className="msg-status">{m.status}</span>}
            </div>
          ))}
        </div>
        {!stick && conv.msgs.length > 0 && (
          <button className="chat-down" title={t("chat.latest")} aria-label={t("chat.latest")} onClick={toLatest}>
            <Glyph name="down" size={18} weight={1.5} />
          </button>
        )}
        {imageError && <div className="msg-note" role="alert">{imageError}</div>}
        {modelSaveError && <div className="msg-note" role="alert">{modelSaveError}</div>}
        {stopFailed && <div className="msg-note" role="alert">{stopFailed}</div>}
        {agent.stale && <div className="msg-note" role="status">{t("chat.machineOfflineNote", { machine: agent.peer ?? t("chat.thisMachine") })}</div>}
        {!!images.length && <div className="chat-images chat-image-drafts">{images.map((image, index) => <div key={index}>
          <img src={imageURL(image)} alt={image.name} />
          <button aria-label={t("chat.removeImage")} disabled={readingImages} onClick={() => setImageDrafts((drafts) => ({ ...drafts, [key]: images.filter((_, i) => i !== index) }))}>×</button>
        </div>)}</div>}
        <div className="chat-input" onDragOver={(e) => { if (e.dataTransfer.types.includes("Files")) e.preventDefault(); }} onDrop={(e) => {
          if (e.dataTransfer.files.length) { e.preventDefault(); void addImages(Array.from(e.dataTransfer.files)); }
        }}>
          <div className="composer chat-composer">
          <input ref={fileRef} type="file" hidden accept="image/png,image/jpeg,image/gif,image/webp" multiple onChange={(e) => { void addImages(Array.from(e.target.files ?? [])); e.target.value = ""; }} />
          <button className="chat-attach" title={t("chat.addImages")} aria-label={t("chat.addImages")} disabled={readingImages || images.length >= 4} onClick={() => fileRef.current?.click()}><Glyph name="attach" size={18} weight={1.3} /></button>
          <textarea
            dir="auto"
            ref={inputRef}
            rows={1}
            value={input}
            disabled={agent.stale}
            aria-label={t("chat.inputLabel")}
            placeholder={conv.busy ? t("chat.placeholderBusy") : t("chat.placeholder")}
            onChange={(e) => setInput(e.target.value)}
            onPaste={(e) => {
              const files = Array.from(e.clipboardData.items).filter((item) => item.type.startsWith("image/")).flatMap((item) => { const file = item.getAsFile(); return file ? [file] : []; });
              if (files.length) { e.preventDefault(); void addImages(files); }
            }}
            onKeyDown={(e) => {
              if (submitsChat(e)) {
                e.preventDefault();
                submit();
              }
            }}
          />
          <button className="chat-send" title={t("chat.send")} aria-label={t("chat.send")} disabled={readingImages || agent.stale || (!input.trim() && !images.length)} onClick={submit}>
            <Glyph name="send" size={17} weight={1.9} />
          </button>
          </div>
        </div>
      </div>
    </Window>
  );
}
