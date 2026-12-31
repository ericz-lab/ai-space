import type { ChatImage } from "../agents/images.ts";
import type { KeptImage } from "./sent-images.ts";
/**
 * Runtime adapters: the one place ai-space starts an AI runtime, shared by the
 * model service (a one-shot answer), the scheduler (an agent task fed a prompt
 * file) and the panel (a chat turn). Each adapter wraps one runtime kind and
 * says which of the three operations it supports; the registry names the
 * configured runtimes and resolves a `runtime/model` string to one of them.
 *
 * What a runtime is: a coding agent's CLI (Claude Code, Codex, ...) or a bare
 * model API. A CLI runtime carries the machine's own login, so the
 * transport matters: `complete` may borrow another machine's login over ssh,
 * while agent runs and chats need the app directory and run where ai-space
 * runs.
 */

export const RUNTIME_KINDS = ["claude-code", "anthropic-api", "deepseek-harness", "codex-cli", "agy-cli", "acp", "space-harness"] as const;
export type RuntimeKind = (typeof RUNTIME_KINDS)[number];

/** A runtime's name in the configuration and in the ledger (`claude`, `api`, `dsh`). */
export const RUNTIME_NAME_PATTERN = /^[a-z][a-z0-9-]{0,31}$/;

/**
 * Where a call ran: the machine's own CLI, one reached over ssh, an HTTP API, another space reached
 * as a peer, or the built-in model gateway called directly with the model the app named (no runtime).
 */
export type Backend = "local" | `ssh:${string}` | "api" | `peer:${string}` | "gateway";

/** An ssh destination: a host, alias or user@host. It must not start with `-`, or ssh reads it as an option. */
export const SSH_HOST_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._@-]*$/;

/**
 * A machine's name in a model string (`box:codex/basic`, docs/model-machines.md): a peer
 * (`SPACE_PEER_<NAME>`) or an ssh login under `machines:` in runtimes.yaml.
 */
export const MACHINE_NAME_PATTERN = /^[a-z0-9][a-z0-9._-]{0,63}$/;

/** An ssh login that runs this space's runtimes for answers (`machines:` in runtimes.yaml). */
export type MachineSpec = { name: string; ssh: string };

export type Usage = {
  inputTokens: number;
  cacheWriteTokens: number;
  cacheReadTokens: number;
  outputTokens: number;
};

/**
 * One answer of the built-in model gateway as the ledger keeps it, so its cost can be worked out
 * again when a price changes (docs/model-gateway.md#prices): `m` the `provider/model` that answered,
 * then its tokens (input, output, cache read, cache write), pictures, seconds of audio and
 * characters spoken. Zeros are left out.
 */
export type PricedAnswer = { m: string; i?: number; o?: number; cr?: number; cw?: number; img?: number; sec?: number; ch?: number };
/** A call's answers through the built-in gateway, in order. */
export type PriceBasis = PricedAnswer[];

/** One request for an answer, after validation (the model service's request body). */
export type CompleteInput = {
  prompt: string;
  /** Omitted preserves legacy behavior; text-only calls default to slim. */
  mode?: CompletionMode;
  /** Custom system instructions replace native base instructions in either mode. */
  system: string;
  /** Model as the runtime names it, without the `runtime/` prefix. */
  model: string;
  /** Purpose of the call inside the app; `other` when not given. */
  tag: string;
  /** Explicit tool selection; slim rejects it, full uses native tools when empty. */
  tools: string[];
  timeoutMs: number;
  /** Output cap where the runtime has one (the API); a CLI has none. */
  maxTokens: number;
  /** Cap on thinking tokens, where the runtime and model take one (current Claude models do not; the API runtime ignores it); absent = the runtime's default. */
  thinking?: number;
  /** Explicit per-request speed tier; currently supported by local Codex streaming only. */
  serviceTier?: "priority" | "default";
  /**
   * Write tier of a full-mode call, as for a chat turn or an agent task; absent keeps the
   * runtime's headless default (Claude Code refuses tools that need approval, Codex is read-only).
   * `bypassPermissions` lets the call run any command as the service's user.
   */
  permissionMode?: PermissionMode;
  /**
   * Files the model may open (images the chat service stores). `name` is the
   * caller's short file name, unique inside the call and safe for a shell
   * (`a17.png`); `path` is where the bytes are on the machine ai-space runs
   * on. The prompt refers to files by name; the adapter appends where it put
   * them, which may be another machine.
   */
  files?: CompleteFile[];
  /** The app the call is for; a runtime that runs on another space records it there. */
  caller?: string;
};

