/**
 * The contracts of ai-space's own agent harness (docs/harness.md): what its parts hand each other. The parts
 * import types from here and nothing of each other's insides; `engine.ts` puts them together.
 *
 * Messages keep the shape of the Anthropic Messages API, on the wire, in the session file and in memory: the
 * model gateway speaks it (docs/model-gateway.md), DeepSeek answers it, and the panel reads it.
 */

// ---------------------------------------------------------------- messages

export type TextBlock = { type: "text"; text: string };
export type ImageBlock = { type: "image"; source: { type: "base64"; media_type: string; data: string } };
export type ThinkingBlock = { type: "thinking"; thinking: string; signature?: string } | { type: "redacted_thinking"; data: string };
export type ToolUseBlock = { type: "tool_use"; id: string; name: string; input: unknown };
export type ToolResultBlock = { type: "tool_result"; tool_use_id: string; content: string | (TextBlock | ImageBlock)[]; is_error?: boolean };
export type Block = TextBlock | ImageBlock | ThinkingBlock | ToolUseBlock | ToolResultBlock;
export type Message = { role: "user" | "assistant"; content: Block[] };

export type TokenUsage = { input_tokens: number; output_tokens: number; cache_read_input_tokens: number; cache_creation_input_tokens: number };

// ---------------------------------------------------------------- model

export type JsonSchema = { type: "object"; properties: Record<string, unknown>; required?: string[]; additionalProperties?: boolean };
export type ToolSpec = { name: string; description: string; input_schema: JsonSchema };
export type Effort = "low" | "medium" | "high" | "xhigh" | "max";

export type ModelRequest = {
  model: string;
  /** Sections of the system prompt, the ones that never change first: a vendor's cache matches from the start. */
  system: string[];
  messages: Message[];
  tools: ToolSpec[];
  maxTokens: number;
  effort?: Effort;
  signal: AbortSignal;
};

export type ModelAnswer = {
  id: string;
  /** The model the vendor says answered. */
  model: string;
  content: Block[];
  stopReason: "end_turn" | "tool_use" | "max_tokens" | "stop_sequence" | "refusal" | "other";
  usage: TokenUsage;
};

export interface ModelClient {
  /** One answer. `onEvent` gets the vendor's stream events as they come (`content_block_delta`, …). Throws `ModelError`. */
  answer(request: ModelRequest, onEvent?: (event: Record<string, unknown>) => void): Promise<ModelAnswer>;
}

/** `overflow`: the request is longer than the model's context; the engine compacts and asks again. */
export type ModelErrorKind = "overflow" | "rate" | "overloaded" | "auth" | "quota" | "network" | "bad_request" | "aborted" | "other";
export class ModelError extends Error {
  constructor(
    readonly kind: ModelErrorKind,
    message: string,
    readonly status?: number,
  ) {
    super(message);
  }
}

// ---------------------------------------------------------------- permissions

/** Claude Code's names, as the `permission_mode` of the protocol and `ChatTurn.permissionMode` have them. */
export type PermissionMode = "default" | "acceptEdits" | "plan" | "bypassPermissions";

/** What a call is about to do, as the tool itself tells it; what permissions, the sandbox and the card go by. */
export type Access =
  | { kind: "none" }
  | { kind: "read"; paths: string[] }
  | { kind: "write"; paths: string[] }
  /** `cwd`: where it starts, the conversation's directory when absent. `outside`: the call asks to run it without the sandbox, which is always the person's to allow. */
  | { kind: "command"; command: string; cwd?: string; outside?: boolean }
  /** `paths`: files it reads besides. `anywhere`: what it opens may load from and send to any site, so that a rule for one does not allow it. */
  | { kind: "network"; url: string; paths?: string[]; anywhere?: boolean }
  /** A tool of an MCP server; `readOnly` is what the server says of it. */
  | { kind: "mcp"; server: string; readOnly: boolean }
  /** Always the person's: a question, a plan to approve. */
  | { kind: "person" };

