import { chatBody, IMAGES_ALONE, parseChatImages, type SentImage } from "./images.ts";
import { type Anchor, type Attach, dataBlock, parseAnchor, parseAttach, takeBlock } from "./anchor.ts";
import { bearer, tokenEquals } from "../auth/caller.ts";
import { intents } from "../shortcuts/resolve.ts";
import type { Action } from "../shortcuts/types.ts";
import { matchAgentIntents, parseAgentIntent, type AgentIntentView } from "../shortcuts/agent-intents.ts";
import { SYSTEM as INTERPRET_SYSTEM, buildPrompt as interpretPrompt, parseInterpretation, wantsInterpretation } from "../shortcuts/interpret.ts";
import type { ShortcutStore } from "../shortcuts/store.ts";
import { isTimezone } from "../shortcuts/time.ts";
import { skillContext } from "./skill-context.ts";
import { agentSkillsPrompt, resolveAgentSkills } from "../skills.ts";
import { Database } from "bun:sqlite";
import { existsSync } from "node:fs";
import { mkdir, realpath } from "node:fs/promises";
import { homedir } from "node:os";
import { delimiter, isAbsolute, join, resolve } from "node:path";
import type { AppCapabilities } from "../bus/bus.ts";
import { capabilitiesPrompt } from "../bus/prompt.ts";
import { type IconPacks, applyToAgent } from "../panel/icons.ts";
import { type LayoutStore, orderBy } from "../panel/layout.ts";
import { type AppRegistry, manifestFor } from "../panel/registry.ts";
import { type AgentView, agentView } from "../panel/view.ts";
import type { PeerHub } from "../peers/hub.ts";
import type { RuntimeRegistry } from "../runtimes/registry.ts";
import { APPROVAL_DECISIONS, APPROVAL_SCOPES, CHAT_COMMANDS, CHAT_EFFORTS, MODEL_TIERS, chatFeatures, type ApprovalDecision, type ApprovalScope, type ChatEffort, type QuestionAnswers, type RuntimeKind, type TranscriptMessage } from "../runtimes/types.ts";
import type { Manifest, ManifestAgent } from "../manifest/manifest.ts";
import { loadAppEnv } from "../scheduler/targets.ts";
import type { Workspace } from "../workspace.ts";
import { MODEL_RE, SESSION_ID_RE, forgottenRun, runResponse, watchResponse } from "./runtime.ts";
import { SentMessages, requestIdIn } from "./sent.ts";
import { gatewayModelOf, isGatewayRuntime, type GatewayChoices } from "../runtimes/gateway-models.ts";
import { kindTraits } from "../runtimes/kinds.ts";
import { splitMachine } from "../runtimes/registry.ts";
import { namedImage, SENT_ID_RE, sentId, sentImage } from "../runtimes/sent-images.ts";
import { sentWords } from "../runtimes/tool-text.ts";
import { readClaudeTranscript } from "../runtimes/transcripts.ts";
import { ANSWERED_IN_SPACE, RunBusyError, RunClosedError, RunRegistry, RunStateError, isOwnRequest } from "./runs.ts";
import type { SessionStore } from "./sessions.ts";
import { type SessionIndex, SessionIndexer } from "./search.ts";
import { type Card, CardBook, parseCard, parseItemStates, transcriptCards, withoutChangesNote } from "./cards.ts";
import { resolveLink } from "../panel/view.ts";
import { fixerSystemPrompt } from "../feedback/prompt.ts";
import { type RosterMember, directorSystemPrompt, engineerSystemPrompt } from "../orders/prompt.ts";
import { OPERATOR_TOOLS, operatorSystemPrompt, platformEngineerSystemPrompt } from "../ops/prompt.ts";
import { PAGE_EDITOR_TOOLS, pageEditorSystemPrompt } from "../pages/prompt.ts";
import { developerSystemPrompt } from "../develop/prompt.ts";
import { type RunTokens, levelOfMode } from "./run-tokens.ts";
import { turnOptions, warmChat } from "./turn.ts";
import { type Fields, bodyFields, isFields } from "../decode.ts";
import type { ConversationService } from "../conversations/service.ts";
import { SPACE_APP } from "../space-app.ts";
import { linksTo, replyFile, replyTexts, wholePath } from "./reply-files.ts";
import { namesPath, replyImage, replyImageType } from "./reply-images.ts";
import { ASSISTANT_AGENT, ASSISTANT_NAME, BUILTIN_MEMORY, DELEGATE_COMMAND, DELEGATE_TOOLS, DEVELOPER_AGENT, DEVELOPER_NAME, DIRECTOR_AGENT, DIRECTOR_NAME, ENGINEER_AGENT, ENGINEER_NAME, ENGINEER_TOOLS, FIXER_AGENT, FIXER_NAME, OPERATOR_AGENT, OPERATOR_NAME, PAGE_EDITOR_AGENT, PAGE_EDITOR_NAME, PLATFORM_ENGINEER_AGENT, PLATFORM_ENGINEER_NAME, baseRuntime, builtinAgentViews, chatChoices, chatOptions, childrenPrompt } from "./builtin.ts";
import { boardsPrompt, spaceAgentPrompt, stepsPrompt } from "./assistant-prompt.ts";
import { browserPrompt } from "../browser/prompt.ts";
import { choicesPrompt } from "./choices.ts";
import { type AwayApp, type AwayBrief, awayName, awayOf, awayPrompt, readBrief } from "./away.ts";
import { createAwayServeRoutes } from "./away-serve.ts";
import { type AppSource, agentOf, appSource, codePrompt, implicitPrompt, implicitView, isImplicit } from "./implicit.ts";
import { ownWords } from "../conversations/types.ts";
import { messagesPart } from "./window.ts";
import { type MemoryScope, mountMemory, scopeOf } from "./memory.ts";
import { error, json, type Handler, type RouteRequest } from "../http.ts";
import { pathOf, withPath } from "../host-tools.ts";
import { SPACE_ROOT } from "../paths.ts";

/**
 * HTTP surface for agents, shaped as a Bun.serve `routes` table.
 *
 *   GET  /api/agents                              every agent of every visible app, plus the space's own (Space Assistant,
 *                                                 the Director, the Engineer, the Fix Engineer), then the peers' agents;
 *                                                 `?implicit=1` (the owner): also `<app>/assistant` of apps that declare none (implicit.ts);
 *                                                 `?away=1` (the owner): also `<app>@<peer>/<agent>`, a peer's app agent run on this machine (away.ts)
 *   POST /api/agents/:app/:agent/chat             { message, sessionId?, fork?, model?, permissionMode?, effort?, interactive?, context?, attach? } → SSE of a new background run (x-run-id);
 *                                                 `conversationId` instead of `sessionId` goes on with a conversation of the list (conversations/service.ts), whose
 *                                                 id a turn's answer names as x-conversation-id;
 *                                                 `fork: true` runs the turn on a copy of `sessionId` (docs/sessions.md#fork), 501 where the runtime cannot;
 *                                                 `context` (a new conversation only) and `attach`: what the person is looking at, as data (agents/anchor.ts)
 *                                                 `command: "compact"` compacts the conversation instead, `message` saying what to keep (may be empty);
 *                                                 `aside: true` answers `message` as a side question on a throwaway copy, whose run no list has;
 *                                                 both 501 where the runtime cannot (docs/runtimes.md#compact-and-side-questions)
 *   POST /api/agents/:app/:agent/warm              the same body without `message`: starts the process that turn will run in, no turn and
 *                                                 no run (docs/runtimes.md#a-process-before-the-turn); `project` in place of `develop` for a
 *                                                 Develop session not made yet; → { ok, warm }, false where nothing was started
 *   GET  /api/agents/runs?recent=<s>&agent=        runs newest first: running ones and those that ended in the last `recent` seconds
 *                                                 `requestId` (also of steer): the message is taken once, a repeat answered with its run (sent.ts)
 *   GET  /api/agents/:app/:agent/runs              the agent's runs (same query); `sent=<requestId>`: also `sent`, the run that has that message, or null
 *   GET  /api/agents/:app/:agent/runs/:id          one run
 *   GET  /api/agents/:app/:agent/runs/:id/events?after=<seq>   SSE: replay after `seq`, then live
 *   POST /api/agents/:app/:agent/runs/:id/stop     stop a running turn
 *   POST /api/agents/:app/:agent/runs/:id/steer    { message, images?, attach? } add a message to a running interactive turn
 *   POST /api/agents/:app/:agent/runs/:id/approvals/:rid  { decision: allow|deny, scope?: session } answer the turn's approval request
 *   GET  /api/agents/watch                         SSE: the same as below, for every agent on this space
 *   GET  /api/agents/:app/:agent/watch             SSE: the agent's runs starting and ending (also those it starts by itself) and its conversations' background jobs
 *   GET  /api/agents/:app/:agent/sessions         recent sessions; `parent` is the session one was forked from, `forkable` whether its runtime can fork it
 *   GET  /api/agents/:app/:agent/sessions/:sid    restored transcript, or with `archivedText: true` the text the search index kept of one the runtime
 *                                                 no longer has; an `ai` message carries the `cards` of its tool outputs, a `user` one what was
 *                                                 `attached` to it; `context`: the page context the session began with, or null
 *   GET  /api/agents/:app/:agent/sessions/:sid/image?path=   a picture on this machine the agent's replies in the session named (reply-images.ts)
 *        …?sent=<id>                                  a picture the person sent in it, by the id its transcript gives (runtimes/sent-images.ts)
 *   GET  /api/agents/:app/:agent/sessions/:sid/file?path=   a file on this machine the agent's replies in the session linked, to save (reply-files.ts)
 *   GET  /api/sessions/search?q=&agent=&limit=    { hits }: messages of every agent's kept sessions holding every word of `q` (docs/sessions.md#search)
 *   POST /api/shortcuts/interpret                 { text, timezone } → a basic-tier model's guess: one action with its form filled, or one agent intent; never runs
 *   POST /api/agents/cards/state                   { agent, card } → the card's items as its app answers them now (docs/chat-cards.md)
 *   POST /api/agents/cards/action                  { token, card, action, items? } → run a card's action, while its turn is the conversation's latest
 *
 * Like the panel routes these carry no bearer token; see docs/panel.md.
 */

/** Goes before a side question: its copy of the conversation may stop in the middle of a task it must not take up. */
const ASIDE_NOTE = "[A side question, asked while the conversation goes on without it. Answer it briefly from what this conversation already holds; look something up only when it cannot be answered otherwise. Change nothing, start nothing, and do not go on with the task: the conversation itself does that.]";