export const COMPLETION_MODES = ["slim", "full"] as const;
export type CompletionMode = (typeof COMPLETION_MODES)[number];

/** Explicit slim calls never silently acquire tools through attachments. */
export function assertCompletionMode(input: CompleteInput): void {
  if (input.mode !== undefined && !COMPLETION_MODES.includes(input.mode)) throw new Error("mode must be slim or full");
  if (input.mode === "slim" && (input.tools.length || input.files?.length)) throw new Error("slim mode does not support tools or files; use full mode");
  if (input.permissionMode !== undefined) {
    if (!(PERMISSION_MODES as readonly string[]).includes(input.permissionMode)) throw new Error(`permissionMode must be one of ${PERMISSION_MODES.join(", ")}`);
    if (input.mode !== "full") throw new Error("permissionMode requires full mode");
  }
}

export type CompleteFile = { name: string; path: string };

/** What a file name handed to a runtime must look like: the chat service generates them. */
export const FILE_NAME_PATTERN = /^[a-z0-9]+\.(png|jpe?g|gif|webp)$/;

/** Text of the answer as it is produced; a runtime that cannot stream never calls it and the caller gets the whole answer at the end. */
export type OnDelta = (text: string) => void;

/**
 * `model`: the concrete model, when another space resolved the tier (a peer runtime). `served`: what
 * a gateway said answered the call (`provider/model`), recorded
 * in the call's trace. `truncated`: the answer stopped at the output cap, so the text is cut short.
 */
export type CompleteOutcome =
  | { ok: true; text: string; truncated?: boolean; usage?: Usage; costUsd?: number; priceBasis?: PriceBasis; backend: Backend; model?: string; served?: string }
  | { ok: false; error: string; usage?: Usage; costUsd?: number; priceBasis?: PriceBasis; backend: Backend; model?: string; served?: string };

/** Write authorisation tiers a chat turn or an agent task may ask for; absent means read-only (the headless default). */
export const PERMISSION_MODES = ["acceptEdits", "bypassPermissions", "plan"] as const;

/** Claude Code's effort levels (`claude --effort`). */
export const CHAT_EFFORTS = ["low", "medium", "high", "xhigh", "max"] as const;
export type ChatEffort = (typeof CHAT_EFFORTS)[number];
export type PermissionMode = (typeof PERMISSION_MODES)[number];

/**
 * What an interactive chat turn of a runtime does with four of the chat route's settings
 * (docs/runtimes.md#live-chat): `plan`, the `plan` permission mode taken as a mode of its own (Claude
 * Code's `--permission-mode plan`, Antigravity's ACP mode `plan`, Codex's read-only sandbox with no
 * approvals); `effort`, the `effort` field (Claude Code's `--effort`, Antigravity's `thought_level`);
 * `steer`, a message added to a running turn; `fork`, a turn on a copy of a session (`fork` in the
 * chat route, docs/sessions.md: Claude Code's `--fork-session`, Codex's `thread/fork` and `exec fork`);
 * `compact`, the conversation's context summarized on request (`command` in the chat route); `aside`, a
 * side question answered on a throwaway copy (`aside` there; docs/runtimes.md#compact-and-side-questions).
 * DeepSeek Harness reads `plan` as its read-only default and has none of the others; a runtime
 * without chat has none. An ACP agent's are its adapter's own `features`: what it announced.
 */
export type ChatFeatures = { plan: boolean; effort: boolean; steer: boolean; fork: boolean; compact: boolean; aside: boolean };

const CHAT_FEATURES: Record<RuntimeKind, ChatFeatures> = {
  "claude-code": { plan: true, effort: true, steer: true, fork: true, compact: true, aside: true },
  "codex-cli": { plan: true, effort: false, steer: true, fork: true, compact: true, aside: true },
  "deepseek-harness": { plan: false, effort: false, steer: false, fork: false, compact: false, aside: false },
  "agy-cli": { plan: true, effort: true, steer: false, fork: false, compact: true, aside: true },
  "anthropic-api": { plan: false, effort: false, steer: false, fork: false, compact: false, aside: false },
  acp: { plan: false, effort: false, steer: false, fork: false, compact: false, aside: false },
  "space-harness": { plan: true, effort: true, steer: true, fork: true, compact: true, aside: true },
};

