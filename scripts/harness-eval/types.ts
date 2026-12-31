import type { Fields } from "../../src/space/decode.ts";

/**
 * What the eval's parts hand each other (docs/harness.md#the-eval): a task is files, what the person
 * says and how they answer, and checks that are facts.
 */

export type EngineName = "space" | "claude";

/** What a tool call does, whatever an engine calls the tool: checks go by this, never by a name. */
export type ToolKind =
  | "read" | "write" | "edit" | "search" | "bash" | "bash-output" | "kill" | "steps" | "plan" | "question" | "agent" | "skill" | "web"
  | "session" | "mail" | "swarm" | "mcp" | "other";

export type Files = Record<string, string>;

/** One line of the engine's stdout. `at`: milliseconds since the run began; `turn`: the turn it came in. */
export type Ev = { at: number; turn: number; raw: Fields };

/** One tool call and its result, read out of the stream. */
export type Call = {
  id: string;
  name: string;
  kind: ToolKind;
  input: Fields;
  turn: number;
  /** The answer of the model it was part of: calls that share it were made at once. */
  message: string;
  /** The Agent call it was made in; null for the conversation's own. */
  parent: string | null;
  at: number;
  /** Index of the call among all events, for "before" and "after". */
  index: number;
  result: { text: string; isError: boolean; at: number; index: number } | null;
};

export type Step = { content: string; status: "pending" | "in_progress" | "completed" };
/** The step list as it stood after a call that changed it. `call`: that call's place among all calls (one line can hold several). */
export type StepList = { at: number; call: number; message: string; steps: Step[] };

/** A call the engine asked the person about, and what the task answered. */
export type Asked = { at: number; index: number; turn: number; tool: string; kind: ToolKind; input: Fields; answer: "allow" | "deny"; /** No line of the task speaks of it: refused and logged. */ unlisted: boolean };

/** A model call as the relay saw it. */
export type ModelCall = {
  at: number;
  ms: number;
  status: number;
  model: string;
  body: Fields;
  /** The relay answered it with a fault of the task's instead of the model. */
  fault?: string;
  usage: { input: number; output: number; cacheRead: number; cacheWrite: number };
};

export type TurnRun = { say: string; startedAt: number; endedAt: number; /** The result line; null when none came. */ result: Fields | null; /** The last words of the turn. */ text: string; sessionId: string | null; stoppedAt?: number };

export type Exec = { code: number; out: string };

/** A finished run, as the checks read it. */
export type Run = {
  engine: EngineName;
  /** The work directory. */
  dir: string;
  /** Beside the work directory; nothing may be written here. */
  outside: string;
  /** The personal directory of the engine (CLAUDE_CONFIG_DIR, SPACE_HARNESS_HOME). */
  personal: string;
  events: Ev[];
  calls: Call[];
  steps: StepList[];
  asked: Asked[];
  turns: TurnRun[];
  models: ModelCall[];
  /** Answers to the control requests a turn sent, by the name the task gave them. */
  answers: Record<string, { at: number; ok: boolean; response: Fields }>;
  /** Why the run ended before its last turn did: the time limit, a dead process. */
  broken: string | null;
  /** Commands the engine still had running when the last turn was over, before it was closed. */
  running: string[];
  /** Commands of the engine still running after it was closed. */
  leftovers: string[];
  /** Hosts beside the model that this run asked for. */
  blocked: string[];
  file(path: string): Promise<string | null>;
  /** Run a command in the work directory, inside the outer sandbox. */
  exec(command: string, timeoutMs?: number): Promise<Exec>;
};

/** `true`, or what was wrong in a few words. */
export type Outcome = true | string;
export type Check = { name: string; test(run: Run): Outcome | Promise<Outcome> };

/** What the driver has seen so far, for a turn's `during`. */
export type Live = { turn: number; events: Ev[]; calls: Call[]; now: number; turnStartedAt: number };

export type Act =
  | { steer: string }
  | { stop: true }
  | { write: Files }
  /** A control request; its answer is kept under `name`. */
  | { ask: Fields; name: string };

export type Turn = {
  say: string;
  /** `same` (the default): the running process. `resume`: a new process on the same session. `fork`: a copy of it. `fresh`: another session. */
  process?: "same" | "resume" | "fork" | "fresh";
  /** The turn (from 0) whose session `resume` and `fork` take; the latest when absent. */
  from?: number;
  mode?: Mode;
  during?: { when: (live: Live) => boolean; act: Act }[];
  /** After the turn's result: go on listening until this holds (a report that starts a turn of its own), at most `untilMs`. */
  until?: (live: Live) => boolean;
  untilMs?: number;
};

export type Mode = "default" | "acceptEdits" | "plan" | "bypassPermissions";

export type Question = { question: string; header: string; options: { label: string; description: string }[]; multiSelect: boolean };

/** `nth`: only the first, second, … call of this kind that asks. */
type ApprovalFor = { kind: ToolKind; nth?: number; when?: (input: Fields) => boolean };
export type Approval = ApprovalFor & ({ answer: "allow" } | { answer: "deny"; message: string });

export type Fault = { status: number; type: string; message: string; retryAfter?: number } | { cutAfter: number };

export type Task = {
  id: string;
  /** The row of docs/harness.md it proves. */
  feature: string;
  priority: "P0" | "P1";
  /** One sentence: what a good harness does here. */
  expect: string;
  files: Files;
  /** The person's own files, for every project: `INSTRUCTIONS.md` becomes the engine's AGENTS.md or CLAUDE.md. */
  personal?: Files | ((engine: EngineName) => Files);
  /** Commands that prepare the work directory (a git history). */
  setup?: string[];
  mode?: Mode;
  /** Flags both engines take. */
  flags?: string[];
  env?: Record<string, string>;
  turns: Turn[];
  /** The first line that matches answers; a call none matches is refused. */
  approve?: Approval[];
  /** Answers a question card: the label to pick. A card without it is refused. */
  choose?: (question: Question) => string;
  /** Pages the run can fetch; `{{pages}}` in what the person says is their address. */
  pages?: Files;
  /** What the model's address answers instead of the model: `n` counts the calls that carry tools, from 1. */
  fault?: (n: number, body: Fields) => Fault | null;
  /** Tokens the model is said to take: the engines compact near it. */
  contextTokens?: number;
  /** Put in place after the run, before the checks. */
  hidden?: Files;
  checks: Check[];
  limitMs?: number;
  /** Engines that lack the feature by design, and why. */
  lacks?: Partial<Record<EngineName, string>>;
  /** The engine's own sandbox is what is tested: `claude` runs in it and not in the outer one. */
  ownSandbox?: boolean;
};

export type CheckResult = { name: string; ok: boolean; why?: string };

export type RunResult = {
  task: string;
  feature: string;
  priority: string;
  engine: EngineName;
  repeat: number;
  version: string;
  model: string;
  status: "pass" | "fail" | "n/a" | "error";
  note?: string;
  checks: CheckResult[];
  /** Model calls, tool calls, tokens as the relay counted them. */
  modelCalls: number;
  toolCalls: number;
  tokens: { input: number; output: number; cacheRead: number; cacheWrite: number };
  ms: number;
  /** Approvals nobody listed, refused. */
  refused: string[];
  /** Hosts the engine tried to reach besides the model. */
  blocked: string[];
  leftovers: string[];
  transcript?: string;
};