export type AgentsApiOptions = {
  ws: Workspace;
  /** The Space's database, never handed out as a file of a reply. */
  dbPath?: string;
  shortcuts?: ShortcutStore;
  actionCatalogue?: () => Action[];
  /**
   * One basic-tier model call for the command box's last layer (docs/shortcuts.md#model-interpretation):
   * the answer text, or undefined when the call failed. Absent, `/api/shortcuts/interpret` answers 503.
   */
  interpret?: (prompt: string, system: string, signal: AbortSignal) => Promise<string | undefined>;
  registry: AppRegistry;
  layout: LayoutStore;
  sessions: SessionStore;
  /** The configured runtimes; every agent may chat on any of them that can chat. */
  runtimes: RuntimeRegistry;
  /** Model when neither the request nor the manifest names one (SPACE_CHAT_MODEL). */
  defaultModel?: string;
  /** Live workspace preference: Space Assistant's default, and every agent's last fallback. */
  baseDefaultModel?: () => string;
  /** What a person's new conversation runs on while that default certainly cannot answer (model/unchosen.ts); undefined when it may. */
  standIn?: () => string | undefined;
  /**
   * An app's model layers that also pick its agents' model for a new chat: the panel's app-wide
   * override and the manifest's `model.default` (docs/panel.md#agent-models).
   */
  appModel?: (app: string) => { override?: string; manifest?: string };
  /** Provisioned variables for an app, merged into the session environment. */
  envFor?: (app: string) => Promise<Record<string, string>>;
  /** Hold installed code for the complete background turn, even after its browser disconnects. */
  holdApp?: (app: string) => Promise<(() => void) | undefined>;
  /** Home directory for transcripts; default: the process's. */
  home?: string;
  /** This machine's name (SPACE_NAME): a turn's memory index lists the facts whose `machine:` names it (docs/app-spec.md#memory). */
  machine?: string;
  /** Other machines whose agents this panel lists; chat with them is forwarded by the peer routes. */
  peers?: PeerHub;
  /** The panel's icon packs: the active one's icons replace avatars and corner icons in the list. */
  icons?: IconPacks;
  /** The bus catalogue (local apps and peers'), appended to every agent's system prompt (docs/events.md). */
  capabilities?: () => (AppCapabilities & { peer?: string })[];
  /** ai-space's shared skills directory, for agents' `space:<skill>` references. */
  sharedSkills?: string;
  /** Agents have a browser here and are told how to use it (docs/browser.md#what-an-agent-is-told). */
  browser?: boolean;
  /**
   * Who is calling, for the routes an app may reach with its own token (docs/panel.md#apps-and-their-agents):
   * `null` for the owner (a session, a device, the operator token, or no gate at all), an app's name for its
   * token, `""` for any other credential. Absent: everyone is the owner.
   */
  callerApp?: (req: Request) => Promise<string | null>;
  /** Apps the operator lets reach every app's agents with their own token (SPACE_AGENT_CALLERS); not Space Assistant. */
  agentCallers?: readonly string[];
  /**
   * True for a request from a viewer at this machine (hosts.ts `localViewer`): the card links a request answers
   * follow a local app's loopback url (docs/router.md#a-viewer-at-this-machine). The cards a run streams stay public.
   */
  localViewer?: (req: Request, server: unknown) => boolean;
  /** Chat turns as background runs; default: a registry over an in-memory database. */
  runs?: RunRegistry;
  /** The messages taken, by the id their sender gave them (sent.ts); default: in an in-memory database. */
  sent?: SentMessages;
  /** SSE keepalive interval (tests). */
  heartbeatMs?: number;
  /**
   * Call an app's capability as `space` (the bus), for the chat cards' state and actions
   * (docs/chat-cards.md); absent: cards are shown as they were printed and have no actions.
   */
  cardCall?: (app: string, capability: string, body: string) => Promise<{ status: number; body: string }>;
  /**
   * A built-in team member's model from its team row (docs/orders.md#team), by agent id (`space/director`,
   * `space/engineer`): a new conversation with it runs on this; absent or undefined, the default.
   */
  teamModel?: (agent: string) => string | null | undefined;
  /** The mode a turn runs in that an app or ai-space itself started (`TurnOptions.held`): what it asked for, held to the level the person set (docs/permissions.md#the-level). Absent: as asked. */
  clipMode?: (agent: string, mode: string | undefined) => string | undefined;
  /**
   * The conversations' run tokens (docs/orders.md#who-may-call): a turn gets `SPACE_RUN_TOKEN` and
   * `SPACE_API_URL` (`apiUrl`) in its environment. Absent: no turn delegates. `mayDelegate`: whether a
   * conversation may start others now; one that may is told how (`childrenPrompt`), absent: every one.
   */
  runTokens?: RunTokens;
  mayDelegate?: (at: { agent: string; session?: string; delegation?: number }) => boolean;
  /** This Space's API on loopback, for a turn's `space` commands (`http://127.0.0.1:8700`). */
  apiUrl?: string;
  /** The team, for the Director's prompt (its roles and summaries). */
  teamRoster?: () => RosterMember[];
  /**
   * The full-text index of the sessions (agents/search.ts): fed as turns end and once for the sessions
   * not in it yet; absent, `/api/sessions/search` answers 501.
   */
  index?: SessionIndex;
  /**
   * The Develop page's sessions (docs/develop.md#the-chat-route): a turn of the Developer names one
   * (`develop` in the body) and runs in its directory. Absent: the Developer's turns are refused.
   */
  develop?: DevelopTurns;
  /**
   * The person's conversations (docs/unified-shell.md#as-built-the-record-beside-the-stores): a turn may name the one it goes on with, and is
   * answered with the one it is in. Absent: turns name sessions only.
   */
  conversations?: () => Pick<ConversationService, "turn" | "expect" | "ofRun"> | undefined;
  /**
   * Whether a run or a session is a conversation an app started (docs/talks.md): an app writes to one through
   * `/api/talks` alone, also where the agent is its own, and never answers in it for the person.
   */
  isTalk?: (agent: string, at: { run?: string; sid?: string; conversation?: string }) => boolean;
};

/** One runtime/tier value an agent's chat may pick, with whether a turn on it may carry images (the panel's and the widget's turns are interactive). */
export type ChoiceOption = NonNullable<AgentView["modelOptions"]>[number] & { images: boolean };

/** `Agents.localChoices`: an agent's model options on this machine and its default. */
export type LocalAgentChoices = {
  /** The runtime a new chat starts on when nothing names a model. */
  runtime: string;
  models: ChoiceOption[];
  /** The model gateway's own models, a pick like any (docs/model-gateway.md#in-a-conversation). */
  gateway?: GatewayChoices;
  /** What runs when the request names no model: `model` is the qualified value when this machine can name it; `manifest` when the agent's or app's declaration decided it. */
  default: { runtime: string; model?: string; source: "manifest" | "default" };
};

/** What the chat route asks the Develop service (develop/service.ts) about a Developer turn. */
export type DevelopTurns = {
  /** The session's directory and the runtime session it continues; or why a turn cannot run there. */
  turn(id: number): Promise<{ ok: true; cwd: string; sid: string | null; forkOf?: string; forkAt?: string } | { ok: false; status: number; error: string }>;
  /** Where a turn on the session, or on a new one of the project, would run; unlike `turn` it prepares nothing. */
  place(at: { session: number } | { project: number }): Promise<{ ok: true; cwd: string; sid: string | null; forkOf?: string } | { ok: false; status: number; error: string }>;
  /** A turn started on the session (not a fork): its run is the session's newest, the first one names it. */
  started(id: number, run: { id: string; message: string; runtime: string }): void;
  /** The runtime reported the turn's session. */
  sessionStarted(id: number, sid: string): void;
};

/** The line before each message of an intent's conversation, for the agent to read relative dates by. */
const requestTime = (at: Date) => `〔Request time: ${at.toISOString()}〕`;
const REQUEST_TIME_RE = /^〔Request time: [^〕\n]*〕\n\n/;

/**
 * A person's message as they wrote it: what the chat route put before it (the page context, the card
 * changes note, an attachment, the request time) taken off, the blocks' values beside it.
 */
function personMessage(text: string): { text: string; context?: Anchor; attached?: Attach } {
  const context = takeBlock(text, "context");
  const attached = takeBlock(withoutChangesNote(context.text), "attached");
  return { text: attached.text.replace(REQUEST_TIME_RE, ""), ...(context.value ? { context: context.value } : {}), ...(attached.value ? { attached: attached.value } : {}) };
}

/** Which agent it is, where it works and on what: enough to read its sessions. */
type AgentIdentity = {
  id: string;
  /** The manifest's declaration, for an app agent. */
  runtime?: string;
  model?: string;
  cwd: string;
  appDir?: string;
  app: string;
  /** The assistant of an app that declares no agent (implicit.ts). */
  implicit?: true;
  /** The app is on that machine, and the agent runs on this one (away.ts). */
  away?: AwayApp;
};

/**
 * What a turn with a run token may run without the runtime's approval: ai-space asks about the apps' itself, by the
 * switch `apps` (docs/permissions.md#switches), an agent changes only the components, widgets and dashboards it may
 * (docs/dashboards.md), and the person can undo what it does to the interface (docs/interface.md). As commands for
 * a runtime that takes those, as Claude Code's tool rules for the others.
 */
const SPACE_COMMANDS = ["space app create", "space app build", "space app install", "space app upgrade", "space dashboard", "space component", "space widget", "space interface",
  // Reading: the apps, the tasks and what ran. Not what prints a secret (app env) or takes any path (api).
  "space status", "space app ls", "space app show", "space task ls", "space task show", "space task runs", "space logs", "space event ls", "space usage"];
const toolRules = (commands: readonly string[]) => commands.map((c) => `Bash(${c}:*)`);

/** An agent ready for a turn: its prompt read, its tools listed. */
type ResolvedAgent = AgentIdentity & {
  systemPrompt?: string;
  tools: string[];
  /** The app's source on this machine, which its agent may change. */
  source?: AppSource;
  /** The memory directory the turn mounts (docs/app-spec.md#memory); its section is already in `systemPrompt`. */
  memoryDir?: string;
};

type Routes = Record<string, Handler | Partial<Record<"GET" | "POST", Handler>>>;

const MAX_MESSAGE = 20_000;
/** The refusal of an app that writes past `/api/talks` to a conversation it started. */
export const TALK_ONLY = "this conversation was started through /api/talks: go on with it there; what it asks, the person answers";
const MAX_CONTEXT = 24_000;

/**
 * Whether a chat turn may carry images (`chatImages` in runtimes/kinds.ts). Claude Code and Codex
 * take them on every turn; DeepSeek Harness and Antigravity CLI only through their live ACP process,
 * which advertises image support.
 */
export function supportsChatImages(kind: RuntimeKind | string | undefined, interactive: boolean): boolean {
  const images = kindTraits(kind)?.chatImages;
  return images === "always" || (images === "interactive" && interactive);
}

/**
 * The `callerApp` of a space: the owner (`null`) for no token, the operator's, the hub's (it arrives
 * through `/api/peer/agents/*`, already checked there, and acts for the hub's owner) or a device's;
 * else the app the token belongs to, or `""` for an unknown one.
 */
export async function callerAppOf(
  req: Request,
  opts: { operatorToken: string; hubToken: string; isDevice: (token: string) => boolean; appForToken: (token: string) => Promise<string | undefined> },
): Promise<string | null> {
  const t = bearer(req);
  if (!t || tokenEquals(t, opts.operatorToken) || tokenEquals(t, opts.hubToken) || opts.isDevice(t)) return null;
  return (await opts.appForToken(t)) ?? "";
}

export function createAgentRoutes(opts: AgentsApiOptions): Routes {
  return createAgents(opts).routes;
}

/**
 * The agent routes, and what two of them answer as functions for the services in this process
 * (an order topic's runtime and its conversation), so they need no request and no JSON round trip.
 */