/** A runtime's chat features: its own where it tells them, else its kind's; all false for a runtime that does not chat. */
export function chatFeatures(r: { kind: string; capabilities: { chat: boolean }; features?: ChatFeatures }): ChatFeatures {
  const known = r.features ?? CHAT_FEATURES[r.kind as RuntimeKind];
  return r.capabilities.chat && known ? { ...known } : { plan: false, effort: false, steer: false, fork: false, compact: false, aside: false };
}

/** An agent task: the prompt on stdin, the runtime's own tools, inside the app directory. */
export type AgentRun = {
  prompt: string;
  cwd: string;
  env: Record<string, string | undefined>;
  model?: string;
  /** Write tier from the task's manifest; a runtime that cannot honour it refuses the run. */
  permissionMode?: PermissionMode;
  /** Tools the run may use without asking, from the task's manifest. */
  allowedTools?: string[];
  signal: AbortSignal;
};

/**
 * What an agent run produced. `output` is the process's whole stdout and
 * stderr for the run record; `text` the final answer when the runtime
 * reported one apart from its logs. A run the signal stopped is `timedOut`.
 */
export type AgentOutcome = {
  ok: boolean;
  error?: string;
  output: string;
  text?: string;
  usage?: Usage;
  costUsd?: number;
  priceBasis?: PriceBasis;
  timedOut: boolean;
  backend: Backend;
};

/** One turn of a conversation, decided by the caller from the manifest, never by the browser. */
export type ChatTurn = {
  message: string;
  images?: ChatImage[];
  model?: string;
  sessionId?: string;
  /** Write authorisation tier; anything else means read-only (the headless default). */
  permissionMode?: string;
  /** How hard the model thinks (Claude Code's `--effort`); runtimes without the setting ignore it. */
  effort?: ChatEffort;
  systemPrompt?: string;
  allowedTools?: string[];
  cwd: string;
  /**
   * Directories outside `cwd` the agent may read and write in every write tier (its memory,
   * docs/app-spec.md#memory). Claude Code gets `--add-dir` and an `Edit` allow rule for each; Codex
   * makes them writable where its sandbox writes at all (edit files); other runtimes ignore them.
   */
  addDirs?: string[];
  /**
   * Directories outside `cwd` that count as part of it: read, and written under the turn's own write tier, asking
   * where it asks (an app's source, for the agent of the installed app). Claude Code gets `--add-dir` alone; Codex
   * makes them writable where its sandbox writes at all; other runtimes ignore them.
   */
  workDirs?: string[];
  /**
   * `space` commands (`space app build`) the turn may run with no question from the runtime, because ai-space asks about
   * them itself (docs/permissions.md#switches). For a runtime without `allowedTools`: Codex's live chat says yes to a
   * plain call of one (plain-command.ts), which its sandbox would otherwise keep from the Space.
   */
  spaceCommands?: readonly string[];
  env?: Record<string, string | undefined>;
  /**
   * The client answers approvals and may add messages while the turn runs: the turn goes to a
   * process the runtime keeps for the conversation (docs/runtimes.md#live-chat). A runtime
   * without live chat ignores it and runs the turn as usual.
   */
  interactive?: boolean;
  /**
   * Fork the conversation `sessionId` names instead of resuming it: the turn runs on a copy of its
   * history up to now under a new session id, and the original is left as it was (docs/sessions.md).
   * Only a runtime whose chat features say `fork`; the chat route refuses it for the others.
   */
  fork?: boolean;
  /**
   * With `fork`: the copy ends at this point of the conversation instead of its latest: Claude Code's
   * `--resume-session-at <assistant message id>`, Codex's `thread/fork` with `lastTurnId <turn id>`
   * (docs/develop.md#checkpoints-and-rewind). The chat route refuses it for the other runtimes.
   */
  resumeAt?: string;
  /**
   * Not a message but something the runtime does to the conversation itself: `compact` summarizes its
   * context, `message` being `/compact` and what the summary should keep. Only an interactive turn on a
   * session, on a runtime whose chat features say `compact`. Each adapter reports it the same way:
   * `system`/`status` with `status: "compacting"`, then `system`/`compact_boundary`.
   */
  command?: ChatCommand;
  /**
   * A side question (docs/runtimes.md#compact-and-side-questions): with `fork`, on a copy of the conversation
   * that is thrown away once it has answered, in a process of its own, reading only. The conversation goes on
   * meanwhile and never hears of it. Only where the chat features say `aside`.
   */
  aside?: boolean;
};