export type Verdict = { decision: "allow" } | { decision: "deny"; reason: string } | { decision: "ask"; reason: string; /** Asked only because nothing says it may run unasked: `reason` tells the model, and the person nothing. */ routine?: true };

/** The person's answer to a call that asked. `updatedInput` replaces the call's input (a question's answers are in it). */
export type PersonAnswer = { behavior: "allow"; updatedInput?: unknown; rules?: string[] } | { behavior: "deny"; message: string };

// ---------------------------------------------------------------- tools

export type ToolOutcome = {
  content: string | (TextBlock | ImageBlock)[];
  isError?: boolean;
  /** For clients, never the model: the `tool_use_result` of the protocol's `user` line. */
  detail?: unknown;
};

export type Tool = {
  name: string;
  /** What the model reads: when to use it, when not, and what it answers. */
  description: string;
  /** The description for an agent that may not have all the tools it speaks of. */
  describe?(has: (tool: string) => boolean): string;
  schema: JsonSchema;
  /** The input checked and repaired (a number given as text, a list given as JSON text), or why it cannot be used, in words the model can act on. */
  parse(input: unknown): { ok: true; input: unknown; /** Said to the model beside the result: what of its input did not count. */ note?: string } | { ok: false; error: string };
  /** What the call does. `input` is parsed. */
  access(input: unknown, ctx: ToolContext): Access;
  /** May run beside other calls of the same answer that say so too. */
  parallel?(input: unknown): boolean;
  /** `input` is parsed. A thrown error becomes an error result for the model; it never ends the turn. */
  run(input: unknown, ctx: ToolContext): Promise<ToolOutcome>;
};

/** What the agent has read or written, so that an edit of a file it has not seen, or that changed since, is refused. */
export interface FileMemory {
  /** `partial`: only some lines of it were shown. */
  saw(path: string, mtimeMs: number, partial?: boolean): void;
  seen(path: string): { mtimeMs: number; partial: boolean } | undefined;
}

export type JobKind = "bash" | "agent" | "session";
export type JobView = { id: string; kind: JobKind; description: string; status: "running" | "completed" | "failed" | "stopped"; startedAt: number; endedAt: number | null; toolUseId?: string; summary?: string };
/** Work that goes on after the call that started it (docs/harness.md#background-work). */
export interface Jobs {
  /** `run` settles with the report the agent gets; `output` is what the job said so far. */
  start(job: { kind: JobKind; description: string; toolUseId?: string; run: (signal: AbortSignal) => Promise<{ ok: boolean; report: string }>; output?: () => string }): JobView;
  list(): JobView[];
  output(id: string): string | undefined;
  stop(id: string): boolean;
  /** What the run of a stopped job came to in the end, waiting for it at most `ms`; null when it has not ended or was not stopped. */
  leftBy(id: string, ms: number): Promise<string | null>;
}

export type Todo = { content: string; activeForm: string; status: "pending" | "in_progress" | "completed" };

/** How a command is started: as it is, or inside the machine's sandbox (docs/harness.md#sandbox). */
export interface Sandbox {
  readonly kind: "seatbelt" | "bubblewrap" | "none";
  /** The argv that runs `command` in a shell; writes stay inside `writable`. `network: false` cuts it off. */
  wrap(command: string, opts: { cwd: string; writable: string[]; network: boolean }): string[];
}

export type SpawnAgent = {
  /** Short, for the person. */
  description: string;
  prompt: string;
  /** A kind of agent (`agents.ts`): its own prompt and tools. */
  type?: string;
  /** What it is called by in messages; the harness gives one when absent. */
  name?: string;
  model?: string;
  background?: boolean;
  /** A git worktree of its own, kept only when it changed something. */
  isolation?: "worktree";
  toolUseId?: string;
};