export type Agents = {
  routes: Routes;
  /** What an agent of an app here needs of this Space while it runs on a connected one (away-serve.ts): peer routes alone. */
  awayRoutes: Routes;
  /** The runtime a new conversation with `agent` starts on, as `GET /api/agents` lists it; undefined for an agent not listed there. */
  runtimeOf(agent: string): Promise<string | undefined>;
  /**
   * What a new chat with an agent of this machine may run on (docs/assistant.md#choices-and-options): the runtime/tier
   * values `GET /api/agents` lists for it, each with whether it takes images, and what it runs on when the request names
   * no model; undefined for an agent this machine does not have. The panel's hidden apps are not left out.
   */
  localChoices(app: string, name: string): LocalAgentChoices | undefined;
  /** `GET /api/agents/:app/:agent/sessions/:sid` for a viewer elsewhere: the restored transcript, null where the route answers an error. */
  sessionMessages(app: string, name: string, sid: string): Promise<SessionMessage[] | null>;
  /** The app a chat card's action token was issued for, while it is live; undefined for an unknown token. */
  cardTokenApp(token: string): string | undefined;
};

/** A restored message: an `ai` one with the cards of its tool outputs, a `user` one with what was attached to it. */
export type SessionMessage = TranscriptMessage<SentImage> & { cards?: Card[]; attached?: Attach };