/** What a chat turn may ask of the runtime besides an answer (`ChatTurn.command`). */
export const CHAT_COMMANDS = ["compact"] as const;
export type ChatCommand = (typeof CHAT_COMMANDS)[number];

/** A message the person adds to a running turn. */
export type SteerInput = { message: string; images?: ChatImage[] };

/** The person's answer to an approval request: run the action once, or refuse it. */
export const APPROVAL_DECISIONS = ["allow", "deny"] as const;
export type ApprovalDecision = (typeof APPROVAL_DECISIONS)[number];
/**
 * How far an `allow` reaches when the request offers more than once (its `scopes` in the
 * `approval_request` event): `session` allows the same kind of action for the rest of the
 * conversation's process (Claude Code's `permission_suggestions` applied to the session, Codex's
 * `acceptForSession`). `always` is offered only by ai-space's own questions (`RunRegistry.askPerson`):
 * it changes the agent's permissions (docs/permissions.md), and no runtime ever gets it.
 */
export const APPROVAL_SCOPES = ["session", "always"] as const;
export type ApprovalScope = (typeof APPROVAL_SCOPES)[number];

/**
 * A question the agent asks the person while its turn runs (an `approval_request` whose `tool` is
 * `AskUserQuestion`). The person picks options or types an answer of their own.
 */
export type AgentQuestion = { id: string; header: string; question: string; options: { label: string; description: string }[]; multiSelect: boolean };

/** Answers to an agent's questions: question id → the chosen labels or the typed text. */
export type QuestionAnswers = Record<string, string[]>;

/**
 * A running chat turn. `kill` ends it: a one-shot turn's process is killed, a live turn is
 * interrupted and its process kept for the next one. Live turns also take messages and answers.
 */
export type ChatHandle = {
  kill: () => void;
  /** Hand a message to the running turn; rejects when the turn cannot take one now. */
  steer?: (input: SteerInput) => Promise<void>;
  /**
   * Answer an approval request (`approval_request` event); false for an unknown or settled one.
   * A question is answered with `allow` and its `answers`; `deny`, or `allow` without answers, skips it.
   */
  respond?: (id: string, decision: ApprovalDecision, answers?: QuestionAnswers, scope?: ApprovalScope) => boolean;
};

export type ChatCallbacks = {
  /** A raw event line of the runtime's own stream format, forwarded to the client as is. */
  onEvent: (line: string) => void;
  /** First event carrying a session id. */
  onSession?: (sid: string) => void;
  /** Process ended; `error` is null on a clean exit. */
  onFinish: (error: string | null) => void;
  /**
   * A live process started a turn by itself after this one ended: a background job it launched
   * (Claude Code's `run_in_background` Bash, a Monitor) reported back and the agent answers it
   * (docs/runtimes.md#background-work). `handle` stops or steers that turn; the answer is the
   * turn's own callbacks (their `onWake` and `onJobs` are ignored), or null to let it pass unseen.
   * The process keeps the last turn's hooks, so a wake reaches whoever ran the conversation last.
   */
  onWake?: (handle: ChatHandle) => ChatCallbacks | null;
  /** The conversation's background jobs changed: the whole list, oldest first. */
  onJobs?: (jobs: BackgroundJob[]) => void;
};

/**
 * Work a live conversation left running between turns: a Bash command run in the background, a
 * Monitor watching a command or socket, a background subagent. `status` stays `running` until
 * the runtime reports the end.
 */
export type BackgroundJob = {
  id: string;
  kind: "bash" | "monitor" | "agent" | "other";
  description: string;
  status: "running" | "completed" | "failed" | "stopped";
  startedAt: number;
  endedAt: number | null;
  /** The tool call that started it, so the panel can tie the job to its row. */
  toolUseId?: string;
  /** The runtime's last word on it (`Background command "…" completed (exit code 0)`). */
  summary?: string;
};

export type Capabilities = {
  complete: boolean;
  agent: boolean;
  chat: boolean;
  /** Makes pictures: `image` below. Absent means no. */
  image?: boolean;
};

/**
 * One request for pictures: create from the prompt, or edit the `files` it
 * names (`img1.png`, …, as for an answer). The runtime returns the image
 * bytes it produced; the text is its one-line account of them.
 */