export type ToolContext = {
  sessionId: string;
  /** Absent for the conversation's own agent. */
  agent?: { id: string; name: string; depth: number };
  cwd: string;
  /** Directories outside `cwd` that count as part of it. */
  dirs: string[];
  /** The harness home (docs/harness.md#files). */
  home: string;
  env: Record<string, string | undefined>;
  mode(): PermissionMode;
  setMode(mode: PermissionMode): void;
  /** The mode plan mode was entered from, for after the plan's yes; absent or `plan`: `default`. */
  modeBeforePlan?(): PermissionMode;
  signal: AbortSignal;
  toolUseId: string;
  /** Files the person's rules forbid to read, for a tool that goes through many; absent when no rule does. */
  hides?(path: string): boolean;
  files: FileMemory;
  /** Tokens the model's context holds; absent when nobody knows. */
  window?(): number;
  jobs: Jobs;
  sandbox: Sandbox;
  todos: { get(): Todo[]; set(todos: Todo[]): void };
  /** Run an agent beside this one and wait for its last words, or start it in the background (`jobs`). */
  spawnAgent(agent: SpawnAgent): Promise<ToolOutcome>;
  /** One small answer of the model with no tools (a page's summary). */
  ask(system: string, prompt: string): Promise<string>;
};

// ---------------------------------------------------------------- sessions

/** One line of a session's file; `parent` makes the lines a tree, so a fork or a rewind keeps what was before. */
export type SessionEntry =
  | { type: "message"; uuid: string; parent: string | null; at: string; message: Message; usage?: TokenUsage; model?: string; /** Said by the harness, not the person: a job's report, a reminder. */ meta?: boolean; /** The person added it to a turn that ran. */ steer?: boolean }
  /** The context before it is replaced by `summary`; `kept` are the uuids of messages still whole. */
  | { type: "compact"; uuid: string; parent: string | null; at: string; summary: string; trigger: "manual" | "auto"; preTokens: number; kept: string[] }
  | { type: "todos"; uuid: string; parent: string | null; at: string; todos: Todo[] }
  /** Tool calls whose results are sent as a note from here on (compact.ts `trimOldResults`): a copy or a later process must send the same. */
  | { type: "trimmed"; uuid: string; parent: string | null; at: string; ids: string[] };

export type SessionHead = { type: "session"; version: 1; id: string; cwd: string; at: string; /** The session this one was forked from or started by. */ from?: string; name?: string };

export interface Session {
  readonly head: SessionHead;
  /** Where it is kept; null or absent when it is only in memory. */
  readonly file?: string | null;
  /** The branch's entries, oldest first. */
  entries(): SessionEntry[];
  /** What the model is sent: the messages after the last compaction, its summary in front, every tool call answered. */
  context(): Message[];
  append(entry: DistributiveOmit<SessionEntry, "uuid" | "parent" | "at">): SessionEntry;
  /** Takes in what another process has added to its file since; where both have gone on, this one stays on its own branch. */
  reread?(): void;
  /** Gives a conversation without an entry its file, so that it can be resumed by its id. */
  save?(): void;
}
type DistributiveOmit<T, K extends PropertyKey> = T extends unknown ? Omit<T, K> : never;

export interface SessionStore {
  create(opts: { cwd: string; id?: string; from?: string; name?: string }): Session;
  open(cwd: string, id: string): Session | null;
  /** A copy up to `at` (a message's uuid; the latest when absent) under a new id. `keep: false` never writes a file. */
  fork(session: Session, opts?: { at?: string; keep?: boolean }): Session;
  /** The same session, going on after the entry `at` (null: from the start). What came later stays in the file, off the branch. */
  rewind(session: Session, at: string | null): Session;
  latest(cwd: string): string | null;
}

// ---------------------------------------------------------------- mail and swarms

/** A message from one agent or session to another; it reaches the receiver before its next model call, or starts its turn. */
export type Mail = { id: string; from: string; to: string; text: string; at: string };