export function createAgents(opts: AgentsApiOptions): Agents {
  const { registry, layout, sessions } = opts;
  const runs = opts.runs ?? new RunRegistry(new Database(":memory:"));
  const sent = opts.sent ?? new SentMessages(new Database(":memory:"));
  /** The `recent` and `limit` query of a run listing. */
  const listQuery = (req: Request) => {
    const q = new URL(req.url).searchParams;
    const recent = Number(q.get("recent"));
    const limit = Number(q.get("limit"));
    return { ...(q.get("recent") !== null && Number.isFinite(recent) && recent >= 0 ? { recentMs: recent * 1000 } : {}), ...(Number.isFinite(limit) && limit > 0 ? { limit } : {}) };
  };
  /** The run `:id` of the agent `:app/:agent`, or a 404. */
  const runOf = (req: Request & { params: Record<string, string> }) => {
    const run = runs.get(req.params.id ?? "");
    if (!run || run.agent !== `${req.params.app}/${req.params.agent}`) throw new NotFound(`unknown run: ${req.params.id}`);
    return run;
  };
  const baseDefault = () => opts.baseDefaultModel?.() ?? opts.defaultModel;
  /** The app an agent's cards belong to: an app on this space, never Space Assistant's. */
  const cardApp = (agent: string): string | null => {
    const app = agent.split("/")[0] ?? "";
    return app && app !== SPACE_APP && registry.get(app) ? app : null;
  };
  // `local`: a viewer at this machine, given the loopback url. The run stream's cards are shared by every watcher: public.
  const cardLink = (app: string, local = false) => (url: string) => {
    const entry = registry.get(app);
    // The loopback address, never the open entry: a card's image is a resource, not a page to sign in to.
    return entry ? resolveLink(manifestFor(entry, local, false), url) : "";
  };
  const isLocal = (req: Request, server: unknown) => opts.localViewer?.(req, server) === true;
  const cards = new CardBook(runs, { appOf: cardApp, resolve: (app, url) => cardLink(app)(url) });
  /** One card call through the bus: the app's JSON answer, or an error response. */
  const callCard = async (app: string, capability: string, body: unknown): Promise<{ ok: true; data: Record<string, unknown> } | { ok: false; res: Response }> => {
    if (!opts.cardCall) return { ok: false, res: error(501, "cards cannot reach apps on this space") };
    let r: { status: number; body: string };
    try {
      r = await opts.cardCall(app, capability, JSON.stringify(body));
    } catch (e) {
      const status = typeof (e as { status?: unknown }).status === "number" ? (e as { status: number }).status : 502;
      return { ok: false, res: error(status, (e as Error).message) };
    }
    let data: Record<string, unknown> | null = null;
    try {
      const parsed = JSON.parse(r.body) as unknown;
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) data = parsed as Record<string, unknown>;
    } catch {
      /* not JSON */
    }
    if (r.status < 200 || r.status >= 300 || !data || data.ok === false) {
      return { ok: false, res: error(r.status >= 400 ? r.status : 502, typeof data?.error === "string" ? data.error : `${app}/${capability} answered ${r.status}`) };
    }
    return { ok: true, data };
  };

  /** `runtime/model` for a value: a bare tier on `tierRuntime`, another bare model on `runtime` (else the space's default runtime). */
  const qualify = (value: string | undefined, tierRuntime: string, runtime?: string): string | undefined => {
    if (!value || value.includes("/")) return value;
    const owner = (MODEL_TIERS as readonly string[]).includes(value) ? tierRuntime : runtime ?? opts.runtimes.default?.name;
    // No runtime for a bare model: left bare, so resolving it says which runtime to name.
    return owner ? `${owner}/${value}` : value;
  };
  /** A qualified value a chat can run: a configured runtime that chats, and a model it knows (a tier it lacks means its own default). */
  const chatRunnable = (value: string): boolean => {
    const name = value.slice(0, value.indexOf("/"));
    if (!opts.runtimes.get(name)?.capabilities.chat) return false;
    if ((MODEL_TIERS as readonly string[]).includes(value.slice(name.length + 1))) return true;
    try {
      opts.runtimes.resolve(value);
      return true;
    } catch {
      return false;
    }
  };

  /**
   * What a new chat with an app agent runs on when the request names no model. First runnable wins:
   * the panel's override for the app, the agent's own `runtime`/`model`, the app's `model.default`,
   * then Space Assistant's default. A layer this space cannot chat on (a runtime it lacks or that is not
   * logged in as a chat runtime) falls through, as the app-model layers do for model calls.
   */
  const agentDefault = (app: string, agent: { runtime?: string; model?: string }): string => agentDefaultLayer(app, agent).value;
  /** `agentDefault` with the layer that decided it: the app-wide override, the agent's declaration, the app's `model.default`, or Space Assistant's default. */
  const agentDefaultLayer = (app: string, agent: { runtime?: string; model?: string }): { value: string; layer: "override" | "agent" | "app" | "base" } => {
    const base = baseDefault();
    const baseRt = baseRuntime(opts.runtimes, base);
    const layers = awayOf(app) ? undefined : opts.appModel?.(app);
    const declared = agent.model || agent.runtime ? qualify(agent.model ?? "intermediate", agent.runtime ?? baseRt, agent.runtime) : undefined;
    const tried = [["override", qualify(layers?.override, baseRt)], ["agent", declared], ["app", qualify(layers?.manifest, baseRt)]] as const;
    for (const [layer, value] of tried) if (value && chatRunnable(value)) return { value, layer };
    return { value: baseValue(), layer: "base" };
  };
  /** Space Assistant's own default, written out. */
  const baseValue = (): string => {
    const base = baseDefault();
    const baseRt = baseRuntime(opts.runtimes, base);
    return base?.includes("/") ? base : `${baseRt}/${base && opts.runtimes.get(baseRt)?.kind === "claude-code" ? base : "intermediate"}`;
  };

  const wrap =
    (h: Handler): Handler =>
    async (req, server) => {
      try {
        // An app's token reaches only its own agents, or every app's when the operator lists it in SPACE_AGENT_CALLERS;
        // an agent route without `:app` stays the owner's.
        if (opts.callerApp) {
          const caller = await opts.callerApp(req);
          const target = req.params?.app;
          const granted = !!caller && !!target && target !== SPACE_APP && !!opts.agentCallers?.includes(caller);
          if (caller !== null && (!caller || (caller !== target && !granted))) return error(403, "an app may reach only its own agents");
          if (caller !== null && awayOf(target ?? "")) return error(403, "an app on another machine answers the owner only, on this one");
          if (caller !== null && isImplicit(registry.get(target ?? "")?.manifest, req.params?.agent ?? "")) return error(403, "this app's assistant answers its owner only");
          if (caller !== null && req.method !== "GET" && opts.isTalk && (req.params.id || req.params.sid)) {
            if (opts.isTalk(`${target}/${req.params.agent}`, { ...(req.params.id ? { run: req.params.id } : {}), ...(req.params.sid ? { sid: req.params.sid } : {}) })) return error(403, TALK_ONLY);
          }
        }
        return await h(req, server);
      } catch (e) {
        return e instanceof NotFound ? error(404, e.message) : e instanceof NoAnswer ? error(409, e.message) : error(400, (e as Error).message ?? String(e));
      }
    };

  /**
   * A route that takes a person's message (a turn, words for a running one): with a `requestId` in the body it is
   * taken once (sent.ts), and a repeat is answered with the run that has it.
   */
  const takenOnce = (h: (req: RouteRequest, body: Fields) => Promise<Response>): Handler =>
    wrap(async (req) => {
      const body = await chatBody(req);
      const id = requestIdIn(body);
      if (id === undefined) return h(req, body);
      const { requestId: _, ...asks } = body;
      const run = req.params.id;
      return sent.once(
        { agent: `${req.params.app}/${req.params.agent}`, id, asks: [run ?? null, asks] },
        () => h(req, body),
        (res) => {
          if (!res.ok) return null;
          const runId = run ?? res.headers.get("x-run-id");
          return runId ? { runId, conversation: res.headers.get("x-conversation-id") } : null;
        },
        ({ runId, conversation }) => {
          if (run) return json({ ok: true });
          const res = runResponse(runs, runId, 0, { heartbeatMs: opts.heartbeatMs }) ?? forgottenRun(runId);
          if (conversation) res.headers.set("x-conversation-id", conversation);
          return res;
        },
      );
    });

  const withCatalogue = (prompt: string | undefined, app: string): string | undefined => {
    const section = opts.capabilities ? capabilitiesPrompt(opts.capabilities(), { self: app, operator: app === SPACE_APP }) : undefined;
    return section ? [prompt, section].filter(Boolean).join("\n\n") : prompt;
  };

  /** The agent with its memory mounted: the directory made, its section after the rest of the prompt. */
  const resolveAgent = async (app: string, name: string): Promise<ResolvedAgent> => {
    const agent = await resolveBare(app, name);
    const scope: MemoryScope | null = app === SPACE_APP ? (BUILTIN_MEMORY[name] === "shared" ? { kind: "shared" } : null) : scopeOf(app, agentOf(registry.get(app)?.manifest, name)?.memory ?? "none");
    if (!scope) return agent;
    const memory = await mountMemory(opts.ws, scope, opts.machine);
    return { ...agent, systemPrompt: [agent.systemPrompt, memory.prompt].filter(Boolean).join("\n\n"), memoryDir: memory.dir };
  };

  /** The agent without its prompt, skills and memory: no file is read or written for it. */
  const identify = async (app: string, name: string): Promise<AgentIdentity> => {
    if (app === SPACE_APP) {
      const builtin = (id: string, cwd = opts.ws.home): AgentIdentity => ({ id, runtime: baseRuntime(opts.runtimes, baseDefault()), cwd, app: SPACE_APP });
      const member = (id: string): AgentIdentity => {
        const model = opts.teamModel?.(id) ?? undefined;
        return { ...builtin(id), ...(model?.includes("/") ? { runtime: model.slice(0, model.indexOf("/")) } : {}), ...(model ? { model } : {}) };
      };
      if (name === ASSISTANT_NAME) return builtin(ASSISTANT_AGENT);
      if (name === FIXER_NAME) return builtin(FIXER_AGENT);
      if (name === DIRECTOR_NAME) return member(DIRECTOR_AGENT);
      if (name === ENGINEER_NAME) return member(ENGINEER_AGENT);
      if (name === PAGE_EDITOR_NAME) return builtin(PAGE_EDITOR_AGENT, join(opts.ws.data, "pages", "work"));
      if (name === DEVELOPER_NAME) return builtin(DEVELOPER_AGENT);
      if (name === OPERATOR_NAME) return builtin(OPERATOR_AGENT);
      if (name === PLATFORM_ENGINEER_NAME) return builtin(PLATFORM_ENGINEER_AGENT);
    }
    // Known by its name alone: what was said with it is read while its machine is off, or connected no more.
    const away = awayOf(app);
    if (away) return { id: `${app}/${name}`, cwd: await realDir(join(opts.ws.data, "away", away.peer, away.app)), app, away };
    const entry = registry.get(app);
    const a = agentOf(entry?.manifest, name);
    if (!entry || !a) throw new NotFound(`unknown agent: ${app}/${name}`);
    const implicit = isImplicit(entry.manifest, name);
    return {
      id: `${app}/${name}`,
      appDir: entry.manifest.dir,
      ...(a.runtime ? { runtime: a.runtime } : {}),
      ...(a.model ? { model: a.model } : {}),
      // The real path: the runtime files its transcripts under the directory it actually runs in,
      // and an app directory may be a symlink into the repository checkout.
      // The implicit assistant works in the app's source, so what it changes there needs no other directory.
      cwd: await realDir((implicit ? (await appSource(opts.ws, entry.manifest))?.dir : undefined) ?? resolve(entry.manifest.dir, a.cwd)),
      app,
      ...(implicit ? { implicit } : {}),
    };
  };

  const resolveBare = async (app: string, name: string): Promise<ResolvedAgent> => {
    const who = await identify(app, name);
    if (app === SPACE_APP && name === ASSISTANT_NAME) return { ...who, systemPrompt: withCatalogue(spaceAgentPrompt(opts.ws, opts.sharedSkills, opts.browser), SPACE_APP), tools: [] };
    if (app === SPACE_APP && name === FIXER_NAME) {
      const skillDir = opts.sharedSkills ? join(opts.sharedSkills, "app-fix") : undefined;
      const skill = skillDir ? await Bun.file(join(skillDir, "SKILL.md")).text().catch(() => "") : "";
      const prompt = [fixerSystemPrompt(opts.ws.home, skillDir ? join(skillDir, "scope.ts") : undefined), skill ? `--- The app-fix skill ---\n${skill.slice(0, MAX_CONTEXT)}` : ""].filter(Boolean).join("\n\n");
      return { ...who, systemPrompt: prompt, tools: [] };
    }
    if (app === SPACE_APP && name === DIRECTOR_NAME) {
      return { ...who, systemPrompt: withCatalogue(directorSystemPrompt(opts.ws.home, opts.teamRoster?.() ?? [], opts.sharedSkills), SPACE_APP), tools: opts.runTokens ? [...DELEGATE_TOOLS] : [] };
    }
    if (app === SPACE_APP && name === ENGINEER_NAME) {
      const skillDir = opts.sharedSkills ? join(opts.sharedSkills, "app-fix") : undefined;
      const skill = skillDir ? await Bun.file(join(skillDir, "SKILL.md")).text().catch(() => "") : "";
      const prompt = [engineerSystemPrompt(opts.ws.home, skillDir ? join(skillDir, "scope.ts") : undefined), skill ? `--- The app-fix skill (how the Fix Engineer changes an app; a brief from the Director replaces the Fix this request, your rules above replace its Source, Scope, Commit and Ship steps where they differ, and the RESULT line is optional) ---\n${skill.slice(0, MAX_CONTEXT)}` : ""].filter(Boolean).join("\n\n");
      return { ...who, systemPrompt: withCatalogue(prompt, SPACE_APP), tools: opts.runTokens ? [...ENGINEER_TOOLS] : [] };
    }
    if (app === SPACE_APP && name === PAGE_EDITOR_NAME) {
      // Its prompt, then the publish-page skill it publishes with; it works in the pages' work directory.
      await mkdir(who.cwd, { recursive: true });
      const skill = opts.sharedSkills ? await Bun.file(join(opts.sharedSkills, "publish-page", "SKILL.md")).text().catch(() => "") : "";
      const prompt = [pageEditorSystemPrompt(who.cwd), skill ? `--- The publish-page skill (its kinds/ files are in ${join(opts.sharedSkills!, "publish-page", "kinds")}) ---\n${skill.slice(0, MAX_CONTEXT)}` : ""].filter(Boolean).join("\n\n");
      return { ...who, systemPrompt: prompt, tools: [...PAGE_EDITOR_TOOLS] };
    }
    if (app === SPACE_APP && name === DEVELOPER_NAME) {
      // Its directory and prompt are the Develop session's, set by the chat route; this is the agent before a session names one.
      return { ...who, systemPrompt: developerSystemPrompt(who.cwd), tools: [] };
    }
    if (app === SPACE_APP && name === OPERATOR_NAME) return { ...who, systemPrompt: withCatalogue(operatorSystemPrompt(opts.ws.home), SPACE_APP), tools: [...OPERATOR_TOOLS] };
    if (app === SPACE_APP && name === PLATFORM_ENGINEER_NAME) return { ...who, systemPrompt: withCatalogue(platformEngineerSystemPrompt(opts.ws.home), SPACE_APP), tools: [...OPERATOR_TOOLS] };
    if (who.away) {
      const brief = await briefOf(who.away, name);
      // A directory of its own, empty: there is nothing of the app here to look at.
      await mkdir(who.cwd, { recursive: true });
      return { ...who, cwd: await realDir(who.cwd), systemPrompt: awayPrompt(who.away, brief, opts.machine ?? "this machine"), tools: [] };
    }
    const entry = registry.get(app);
    const a = agentOf(entry?.manifest, name);
    if (!entry || !a) throw new NotFound(`unknown agent: ${app}/${name}`);
    const source = await appSource(opts.ws, entry.manifest);
    return {
      ...who,
      ...(source ? { source } : {}),
      systemPrompt: [withCatalogue(await systemPromptFor(opts.ws, entry.manifest, a, source), app), agentSkillsPrompt(await resolveAgentSkills(a.skills, { app, appDir: entry.manifest.dir, ...(opts.sharedSkills ? { shared: opts.sharedSkills } : {}), appDirOf: (other) => registry.get(other)?.manifest.dir }))].filter(Boolean).join("\n\n"),
      tools: a.tools,
    };
  };

  const briefs = new Map<string, { at: number; brief: AwayBrief }>();
  /** What the app's machine says of its agent. Read again after a minute: a message and the process made ready for it ask one after the other. */
  const briefOf = async (at: AwayApp, name: string): Promise<AwayBrief> => {
    const key = `${awayName(at)}/${name}`, held = briefs.get(key);
    if (held && Date.now() - held.at < BRIEF_MS) return held.brief;
    const peer = opts.peers?.get(at.peer);
    if (!peer) throw new NotFound(`${at.peer} is not connected to this Space`);
    let res: Response;
    try {
      res = await peer.request(`/api/peer/agents/${encodeURIComponent(at.app)}/${encodeURIComponent(name)}/brief`, { signal: AbortSignal.timeout(BRIEF_WAIT_MS) });
    } catch (e) {
      throw new NoAnswer(`${at.peer} does not answer, and ${at.app} is there: ${(e as Error).message}`);
    }
    const body: unknown = await res.json().catch(() => null);
    if (!res.ok) throw new NotFound(`${at.peer}: ${isFields(body) && typeof body.error === "string" ? body.error : `it answered ${res.status}`}`);
    const brief = readBrief(body);
    briefs.set(key, { at: Date.now(), brief });
    return brief;
  };

  /** What a turn of `agent` has in its environment, its run token apart; `dir`: whose `.env` is read, null for nobody's. */
  const environment = async (agent: AgentIdentity, dir: string | null): Promise<Record<string, string | undefined>> => {
    let env: Record<string, string | undefined> = {
      ...process.env,
      ...(dir === null ? {} : await loadAppEnv(dir)),
      ...(opts.envFor && agent.app !== SPACE_APP && !agent.away ? await opts.envFor(agent.app) : {}),
      // Which agent this turn is, for a command the agent runs that wants to return to this conversation later.
      SPACE_AGENT_ID: agent.id,
    };
    // A turn's `space` command is this Server's own and reaches this Space, whatever the workspace's `.env` or the
    // service manager's PATH say.
    if (opts.apiUrl) env.SPACE_API_URL = opts.apiUrl;
    const path = pathOf(env);
    const bin = join(SPACE_ROOT, "bin");
    if (path !== undefined && path.split(delimiter)[0] !== bin) env = withPath(env, `${bin}${delimiter}${path}`);
    delete env.SPACE_RUN_TOKEN;
    return env;
  };

  /** The runtime that ran a session, and so keeps its record. */
  const runtimeOfSession = (agent: AgentIdentity, sid: string) => {
    const previous = sessions.get(agent.id, sid);
    const isBase = agent.id === ASSISTANT_AGENT;
    return opts.runtimes.get(previous?.runtime ?? (isBase ? (previous ? "claude" : agent.runtime!) : agent.runtime ?? "claude"));
  };

  /** A session's transcript from the runtime that ran it; `home` (tests) reads Claude Code's from elsewhere. */
  const transcriptOf = async (agent: AgentIdentity, sid: string): Promise<TranscriptMessage[] | null> => {
    const runtime = runtimeOfSession(agent, sid);
    // A session with a directory of its own (a Develop session's) is filed under that directory.
    const cwd = sessions.cwdOf(agent.id, sid) ?? agent.cwd;
    return opts.home && runtime?.kind === "claude-code" ? await readClaudeTranscript(cwd, sid, opts.home) : runtime?.transcript ? await runtime.transcript(cwd, sid) : null;
  };

  // The search index follows every turn's end; the sessions it has never seen are read once, in the background.
  const indexer = opts.index?.available
    ? new SessionIndexer(opts.index, async (id, sid) => {
        const [app, name] = id.split("/");
        const agent = await identify(app ?? "", name ?? "").catch(() => null);
        const messages = agent ? await transcriptOf(agent, sid) : null;
        // What the person wrote is found and shown, not what was put before it.
        return messages?.map((m) => (m.role === "user" ? { ...m, text: personMessage(m.text).text } : m)) ?? null;
      })
    : null;
  if (indexer) {
    runs.watch((news) => {
      if (news.type === "run" && news.run.status !== "running" && news.run.sid) indexer.touch(news.run.agent, news.run.sid);
    });
    indexer.backfill(sessions.all());
  }

  const intentContext = async (agentId: string, skills: string[]) => {
    const [app, name] = agentId.split("/");
    const agent = await resolveAgent(app!, name!);
    if (!agent.appDir) throw new Error("Skill intents require an app agent");
    return skillContext(agent.appDir, skills);
  };

  const availableIntents = async (definitions = opts.shortcuts?.agentIntents() ?? []): Promise<AgentIntentView[]> => {
    return Promise.all(definitions.map(async (intent) => {
      try {
        await intentContext(intent.agent, intent.skills);
        return { ...intent, available: true };
      } catch (e) { return { ...intent, available: false, reason: (e as Error).message }; }
    }));
  };

  /** The peers' app agents as they run on this machine (away.ts), with its models: of each peer that runs an app's commands for one. */
  const awayAgents = (hidden: Set<string>): AgentView[] =>
    [...(opts.peers?.agents(hidden) ?? []), ...(opts.peers?.implicitAgents(hidden) ?? [])].flatMap(({ peer, standIn: _, ...a }) => {
      if (!peer || a.app === SPACE_APP || !opts.peers?.get(peer)?.snapshot?.appCommands) return [];
      const app = awayName({ app: a.app, peer }), model = agentDefault(app, {});
      return [{ ...a, id: `${app}/${a.name}`, app, away: { app: a.app, peer }, runtime: model.slice(0, model.indexOf("/")), defaultModel: model, ...chatChoices(opts.runtimes) }];
    });

  /** Every agent the list shows: the Space's own, the visible apps', the peers'; `develop` keeps the Developer (this Space's own), `icons` applies the icon packs. */
  const listAgents = async (q: { icons: boolean; develop: boolean; implicit: boolean; away?: boolean }): Promise<AgentView[]> => {
    const lay = layout.read();
    const hidden = new Set(lay.hidden);
    // As a turn without a model resolves it: the assistant by the Space's default, a team member by its team model, the others by their app's layers.
    // One of the Space's own whose model nobody chose may be started on another while the default is signed out.
    const standIn = opts.standIn?.();
    const agents: AgentView[] = builtinAgentViews(opts.runtimes, baseDefault()).map((a) => {
      const chosen = opts.teamModel?.(a.id);
      const defaultModel = a.id === ASSISTANT_AGENT ? baseValue() : agentDefault(SPACE_APP, chosen ? { model: chosen } : { runtime: a.runtime });
      return { ...a, ...(standIn && !chosen ? { standIn } : {}), runtime: defaultModel.slice(0, defaultModel.indexOf("/")), defaultModel };
    });
    for (const { manifest } of registry.list()) {
      if (hidden.has(manifest.app) || manifest.status === "archived") continue;
      for (const a of manifest.agents) {
        const model = agentDefault(manifest.app, a);
        agents.push(agentView(manifest, a, { runtime: model.slice(0, model.indexOf("/")), defaultModel: model, ...chatChoices(opts.runtimes) }));
      }
      const own = q.implicit ? agentDefault(manifest.app, {}) : "";
      const view = own ? implicitView(manifest, { runtime: own.slice(0, own.indexOf("/")), defaultModel: own, ...chatChoices(opts.runtimes) }) : undefined;
      if (view) agents.push(view);
    }
    agents.push(...(opts.peers?.agents(hidden) ?? []), ...(q.implicit ? opts.peers?.implicitAgents(hidden) ?? [] : []), ...(q.away ? awayAgents(hidden) : []));
    const icons = opts.icons && q.icons ? await opts.icons.overrides() : undefined;
    // The Developer works only on the Develop page (docs/develop.md#usage-and-status): not in the Chat window, not a
    // tile of its own, not a peer's to a hub. The page asks for it with `develop=1`, this Space's own only.
    const offered = agents.filter((a) => !(a.app === SPACE_APP && a.name === DEVELOPER_NAME) || (q.develop && !a.peer));
    const listed = orderBy(offered, lay.order.agents, (a) => a.id, (a) => (a.peer ? 1 : 0));
    return icons ? listed.map((a) => applyToAgent(icons, a)) : listed;
  };

  /**
   * A session's restored transcript with its cards; null without a transcript. A person's message is shown
   * as they wrote it (`personMessage`), an attachment kept as `attached`. `context` is the session's page context: its row's, else
   * the one its first message carries (a session without a row). `archivedText`: the runtime deleted its record,
   * and these are the words the search index kept. `archived`: the runtime put the session away and refuses to go on with it.
   */
  const sessionTranscript = async (agent: AgentIdentity, sid: string, local: boolean): Promise<{ messages: SessionMessage[]; context: Anchor | null; archivedText?: true; archived?: true } | null> => {
    // The runtime that ran the session keeps its record.
    const messages = await transcriptOf(agent, sid);
    const kept = messages?.length ? null : storedText(agent.id, sid);
    if (kept || !messages) return kept;
    const archived = await runtimeOfSession(agent, sid)?.archived?.(sid);
    const cardsApp = cardApp(agent.id);
    let carried: Anchor | undefined;
    const shown = messages.map((m): SessionMessage => {
      if (m.role !== "user") return m;
      const { context, ...said } = personMessage(m.text);
      carried ??= context;
      const { images, ...rest } = m;
      return { ...rest, ...said, ...(images ? { images: images.map(namedImage) } : {}) };
    });
    return { messages: transcriptCards(shown, cardsApp ? cardLink(cardsApp, local) : null), context: storedAnchor(agent.id, sid) ?? carried ?? null, ...(archived ? { archived } : {}) };
  };
  /** What the search index kept of a session, for one its runtime has no transcript of any more. */
  const storedText = (agent: string, sid: string) => {
    const messages = opts.index?.stored(agent, sid);
    return messages ? { messages, context: storedAnchor(agent, sid) ?? null, archivedText: true as const } : null;
  };
  /** The page context recorded with a session, cleaned again as it is read. */
  const storedAnchor = (agent: string, sid: string): Anchor | undefined => {
    const stored = sessions.contextOf(agent, sid);
    if (!stored) return undefined;
    try {
      const raw: unknown = JSON.parse(stored);
      return parseAnchor(raw);
    } catch {
      return undefined;
    }
  };

  /**
   * Whether the agent's own output in session `sid` named `path`: a run still answering, else its
   * transcript, else a run that ended (its kept events may be megabytes, so they are read last: a
   * runtime without a transcript, or an answer the transcript does not hold as the reply's text).
   * `inRun` reads a run's lines, `inReply` a reply of the transcript.
   */
  const sessionSays = async (agent: AgentIdentity, sid: string, inRun: (lines: string[]) => boolean, inReply: (text: string) => boolean): Promise<boolean> => {
    const ofSession = runs.list({ agent: agent.id, limit: 200 }).filter((r) => r.sid === sid || r.sessionId === sid);
    const runNames = (id: string): boolean => {
      const lines: string[] = [];
      const off = runs.subscribe(id, 0, { onEvent: (ev) => void lines.push(ev.line), onEnd: () => {} });
      off?.();
      return inRun(lines);
    };
    if (ofSession.some((r) => r.status === "running" && runNames(r.id))) return true;
    const messages = await transcriptOf(agent, sid).catch(() => null);
    if (messages?.some((m) => m.role === "ai" && inReply(m.text))) return true;
    return ofSession.some((r) => r.status !== "running" && runNames(r.id));
  };
  const sessionNames = (agent: AgentIdentity, sid: string, path: string) => sessionSays(agent, sid, (lines) => lines.some((l) => namesPath(l, path)), (text) => namesPath(text, path));
  /** The file on this machine that a reply of the session means by `said`. */
  const pathIn = (agent: AgentIdentity, sid: string, said: string) => wholePath(said, sessions.cwdOf(agent.id, sid) ?? agent.cwd, opts.home ?? homedir());
  const sessionLinks = (agent: AgentIdentity, sid: string, path: string) => sessionSays(agent, sid, (lines) => replyTexts(lines).some((text) => linksTo(text, path)), (text) => linksTo(text, path));

  const routes: Routes = {
    "/api/shortcuts/resolve": {
      POST: wrap(async (req) => {
        const body = await req.json().catch(() => null);
        if (!body || typeof body.text !== "string" || body.text.length > 4000 || typeof body.timezone !== "string" || !isTimezone(body.timezone)) {
          return error(400, "Expected text (at most 4000 characters) and an IANA timezone");
        }
        const found = intents(body.text, opts.actionCatalogue?.() ?? [], body.timezone);
        const definitions = (opts.shortcuts?.agentIntents() ?? []).map((i) => ({ ...i, available: true }));
        // Precedence: arithmetic and conversions, then app action sentence patterns, then agent
        // intents, then keywords and names. A complete app pattern match leaves agents out.
        const direct = found.some((i) => i.kind === "calc" || i.kind === "convert" || (i.kind === "action" && i.pattern !== undefined));
        const matched = direct ? [] : matchAgentIntents(body.text, definitions);
        const agents = await availableIntents(matched);
        // Resolve precedence here, including unavailable agents: clients must never receive
        // an ordinary action as an implicit fallback for a matching skill intent.
        const selected = agents.length ? [] : found;
        return json({ ok: true, intents: selected, agentIntents: agents, ambiguous: agents.length ? agents.length > 1 : selected.some((i) => i.kind === "action" && i.ambiguous) });
      }),
    },
    "/api/shortcuts/interpret": {
      POST: wrap(async (req) => {
        const body = await req.json().catch(() => null);
        if (!body || typeof body.text !== "string" || body.text.length > 4000 || typeof body.timezone !== "string" || !isTimezone(body.timezone)) {
          return error(400, "Expected text (at most 4000 characters) and an IANA timezone");
        }
        if (!opts.interpret) return error(503, "Model interpretation is unavailable");
        // Short text, arithmetic and conversions never reach the model.
        if (!wantsInterpretation(body.text)) return json({ ok: true, skipped: true, interpretation: null });
        const actions = opts.actionCatalogue?.() ?? [];
        const enabled = (opts.shortcuts?.agentIntents() ?? []).filter((i) => i.enabled).map((i) => ({ ...i, available: true }));
        const agents = (await availableIntents(enabled)).filter((i) => i.available);
        const now = Date.now();
        // The request's signal: a person who typed on cancels the call.
        const answer = await opts.interpret(interpretPrompt(body.text, actions, agents, body.timezone, now), INTERPRET_SYSTEM, req.signal);
        const found = answer === undefined ? null : parseInterpretation(answer, actions, agents, body.timezone, now);
        const interpretation = found?.kind === "agent" ? { kind: "agent", intent: agents.find((i) => i.id === found.id)! } : found;
        return json({ ok: true, skipped: false, interpretation, ...(answer === undefined ? { failed: true } : {}) });
      }),
    },
    "/api/shortcuts/agent-intents": {
      GET: wrap(async () => {
        return json({ ok: true, intents: await availableIntents() });
      }),
      POST: wrap(async (req) => {
        if (!opts.shortcuts) return error(503, "Agent intent storage is unavailable");
        const intent = parseAgentIntent(await req.json());
        // Disabling a removed agent's routing must remain possible.
        if (intent.enabled) await intentContext(intent.agent, intent.skills);
        opts.shortcuts.setAgentIntent(intent);
        return json({ ok: true, intent });
      }),
    },
    "/api/agents": {
      GET: async (req) => {
        const q = new URL(req.url).searchParams;
        const owner = ((await opts.callerApp?.(req)) ?? null) === null;
        return json({ ok: true, agents: await listAgents({ icons: q.get("icons") !== "manifest", develop: q.get("develop") === "1", implicit: q.get("implicit") === "1" && owner, away: q.get("away") === "1" && owner }) });
      },
    },

    "/api/agents/:app/:agent/chat": {
      POST: takenOnce(async (req, body) => {
        const agent = await resolveAgent(req.params.app ?? "", req.params.agent ?? "");
        let message = typeof body.message === "string" ? sentWords(body.message) : "";
        const images = parseChatImages(body.images);
        // One more item or a short selection the person attached to this message (agents/anchor.ts).
        const attach = parseAttach(body.attach);
        // Not the message's words but a field of its own: what goes before a message (what was attached, what a card
        // changed) would keep the runtime from reading a command in it.
        const command = CHAT_COMMANDS.find((c) => c === body.command);
        if (body.command !== undefined && !command) return error(400, `command must be one of ${CHAT_COMMANDS.join(", ")}`);
        if (body.aside !== undefined && typeof body.aside !== "boolean") return error(400, "aside must be true or false");
        const aside = body.aside === true;
        const warm = turnOptions(req).warm === true;
        if ((command || aside) && (warm || body.fork !== undefined || images.length || attach || body.context !== undefined || body.intentId !== undefined || (command && aside))) return error(400, `${command ?? "aside"} goes with nothing but its words`);
        if (command) message = `/${command} ${message.replace(new RegExp(`^/${command}(?=\\s|$)`, "i"), "").trim()}`.trim();
        if (!message && !images.length && !attach && !warm) return error(400, "message is required");
        if (!message) message = images.length ? IMAGES_ALONE : "Please look at what I attached.";
        if (message.length > MAX_MESSAGE) return error(400, `message is longer than ${MAX_MESSAGE} characters`);
        let sessionId = typeof body.sessionId === "string" && SESSION_ID_RE.test(body.sessionId) ? body.sessionId : undefined;
        if (opts.isTalk && ((await opts.callerApp?.(req)) ?? null) !== null) {
          const at = { ...(typeof body.conversationId === "string" ? { conversation: body.conversationId } : {}), ...(sessionId ? { sid: sessionId } : {}) };
          if (opts.isTalk(agent.id, at)) return error(403, TALK_ONLY);
        }
        // A conversation of the list: its session as the runtime names it now, whatever one the client last saw.
        const conversations = opts.conversations?.();
        let conversation: string | undefined;
        if (body.conversationId !== undefined) {
          if (typeof body.conversationId !== "string") return error(400, "conversationId must be a string");
          if (!conversations) return error(501, "this Space keeps no conversation list");
          const turn = conversations.turn(body.conversationId, agent.id);
          if (!turn.ok) return error(turn.status, turn.error);
          sessionId = turn.sessionId;
          conversation = turn.expect;
          if (turn.develop !== undefined) body.develop = turn.develop;
        }
        if (body.fork !== undefined && typeof body.fork !== "boolean") return error(400, "fork must be true or false");
        let fork = body.fork === true;
        // A Developer turn runs in the directory of the Develop session it names, on that session's
        // conversation: both come from the session row, never from the body (docs/develop.md#the-chat-route).
        const developer = agent.id === DEVELOPER_AGENT;
        let developId: number | undefined;
        let developFork = false;
        // Rewind (docs/develop.md#checkpoints-and-rewind): a rewound conversation forks at an earlier message.
        let resumeAt: string | undefined;
        if (developer) {
          if (!opts.develop) return error(501, "the Developer works on the Develop page, which this Space does not serve");
          const id = (v: unknown) => (typeof v === "number" && Number.isSafeInteger(v) && v > 0 ? v : undefined);
          const session = id(body.develop), project = warm ? id(body.project) : undefined;
          if (session === undefined && project === undefined) return error(400, "the Developer works in a Develop session: name it as develop (its id)");
          const dir: Awaited<ReturnType<DevelopTurns["turn"]>> = session === undefined ? await opts.develop.place({ project: project! }) : warm ? await opts.develop.place({ session }) : await opts.develop.turn(session);
          if (!dir.ok) return error(dir.status, dir.error);
          if (sessionId && sessionId !== dir.sid) return error(400, "sessionId is not this Develop session's conversation");
          developId = session;
          sessionId = dir.sid ?? undefined;
          // Fork from here (docs/develop.md#transcript): a session made as a copy forks on its first turn.
          if (dir.forkOf) {
            if (fork) return error(400, "this Develop session forks on its first turn already");
            sessionId = dir.forkOf;
            fork = true;
            developFork = true;
            resumeAt = dir.forkAt;
          }
          agent.cwd = dir.cwd;
          agent.systemPrompt = developerSystemPrompt(dir.cwd);
        }
        if (agent.implicit && !sessionId && registry.get(agent.app)?.manifest.agents.length) throw new NotFound(`unknown agent: ${agent.id}`);
        // A conversation stays in the directory it began in, where its runtime filed it, also once the app's source
        // appears or the app declares an `assistant` of its own.
        const began = !developer && sessionId ? sessions.cwdOf(agent.id, sessionId) : null;
        if (began && existsSync(began)) agent.cwd = began;
        if ((command || aside) && (!sessionId || fork)) return error(409, `nothing was said in this conversation yet; there is nothing to ${command ?? "ask about"}`);
        if (aside) fork = true;
        if (fork && !sessionId) return error(400, "a fork needs the sessionId of the conversation to copy");
        // The page context is fixed when a conversation begins: a turn that goes on with one ignores the
        // request's, so a page cannot move it later. The runtime keeps it in the session from the first turn on.
        const anchor = sessionId ? undefined : parseAnchor(body.context);
        let skillIntent = sessionId ? sessions.intentContext(agent.id, sessionId) : null;
        if (body.intentId !== undefined) {
          if (typeof body.intentId !== "string") return error(400, "intentId must be a string");
          if (typeof body.timezone !== "string" || !isTimezone(body.timezone)) return error(400, "Agent intent requires an IANA timezone");
          skillIntent = { id: body.intentId, timezone: body.timezone };
        }
        let stamp = "";
        if (skillIntent) {
          const intent = opts.shortcuts?.agentIntents().find((i) => i.id === skillIntent.id);
          if (!intent || !intent.enabled) return error(404, "Unknown or disabled agent intent");
          if (intent.agent !== agent.id) return error(400, "Intent belongs to a different agent");
          const context = await intentContext(intent.agent, intent.skills);
          // The request time travels with the message, not in the system prompt: a system prompt that
          // changes every turn defeats prompt caching and restarts the conversation's live process.
          agent.systemPrompt = [agent.systemPrompt, `User timezone: ${skillIntent.timezone}. Each message starts with its request time. Interpret relative dates in the user's timezone.`, context].filter(Boolean).join("\n\n");
          stamp = requestTime(new Date());
        }
        // A chat runs where its app lives (docs/model-machines.md): another machine's runtime is that machine's agent.
        const onMachine = typeof body.model === "string" ? splitMachine(body.model) : undefined;
        if (onMachine) return error(400, `a chat runs where its app lives; open ${onMachine.machine}/${agent.id} for ${onMachine.machine}'s runtimes`);
        if (body.model !== undefined && (typeof body.model !== "string" || !(MODEL_RE.test(body.model) || gatewayModelOf(body.model)))) return error(400, "invalid model");
        const reqModel = body.model as string | undefined;
        const isBase = agent.id === ASSISTANT_AGENT;
        const previous = sessionId ? sessions.get(agent.id, sessionId) : null;
        // A session recorded before runtimes were stored ran on Space Assistant's Claude or the agent's manifest runtime.
        const legacyRuntime = isBase ? "claude" : agent.runtime ?? "claude";
        const appDefault = isBase ? undefined : agentDefault(agent.app, agent);
        const defaultRuntime = appDefault ? appDefault.slice(0, appDefault.indexOf("/")) : agent.runtime!;
        const runtimeName = previous?.runtime ?? (previous ? legacyRuntime : defaultRuntime);
        // A legacy bare SPACE_CHAT_MODEL (normally sonnet) belongs to Claude, not a Codex-only installation.
        const configuredDefault = isBase ? baseDefault() : appDefault;
        const defaultModel = !isBase || configuredDefault?.includes("/") || opts.runtimes.get(runtimeName)?.kind === "claude-code" ? configuredDefault : undefined;
        // A session keeps the bare model beside its runtime, and a gateway's (`anthropic/claude-…`) has a slash of its own.
        const kept = previous?.runtime && previous.model ? `${previous.runtime}/${previous.model}` : previous?.model;
        const requested = reqModel ?? kept ?? (runtimeName === defaultRuntime ? defaultModel : undefined);
        const selected = requested?.includes("/") ? requested : `${runtimeName}/${requested ?? "intermediate"}`;
        const selectedName = selected.slice(0, selected.indexOf("/"));
        if (sessionId && selectedName !== runtimeName) return error(400, "start a new conversation to switch runtimes");
        const configured = opts.runtimes.get(selectedName);
        if (!configured) return error(501, `runtime ${selectedName} is not configured on this space`);
        if (!configured.capabilities.chat) return error(501, `runtime ${selectedName} does not support chat`);
        const runtime = configured;
        const features = chatFeatures(runtime);
        if (command && !features[command]) return error(501, `runtime ${runtime.name} cannot ${command} a conversation`);
        if (aside && !features.aside) return error(501, `runtime ${runtime.name} cannot answer a side question`);
        if (fork && !aside && !features.fork) return error(501, `runtime ${runtime.name} cannot fork a conversation; start a new one instead`);
        // Claude Code's print mode, and Codex's app-server (a live turn: `thread/fork` through an earlier turn).
        const traits = kindTraits(runtime.kind);
        if (resumeAt && traits?.resumeAt !== "always" && !(traits?.resumeAt === "interactive" && body.interactive === true)) return error(501, `runtime ${runtime.name} cannot resume a conversation at an earlier message`);
        // The client answers approvals and may steer the turn: a live process (docs/runtimes.md#live-chat).
        const asked = typeof body.permissionMode === "string" ? body.permissionMode : undefined;
        const held = turnOptions(req).held === true;
        const permissionMode = aside ? "plan" : opts.clipMode && (held || (await opts.callerApp?.(req))) ? opts.clipMode(agent.id, asked) : asked;
        // ai-space's own turn that gets less than it asked for has to be able to ask the person.
        const interactive = body.interactive === true || !!command || aside || (held && permissionMode !== asked);
        if (images.length && !supportsChatImages(runtime.kind, interactive)) {
          return error(400, traits?.chatImagesRefusal ?? "This runtime does not support chat images");
        }
        // A tier the runtime has no model for (DeepSeek Harness) leaves the runtime's own default.
        const tier = !isGatewayRuntime(selectedName) && (MODEL_TIERS as readonly string[]).includes(selected.slice(selectedName.length + 1));
        const model = tier && !opts.runtimes.tierOptions({ all: true }).some((o) => o.value === selected) ? undefined : opts.runtimes.resolve(selected).model;
        if (body.effort !== undefined && !(CHAT_EFFORTS as readonly unknown[]).includes(body.effort)) return error(400, `effort must be one of ${CHAT_EFFORTS.join(", ")}`);
        const effort = body.effort as ChatEffort | undefined;
        // A Develop session's directory is the person's project, not an app: its .env is not the agent's.
        // The implicit assistant's is the installed app's, not the source checkout's own.
        const env = await environment(agent, developer ? null : (agent.implicit || began) && agent.appDir ? agent.appDir : agent.cwd);
        // Every conversation has a run token (docs/orders.md#who-may-call), the same for each of its turns; one another
        // Space delegated to (`delegated`) has none: it starts no conversations of its own.
        // Set in process only (agents/turn.ts): the delegation this turn works for (agents/delegations.ts); a group's
        // turn (orders/groups.ts) asks for no token: in a group a member hands over with @. And the run's trigger
        // (a delegation's result); a request from outside cannot carry any of them.
        const inProcess = turnOptions(req);
        const delegation = inProcess.delegation;
        const minted = inProcess.noRunToken || aside || body.delegated === true ? undefined : warm ? opts.runTokens?.warm(agent.id, sessionId) : opts.runTokens?.mint(agent.id, { ...(sessionId && !fork ? { session: sessionId } : {}), ...(delegation !== undefined ? { delegation } : {}), level: levelOfMode(permissionMode) });
        if (minted) env.SPACE_RUN_TOKEN = minted.token;
        // The Director's own prompt has its rules; the Fix Engineer and the page editor do their one job themselves.
        const children = !!minted && ![DIRECTOR_AGENT, FIXER_AGENT, PAGE_EDITOR_AGENT].some((id) => id === agent.id)
          && (opts.mayDelegate?.({ agent: agent.id, ...(sessionId && !fork ? { session: sessionId } : {}), ...(delegation !== undefined ? { delegation } : {}) }) ?? true);
        const boards = !!minted && ![ASSISTANT_AGENT, FIXER_AGENT, PAGE_EDITOR_AGENT].some((id) => id === agent.id);
        // A client that answers approvals is a person's; an app does it for itself, and another Space's delegate is told of there.
        const unattended = !interactive || body.delegated === true || ((await opts.callerApp?.(req)) ?? null) !== null;
        // A delegate's reply goes to the agent that asked; the Fix Engineer's and the page editor's are read by their own pages.
        const choices = !!minted && !unattended && delegation === undefined && ![FIXER_AGENT, PAGE_EDITOR_AGENT].some((id) => id === agent.id);
        const stepTool = interactive && !aside && ![FIXER_AGENT, PAGE_EDITOR_AGENT].some((id) => id === agent.id) ? traits?.stepTool : null;
        const systemPrompt = [agent.systemPrompt, stepTool ? stepsPrompt(stepTool) : "", boards ? boardsPrompt : "", boards && opts.browser ? browserPrompt(agent.app !== SPACE_APP) : "", children ? childrenPrompt(agent.id) : "", choices ? choicesPrompt : "", choices && agent.id === DIRECTOR_AGENT ? "Your status line stays the last one: write the answers on the line above it." : ""].filter(Boolean).join("\n\n");
        const tools = children ? [...agent.tools, ...DELEGATE_TOOLS] : agent.tools;
        const spaceCommands = minted && permissionMode !== "plan" ? SPACE_COMMANDS : [];
        const delegates = children || (!!minted && agent.id === DIRECTOR_AGENT);
        const trigger = inProcess.trigger;
        // The app's source beside the installed copy the agent runs in: that directory of app-src/ and no other.
        const sourceDir = agent.source ? await realDir(agent.source.dir) : undefined;
        const source = sourceDir !== agent.cwd ? sourceDir : undefined;
        // What makes a live process this turn's (its directory, prompt, tools, environment) is all here now.
        const base = { sessionId, model, permissionMode, ...(effort ? { effort } : {}), interactive, systemPrompt, allowedTools: traits?.manifestTools ? [...tools, ...toolRules(spaceCommands)] : [], ...(minted && !traits?.manifestTools ? { spaceCommands: [...spaceCommands, ...(delegates ? [DELEGATE_COMMAND] : [])] } : {}), ...(agent.memoryDir ? { addDirs: [agent.memoryDir] } : {}), ...(source ? { workDirs: [source] } : {}), cwd: agent.cwd, env };
        if (warm) {
          const can = interactive && !fork && !!runtime.warm;
          if (can) runtime.warm!({ message: "", ...base });
          return json({ ok: true, warm: can });
        }
        // What the person changed through the last turn's cards goes before the message (docs/chat-cards.md).
        const changes = command || aside ? "" : cards.changesNote(agent.id, sessionId);
        let run;
        let current = fork ? undefined : sessionId;
        // Held code cannot be replaced, so an agent that installs its app's next version itself does not hold it.
        const release = agent.implicit || agent.source?.finish === "build" ? undefined : await opts.holdApp?.(agent.app);
        try {
          if (!aside) conversations?.expect(fork ? null : conversation ?? null);
          run = runs.start({
            agent: agent.id,
            runtime,
            model,
            ...(trigger ? { trigger } : {}),
            ...(changes || stamp || anchor || attach || aside ? { message } : {}),
            ...(aside ? { aside } : {}),
            unattended,
            // The manifest's tool list is Claude Code's syntax; other runtimes bound the agent by the permission mode's sandbox.
            turn: { message: command ? message : [aside ? ASIDE_NOTE : "", anchor ? dataBlock("context", anchor) : "", changes, attach ? dataBlock("attached", attach) : "", stamp, message].filter(Boolean).join("\n\n"), images, ...(command ? { command } : {}), ...(aside ? { aside } : {}), ...(fork ? { fork } : {}), ...(resumeAt ? { resumeAt } : {}), ...base },
            // A fork is a session of its own beside the one it copied, which it names as its parent. A runtime that reports
            // another id later (a turn it starts by itself) renames the session it is on now, not the one the turn began with.
            onSession: aside ? undefined : (sid) => {
              minted?.session(sid);
              const cwd = developer || agent.implicit ? agent.cwd : undefined;
              const now = current;
              current = sid;
              if (fork && now === undefined) sessions.record(agent.id, sid, undefined, ownWords(message).slice(0, 40), runtime.name, model, skillIntent ?? undefined, sessionId, cwd);
              else sessions.record(agent.id, sid, now, ownWords(message).slice(0, 40), runtime.name, model, skillIntent ?? undefined, undefined, cwd, anchor ? JSON.stringify(anchor) : undefined);
              // A fork is a conversation of its own: the Develop session goes on with the one it copied.
              if (developId !== undefined && (!fork || developFork)) opts.develop?.sessionStarted(developId, sid);
            },
          });
          if (developId !== undefined && !aside && (!fork || developFork)) opts.develop?.started(developId, run);
          if (release) runs.subscribe(run.id, run.lastSeq, { onEvent() {}, onEnd: release });
          minted?.bind(run.id);
        } catch (e) {
          release?.();
          minted?.drop();
          if (e instanceof RunBusyError) return error(409, e.message);
          if (e instanceof RunClosedError) return error(503, e.message);
          throw e;
        } finally {
          if (!aside) conversations?.expect(null);
        }
        const res = runResponse(runs, run.id, 0, { heartbeatMs: opts.heartbeatMs })!;
        const inConversation = aside ? undefined : conversations?.ofRun(run);
        if (inConversation) res.headers.set("x-conversation-id", inConversation);
        return res;
      }),
    },

    "/api/agents/:app/:agent/warm": {
      POST: wrap(async (req, server) => {
        if (opts.callerApp && (await opts.callerApp(req)) !== null) return error(403, "only the person's own page starts a process ahead of a message");
        // The chat route itself, up to where it would start the run: one path decides what the process must be.
        const chat = routes["/api/agents/:app/:agent/chat"] as { POST: Handler };
        return warmChat(chat.POST)(req, server);
      }),
    },

    "/api/agents/cards/state": {
      POST: wrap(async (req, server) => {
        const body = await bodyFields(req);
        const app = typeof body?.agent === "string" ? cardApp(body.agent) : null;
        if (!app) return error(400, "agent must be an app agent of this space");
        const card = parseCard(body?.card);
        if (!card) return error(400, "card is not a valid card");
        if (!card.state) return error(400, "this card has no state capability");
        const r = await callCard(app, card.state, { ids: card.items.map((i) => i.id) });
        if (!r.ok) return r.res;
        return json({ ok: true, items: parseItemStates(r.data.items, cardLink(app, isLocal(req, server))) });
      }),
    },

    "/api/agents/cards/action": {
      POST: wrap(async (req, server) => {
        const body = await bodyFields(req);
        const grant = typeof body?.token === "string" ? cards.grant(body.token) : undefined;
        if (!grant) return json({ ok: false, error: "this card is read-only now: the conversation has moved on", readOnly: true }, 409);
        const card = typeof body?.card === "number" ? grant.cards[body.card] : undefined;
        if (!card) return error(400, "card must be the index of a card of this token");
        const capability = typeof body?.action === "string" ? card.actions?.[body.action as keyof NonNullable<typeof card.actions>] : undefined;
        if (!capability) return error(400, "this card has no such action");
        if (body?.items !== undefined && (!Array.isArray(body.items) || !body.items.every((x) => typeof x === "string"))) return error(400, "items must be a list of item ids");
        const chosen = body?.items === undefined ? card.items : card.items.filter((i) => (body.items as string[]).includes(i.id));
        if (!chosen.length) return error(400, "no item of this card was chosen");
        const r = await callCard(grant.app, capability, { items: chosen.map((i) => ({ id: i.id, ...(i.version !== undefined ? { version: i.version } : {}) })) });
        if (!r.ok) return r.res;
        const items = parseItemStates(r.data.items, cardLink(grant.app, isLocal(req, server)));
        cards.removed(body!.token as string, items.filter((i) => i.status === "removed" && chosen.some((c) => c.id === i.id)).map((i) => i.id));
        return json({ ok: true, items });
      }),
    },

    "/api/agents/runs": {
      GET: wrap((req) => {
        const agent = new URL(req.url).searchParams.get("agent");
        return json({ ok: true, runs: runs.list({ ...listQuery(req), ...(agent ? { agent } : {}) }) });
      }),
    },

    "/api/agents/:app/:agent/runs": {
      GET: wrap(async (req) => {
        const agent = `${req.params.app}/${req.params.agent}`;
        const id = new URL(req.url).searchParams.get("sent");
        return json({ ok: true, runs: runs.list({ ...listQuery(req), agent }), ...(id ? { sent: await sent.of(agent, id) } : {}) });
      }),
    },

    "/api/agents/:app/:agent/runs/:id": {
      GET: wrap((req) => json({ ok: true, run: runOf(req) })),
    },

    "/api/agents/watch": {
      GET: wrap(() => watchResponse(runs, null, { heartbeatMs: opts.heartbeatMs })),
    },

    "/api/agents/:app/:agent/watch": {
      GET: wrap((req) => watchResponse(runs, `${req.params.app}/${req.params.agent}`, { heartbeatMs: opts.heartbeatMs })),
    },

    "/api/agents/:app/:agent/runs/:id/events": {
      GET: wrap((req) => {
        const run = runOf(req);
        const q = new URL(req.url).searchParams;
        const count = (raw: string | null) => (Number(raw) > 0 && Number.isFinite(Number(raw)) ? Number(raw) : undefined);
        // `after` from the query, else the browser's own reconnect header.
        return runResponse(runs, run.id, count(q.get("after") ?? req.headers.get("last-event-id")) ?? 0, { heartbeatMs: opts.heartbeatMs, tail: count(q.get("tail")), to: count(q.get("to")) }) ?? error(404, "unknown run");
      }),
    },

    "/api/agents/:app/:agent/runs/:id/stop": {
      POST: wrap((req) => {
        const run = runOf(req);
        const stopped = runs.stop(run.id);
        return json({ ok: true, stopped, run: runs.get(run.id) });
      }),
    },

    "/api/agents/:app/:agent/runs/:id/steer": {
      POST: takenOnce(async (req, body) => {
        const run = runOf(req);
        const message = typeof body.message === "string" ? sentWords(body.message) : "";
        const images = parseChatImages(body.images);
        const attach = parseAttach(body.attach);
        if (!message && !images.length && !attach) return error(400, "message is required");
        if (message.length > MAX_MESSAGE) return error(400, `message is longer than ${MAX_MESSAGE} characters`);
        const text = message || (images.length ? IMAGES_ALONE : "Please look at what I attached.");
        try {
          await runs.steer(run.id, { message: attach ? `${dataBlock("attached", attach)}\n\n${text}` : text, images });
        } catch (e) {
          if (e instanceof RunStateError) return error(409, e.message);
          throw e;
        }
        return json({ ok: true });
      }),
    },

    "/api/agents/:app/:agent/runs/:id/approvals/:rid": {
      POST: wrap(async (req) => {
        const run = runOf(req);
        if (isOwnRequest(req.params.rid) && opts.callerApp && (await opts.callerApp(req)) !== null) return error(403, ANSWERED_IN_SPACE);
        const body = await bodyFields(req);
        const decision = body?.decision;
        if (!(APPROVAL_DECISIONS as readonly unknown[]).includes(decision)) return error(400, `decision must be one of ${APPROVAL_DECISIONS.join(", ")}`);
        const answers = parseAnswers(body?.answers);
        if (answers === false) return error(400, "answers must map question ids to lists of strings");
        // "Allow for this session" (docs/develop.md#transcript): with allow only, and a scope the runtimes know.
        const scope = body?.scope;
        if (scope !== undefined && (decision !== "allow" || !(APPROVAL_SCOPES as readonly unknown[]).includes(scope))) return error(400, `scope must be one of ${APPROVAL_SCOPES.join(", ")}, with allow`);
        const answered = scope ? runs.respond(run.id, req.params.rid ?? "", decision as ApprovalDecision, answers, scope as ApprovalScope) : runs.respond(run.id, req.params.rid ?? "", decision as ApprovalDecision, answers);
        return answered ? json({ ok: true }) : error(409, "this request is no longer waiting for an answer");
      }),
    },

    "/api/agents/:app/:agent/sessions": {
      GET: wrap(async (req) => {
        const agent = await identify(req.params.app ?? "", req.params.agent ?? "");
        const forkable = (runtime: string | null | undefined) => {
          const r = opts.runtimes.get(runtime ?? agent.runtime ?? "claude");
          return r ? chatFeatures(r).fork : false;
        };
        return json({ ok: true, sessions: sessions.list(agent.id).map((s) => ({ ...s, parent: s.parent ?? null, forkable: forkable(s.runtime) })) });
      }),
    },

    "/api/sessions/search": {
      GET: wrap((req) => {
        const q = new URL(req.url).searchParams;
        const words = (q.get("q") ?? "").trim();
        if (!words) return error(400, "q is required: the words to look for");
        if (words.length > 200) return error(400, "q is longer than 200 characters");
        if (!opts.index?.available) return error(501, "full-text search is not available on this Space");
        const limit = Number(q.get("limit"));
        const agent = q.get("agent");
        return json({ ok: true, hits: opts.index.search(words, { ...(agent ? { agent } : {}), ...(Number.isFinite(limit) && limit > 0 ? { limit } : {}) }) });
      }),
    },

    "/api/agents/:app/:agent/sessions/:sid": {
      GET: wrap(async (req, server) => {
        const sid = req.params.sid ?? "";
        if (!SESSION_ID_RE.test(sid)) return error(400, "invalid session id");
        // An agent that is gone (its app uninstalled) leaves its conversations readable from the stored text.
        const id = `${req.params.app}/${req.params.agent}`;
        const agent = await identify(req.params.app ?? "", req.params.agent ?? "").catch((e: unknown) => { if (e instanceof NotFound) return null; throw e; });
        const restored = agent ? await sessionTranscript(agent, sid, isLocal(req, server)) : storedText(id, sid);
        if (!restored) return error(404, agent ? "transcript not found" : `unknown agent: ${id}`);
        return json({ ok: true, ...restored, ...messagesPart<SessionMessage>(req, restored.messages) });
      }),
    },

    "/api/agents/:app/:agent/sessions/:sid/image": {
      GET: wrap(async (req) => {
        const agent = await identify(req.params.app ?? "", req.params.agent ?? "");
        const sid = req.params.sid ?? "";
        if (!SESSION_ID_RE.test(sid)) return error(400, "invalid session id");
        const asked = new URL(req.url).searchParams;
        const sent = asked.get("sent");
        if (sent !== null) {
          if (!SENT_ID_RE.test(sent)) return error(400, "sent must be the id of a picture the transcript names");
          const messages = await transcriptOf(agent, sid);
          const image = messages?.flatMap((m) => (m.role === "user" ? m.images ?? [] : [])).find((x) => sentId(x.data) === sent);
          return image ? sentImage(image) : error(404, "no message in this conversation has that picture");
        }
        const said = asked.get("path") ?? "";
        const path = pathIn(agent, sid, said);
        if (!path || !replyImageType(path)) return error(400, "path must be the path of a png, jpg, gif or webp picture");
        // Any mention of a whole path will do; a few letters of a relative one could be found anywhere.
        if (!(await (isAbsolute(said) ? sessionNames : sessionLinks)(agent, sid, said))) return error(404, "no reply in this conversation names that picture");
        return replyImage(path);
      }),
    },

    "/api/agents/:app/:agent/sessions/:sid/file": {
      GET: wrap(async (req) => {
        const agent = await identify(req.params.app ?? "", req.params.agent ?? "");
        const sid = req.params.sid ?? "";
        if (!SESSION_ID_RE.test(sid)) return error(400, "invalid session id");
        const said = new URL(req.url).searchParams.get("path") ?? "";
        const path = pathIn(agent, sid, said);
        if (!path) return error(400, "path must be a file's path");
        if (!(await sessionLinks(agent, sid, said))) return error(404, "no reply in this conversation links to that file");
        return replyFile(req, path, { home: opts.ws.home, bases: [agent.cwd, sessions.cwdOf(agent.id, sid)].filter((d): d is string => !!d), ...(opts.dbPath ? { db: opts.dbPath } : {}) });
      }),
    },
  };

  /** An agent of an app here as one on a connected Space is told of it and works in it (away-serve.ts). */
  const awayRoutes = createAwayServeRoutes({
    brief: async (app, name) => {
      const entry = registry.get(app), a = agentOf(entry?.manifest, name);
      if (!entry || !a) return undefined;
      const m = entry.manifest;
      return { title: m.title ?? m.app, ...(m.description !== undefined ? { description: m.description } : {}), dir: resolve(m.dir, a.cwd), words: await awayWords(m, a) };
    },
    workplace: async (app, name) => {
      const entry = registry.get(app), a = agentOf(entry?.manifest, name);
      if (!entry || !a) return undefined;
      const release = await opts.holdApp?.(app);
      try {
        // The installed app's directory, the implicit assistant's too: its source is changed by a conversation here.
        const dir = await realDir(resolve(entry.manifest.dir, a.cwd));
        return { dir, env: await environment(await identify(app, name), dir), ...(release ? { release } : {}) };
      } catch (e) {
        release?.();
        throw e;
      }
    },
    log: (line) => console.log(line),
  });
  /** What an app tells its agent wherever that runs: its prompt file, its AGENTS.md, its skills and its own capabilities. */
  const awayWords = async (m: Manifest, a: ManifestAgent): Promise<string> => {
    const prompt = a.prompt ? Bun.file(join(m.dir, a.prompt)) : undefined;
    const skills = agentSkillsPrompt(await resolveAgentSkills(a.skills, { app: m.app, appDir: m.dir, ...(opts.sharedSkills ? { shared: opts.sharedSkills } : {}), appDirOf: (other) => registry.get(other)?.manifest.dir }));
    const own = capabilitiesPrompt((opts.capabilities?.() ?? []).filter((c) => c.app === m.app), { self: m.app });
    return [prompt && (await prompt.exists()) ? (await prompt.text()).trim() : "", await readGuide(m.dir), skills, own].filter(Boolean).join("\n\n");
  };

  return {
    routes,
    awayRoutes,
    localChoices: (app, name) => {
      // The same values `GET /api/agents` lists for the agent, whether or not the panel hides its app.
      const withKinds = (options: NonNullable<AgentView["modelOptions"]>) => options.map((o) => ({ ...o, images: supportsChatImages(opts.runtimes.get(o.runtime)?.kind, true) }));
      if (app === SPACE_APP) {
        const view = builtinAgentViews(opts.runtimes, baseDefault()).find((v) => v.name === name);
        return view ? { runtime: view.runtime ?? "", models: withKinds(view.modelOptions ?? []), ...(view.gateway ? { gateway: view.gateway } : {}), default: { runtime: view.runtime ?? "", source: "default" } } : undefined;
      }
      const entry = registry.get(app);
      const a = awayOf(app) ? awayAgents(new Set()).find((v) => v.app === app && v.name === name) && {} : entry?.manifest.status === "archived" ? undefined : agentOf(entry?.manifest, name);
      if (!a) return undefined;
      const { value, layer } = agentDefaultLayer(app, a);
      const runtime = value.slice(0, value.indexOf("/"));
      const gateway = opts.runtimes.gatewayChoices();
      return { runtime, models: withKinds(chatOptions(opts.runtimes)), ...(gateway ? { gateway } : {}), default: { runtime, model: value, source: layer === "agent" || layer === "app" ? "manifest" : "default" } };
    },
    cardTokenApp: (token) => cards.grant(token)?.app,
    // The icon packs change no runtime: left out, as `icons=manifest` does.
    runtimeOf: async (agent) => (await listAgents({ icons: false, develop: false, implicit: true })).find((a) => a.id === agent)?.runtime,
    // As the route answers: an unknown agent, a malformed session id or a failed read is no transcript.
    sessionMessages: async (app, name, sid) => {
      try {
        const agent = await identify(app, name);
        return SESSION_ID_RE.test(sid) ? (await sessionTranscript(agent, sid, false))?.messages ?? null : null;
      } catch {
        return null;
      }
    },
  };
}