export type ImageInput = {
  prompt: string;
  system: string;
  /** Model as the runtime names it; it drives the runtime's own image tool. */
  model: string;
  tag: string;
  files: CompleteFile[];
  timeoutMs: number;
  /** The app the call is for, as for `CompleteInput`. */
  caller?: string;
};

export type GeneratedImage = { type: string; bytes: Uint8Array };

export type ImageOutcome =
  | { ok: true; text: string; images: GeneratedImage[]; usage?: Usage; costUsd?: number; priceBasis?: PriceBasis; backend: Backend; model?: string }
  | { ok: false; error: string; usage?: Usage; costUsd?: number; priceBasis?: PriceBasis; backend: Backend; model?: string };

/**
 * A past conversation as the chat panel shows it: the user's texts and the assistant's, with the
 * tools it called. `steps` holds the assistant's text and tool calls in the order they happened,
 * with each call's input and output, where the runtime's records have them.
 */
export type TranscriptMessage<Image = KeptImage> = { role: "user"; text: string; /** Codex: the turn the message belongs to (its rollout's `turn_id`). */ turnId?: string; /** Claude Code: added to the turn that ran, and read in it. */ added?: true; /** The pictures sent with it (sent-images.ts); a route names them only. */ images?: Image[] } | { role: "ai"; text: string; tools: { name: string; hint: string }[]; steps?: TranscriptStep[] };

export type TranscriptStep =
  | { kind: "text"; text: string }
  | { kind: "tool"; name: string; input: string; output: string; failed: boolean }
  /** A background job's report the agent answered (Claude Code's `<task-notification>`): one line, and the full text. */
  | { kind: "notice"; text: string; detail: string }
  /** The context was compacted here. */
  | { kind: "compact" };

export type RuntimeAdapter = {
  readonly name: string;
  readonly kind: RuntimeKind;
  /** Where `complete` runs; the status view and the log line show it. */
  readonly backend: Backend;
  /** The machine `complete` runs on when it is not this one (a peer or a `machines:` entry); the ledger's `machine`. */
  readonly machine?: string;
  readonly capabilities: Capabilities;
  /** The chat features of this very runtime, where they are not its kind's (an ACP agent's, learned from what it announces). */
  readonly features?: ChatFeatures;
  complete(input: CompleteInput, signal?: AbortSignal, onDelta?: OnDelta): Promise<CompleteOutcome>;
  runAgent(run: AgentRun): Promise<AgentOutcome>;
  /**
   * Spawn one turn and forward its events line by line. The lines are Claude
   * Code's `stream-json` shapes, which the panel reads; another runtime's
   * adapter translates its own events into them. Returns a handle to kill it, and for an
   * interactive turn on a runtime with live chat, to steer it and answer its approvals.
   */
  chat(turn: ChatTurn, cb: ChatCallbacks): ChatHandle;
  /**
   * Start the process an interactive turn would run in, before its message is there (docs/runtimes.md#a-process-before-the-turn):
   * `turn` is that turn without its words. No model is asked anything. Absent: the runtime starts with the turn.
   */
  warm?(turn: ChatTurn): void;
  /** Close the processes live chat keeps between turns (service shutdown); settles when they have exited. */
  closeLive?(): Promise<void>;
  /** This runtime was replaced (`RuntimeRegistry.reset`): idle live processes close now, the others once their turn is over. */
  retireLive?(): void;
  /** Pictures from a prompt and optional input images; only a runtime whose capabilities say `image`. */
  image?(input: ImageInput, signal?: AbortSignal): Promise<ImageOutcome>;
  /** A past chat session from the runtime's own records; null when it has none. */
  transcript?(cwd: string, sessionId: string): Promise<TranscriptMessage[] | null>;
  /** Whether the runtime put the session in its own archive: its record is read as ever, but the runtime refuses to go on with it. Absent: it has no archive. */
  archived?(sessionId: string): Promise<boolean>;
  // Develop: chat or CLI (docs/develop.md#chat-or-cli)
  /**
   * The runtime's own interactive CLI on a conversation, in a terminal: the command and the
   * environment the adapter would give its chat process. Absent: the CLI has no interactive resume.
   */
  interactiveCli?(input: CliStart): CliLaunch | { error: string };
  /**
   * End the live process kept for conversation `sid`, before another process writes it: `busy`
   * when a turn runs in it (nothing is closed), `closed` once it exited, `none` when there was none.
   */
  closeLiveSession?(sid: string): Promise<"closed" | "none" | "busy">;
};

// Develop: chat or CLI (docs/develop.md#chat-or-cli)
/** What the interactive CLI is started on: the conversation (or none yet), directory and settings. */
export type CliStart = {
  cwd: string;
  /** The conversation to resume; absent: a fresh one. */
  sessionId?: string;
  /** For a fresh conversation, the id to give it when the CLI takes one (Claude Code's `--session-id`). */
  newSessionId?: string;
  model?: string;
  /** The chat route's permission mode (`acceptEdits`, `plan`, `bypassPermissions`), absent for ask. */
  permissionMode?: string;
  effort?: string;
  systemPrompt?: string;
  /** The environment the chat route gives a turn; the adapter adds its own (a gateway's). */
  env: Record<string, string | undefined>;
};

export type CliLaunch = {
  /** The whole command line, binary first; shown only through `visibleCommand` (develop/cli-launch.ts). */
  argv: string[];
  /** To be called once, when the CLI ended or never started: removes what was written for it. */
  done?(): void;
  env: Record<string, string | undefined>;
  /** While the CLI runs as process `pid`, started at `since` (ms): the conversation it is in, by the runtime's own records; null when they do not tell. */
  held(pid: number, since: number): Promise<string | null>;
  /**
   * After the CLI exited: the conversation it wrote since `since` (ms), read from the runtime's own
   * records; null when none is shown to be its. A resumed conversation that kept its id answers that
   * id; `held` is what `held` last told, `exclude` names conversations of the same directory that are
   * someone else's.
   */
  conversation(since: number, known: { held: string | null; exclude: string[] }): Promise<{ sid: string | null; unclear: boolean }>;
};

// ---------------------------------------------------------------- specs

/** Claude Code: `claude -p` for answers and agent runs, `stream-json` for chat. */
export type ClaudeCodeSpec = {
  name: string;
  kind: "claude-code";
  /** The CLI command; default `claude`. */
  bin: string[];
  /** Machine whose login `complete` borrows over ssh; agent runs and chats stay local. */
  sshHost?: string;
  /** Extra arguments appended to every chat turn (a permission wrapper, say). */
  chatArgs: string[];
  /** Whether chats keep Claude Code's Artifact tool and the Claude Docs connector, which make pages on claude.ai; off by default. */
  claudeAiPages?: boolean;
  /** Home directory whose `.claude/projects` holds the transcripts; default the process's (tests). */
  transcriptHome?: string;
  /**
   * Another model gateway's address (`gateway: http://127.0.0.1:4000` in runtimes.yaml): the CLI
   * answers through it, with ai-space's caller key and the `models:` pins as its models
   * (docs/model-gateway.md#other-gateways). Such a runtime runs on this machine only, never over ssh.
   */
  gatewayUrl?: string;
  /**
   * Why the gateway runtimes.yaml names cannot be used (`gateway: magpie`, a name ai-space no longer
   * resolves): the runtime stays listed, and every call on it fails with this text.
   */
  gatewayProblem?: string;
  /**
   * `space`: the CLI answers through the built-in model gateway (`gateway: space`,
   * docs/model-gateway.md), each process with a token of its own. This machine only.
   */
  gateway?: "space";
};

/** The Messages API with a key: answers only, no tools, no login state. */
export type AnthropicApiSpec = {
  name: string;
  kind: "anthropic-api";
  apiKey: string;
  apiUrl: string;
  /** `space`: the built-in model gateway, with a token issued per call instead of a key (docs/model-gateway.md). */
  gateway?: "space";
};

/**
 * DeepSeek Harness (`dsh`): `dsh --profile headless --json` for answers and
 * agent runs, `dsh --profile acp` (Agent Client Protocol over stdio) for live
 * chat, a `--patch` overlay per run for the system prompt, model, thinking and
 * tool set. Billed by the DeepSeek API key the harness home holds, or by the
 * harness's signed-in account when `provider` names `deepseek-account`.
 */