/** The prompt file, then the app context (title, description, how its code is changed, AGENTS.md) so the agent knows its app. */
async function systemPromptFor(ws: Workspace, m: Manifest, a: ManifestAgent, source: AppSource | undefined): Promise<string | undefined> {
  const parts: string[] = [];
  if (isImplicit(m, a.name)) {
    parts.push(implicitPrompt(ws, m, source));
    const guide = (await readGuide(source?.dir)) || (await readGuide(m.dir));
    if (guide) parts.push(guide);
    return parts.join("\n\n");
  }
  if (a.prompt) {
    const file = Bun.file(join(m.dir, a.prompt));
    if (await file.exists()) parts.push((await file.text()).trim());
    else parts.push(`(prompt file ${a.prompt} is missing)`);
  }
  const ctx = [`You are the agent "${a.name}" of the app "${m.title ?? m.app}" in an ai-space workspace.`];
  if (m.description) ctx.push(m.description);
  ctx.push(`App directory: ${m.dir}`);
  parts.push(ctx.join(" "), codePrompt(ws, m, source));
  const guide = await readGuide(m.dir);
  if (guide) parts.push(guide);
  return parts.join("\n\n");
}

/** A directory's AGENTS.md as a prompt section; "" without one. */
async function readGuide(dir: string | undefined): Promise<string> {
  const file = dir ? Bun.file(join(dir, "AGENTS.md")) : undefined;
  return file && (await file.exists()) ? `--- AGENTS.md ---\n${(await file.text()).slice(0, MAX_CONTEXT)}` : "";
}

async function realDir(path: string): Promise<string> {
  try {
    return await realpath(path);
  } catch {
    return path;
  }
}

class NotFound extends Error {}
/** The other machine a request needs does not answer now. */
class NoAnswer extends Error {}
/** How long what an app's machine said of its agent is used again, and how long it may take to say it. */
const BRIEF_MS = 60_000;
const BRIEF_WAIT_MS = 15_000;

/** A question's answers from the client: absent → undefined, malformed → false. */
export function parseAnswers(raw: unknown): QuestionAnswers | undefined | false {
  if (raw === undefined || raw === null) return undefined;
  if (typeof raw !== "object" || Array.isArray(raw)) return false;
  const entries = Object.entries(raw as Record<string, unknown>);
  if (entries.length > 8) return false;
  const answers: QuestionAnswers = {};
  for (const [id, list] of entries) {
    if (id.length > 200 || !Array.isArray(list) || list.length > 12 || !list.every((a) => typeof a === "string" && a.length <= MAX_MESSAGE)) return false;
    answers[id] = list as string[];
  }
  return answers;
}