export type DeepseekHarnessSpec = {
  name: string;
  kind: "deepseek-harness";
  /** The CLI command; default `dsh`. */
  bin: string[];
  /** The harness home (`DSH_HOME`); default the CLI's own (`~/.dsh`). Session logs are read from it. */
  home?: string;
  /** Profile for answers and agent runs; default `headless`. */
  profile: string;
  /** Profile for live chat; default `acp` (the harness's Agent Client Protocol app). */
  liveProfile?: string;
  /**
   * Provider route for a model without `provider:model`; default
   * `deepseek-official`. `deepseek-account` uses the harness's signed-in
   * account and needs no API key.
   */
  provider?: string;
  /** Machine whose harness `complete` uses over ssh; agent runs and chats stay local. */
  sshHost?: string;
};

/** Codex CLI: slim/full completions and persistent local chat using the CLI's saved login. */
export type CodexCliSpec = {
  name: string;
  kind: "codex-cli";
  bin: string[];
  sshHost?: string;
  /** Local, tool-free slim completions may use app-server text deltas. */
  streamCompletions?: boolean;
};

/**
 * Antigravity CLI (`agy`): `agy --input-format stream-json --output-format stream-json` for agent
 * runs and one-shot chat, `agy acp` (Agent Client Protocol over stdio) for live chat. Local only;
 * supports agent runs and chat, never `complete` (raw model completions stay off the CLI).
 */
export type AgyCliSpec = {
  name: string;
  kind: "agy-cli";
  /** The CLI command; default `agy`. */
  bin: string[];
};

/** The agent's mode that stands for each of ai-space's permission levels, by the agent's own ids. */
export type AcpModes = { ask?: string; edit?: string; plan?: string; full?: string };
/** `modes.ask`: the agent has no mode to set, and its own configuration makes it ask before it acts; the owner says so. */
export const ACP_OWN_ASK = "own";

/**
 * Any agent that speaks the Agent Client Protocol over stdio (docs/runtimes.md#acp-agents): chat and
 * agent runs, on this machine only. A preset's values are filled in when the file is read.
 */
export type AcpSpec = {
  name: string;
  kind: "acp";
  /** The command and its arguments; together what is started. */
  bin: string[];
  args: string[];
  /** What the messages call it. */
  title: string;
  /** Plain settings for the agent's environment; never a key or token. */
  env: Record<string, string>;
  modes: AcpModes;
};

/**
 * ai-space's own agent harness (docs/harness.md): `space harness` of this very installation, speaking
 * Claude Code's protocol, for chat and agent runs on this machine. Its model always comes through the
 * built-in model gateway, so there is nothing to install, sign in to or configure but the tiers.
 */
export type SpaceHarnessSpec = {
  name: string;
  kind: "space-harness";
  gateway: "space";
  /** The command in place of this installation's own (tests); runtimes.yaml has no key for it. */
  bin?: string[];
  /** Where its sessions are, in place of the workspace's (tests). */
  home?: string;
};

export const MODEL_TIERS = ["basic", "junior", "intermediate", "advanced"] as const;
export type ModelTier = (typeof MODEL_TIERS)[number];
export type TierModels = Partial<Record<ModelTier, string>>;

export type RuntimeSpec = (ClaudeCodeSpec | AnthropicApiSpec | DeepseekHarnessSpec | CodexCliSpec | AgyCliSpec | AcpSpec | SpaceHarnessSpec) & { models?: TierModels };

export type RuntimesConfig = {
  /**
   * Runtime a bare model name (no `runtime/` prefix) goes to. Absent (a runtimes.yaml without
   * `default`): there is none, and every model must name its runtime.
   */
  default?: string;
  runtimes: RuntimeSpec[];
  /** ssh logins that answer as `<machine>:<runtime>/<model>`; empty when absent. */
  machines?: MachineSpec[];
  /**
   * Explicit fallback lists (`fallback:` in runtimes.yaml, docs/model-machines.md#fallback): a call
   * whose model is the key tries the entries in order when it fails on quota, rate or transport
   * before any output. Keys and entries are `[machine:]runtime/<tier>`; no entry is a higher tier.
   */
  fallback?: Record<string, string[]>;
};

/** `[machine:]runtime/<tier>`: what a fallback key or entry names. */
export const FALLBACK_MODEL_PATTERN = /^(?:([a-z0-9][a-z0-9._-]{0,63}):)?([a-z][a-z0-9-]{0,31})\/(basic|junior|intermediate|advanced)$/;

/** Not supported by this runtime: the operation names what was asked. */
export class Unsupported extends Error {
  constructor(runtime: string, operation: string) {
    super(`runtime ${runtime} does not support ${operation}`);
  }
}
