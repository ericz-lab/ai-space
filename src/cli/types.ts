import type { Config } from "../space/config.ts";
import type { Workspace } from "../space/workspace.ts";
import type { Client } from "./client.ts";
import type { CodeDeps } from "./code.ts";
import type { Printer } from "./output.ts";

/**
 * What every command sees. `docs/cli.md` is the design; `main.ts` builds one
 * `Ctx` per invocation and the nouns (`app.ts`, `task.ts`, …) use it.
 */

/** Exit codes: done, the operation failed, usage, ai-space not reachable. */
export const EXIT = { ok: 0, failed: 1, usage: 2, unreachable: 3 } as const;

/** Where the command's text goes and what it may read. Tests pass a scripted one. */
export type Io = {
  /** One line on stdout. */
  out: (line: string) => void;
  /** One line on stderr. */
  err: (line: string) => void;
  /** Raw stdout, for streams (no newline added). */
  write: (chunk: string) => void;
  /** Resolves once everything `write` was given has left the process: it may have to wait for a slow reader. */
  drained?: () => Promise<void>;
  /** Calls back when nobody reads stdout any more (`| head -1`), instead of the error that would end the process. */
  closed?: (gone: () => void) => void;
  fetch: typeof fetch;
  env: Record<string, string | undefined>;
  /** All of stdin, once. */
  stdin: () => Promise<string>;
  /** True when stdin is a terminal (a question can be asked; a body is not piped). */
  isTTY: boolean;
  /** True when stdout is a terminal (a screen can be drawn; the output is not piped). */
  stdoutTTY?: boolean;
  /** How many characters fit on a line of the terminal. */
  columns?: number | undefined;
  /** How long between two looks at something that is awaited; for tests. */
  pollMs?: number;
  /** True when stderr is a terminal (progress lines have a reader). */
  stderrTTY?: boolean;
  /** Ask one question on the terminal; the answer without its newline. */
  prompt: (question: string) => Promise<string>;
  /** Ask for a secret on the terminal without echoing it; absent where no terminal can hide input. */
  secret?: (question: string) => Promise<string>;
  /** The current directory (`app new` puts the app under it). */
  cwd: string;
};

export type GlobalFlags = {
  json: boolean;
  quiet: boolean;
  url?: string;
  token?: string;
};

export type Ctx = {
  io: Io;
  flags: GlobalFlags;
  print: Printer;
  /** The running ai-space: resolved once, from the flags, the environment, then the workspace `.env`. */
  client: () => Promise<Client>;
  /** The workspace on this machine, for the commands that work without a running ai-space. */
  workspace: () => Promise<{ ws: Workspace; config: Config }>;
  /** `space start`: the entry point's boot, injected so the CLI never imports it. */
  boot?: (ws: Workspace, config: Config) => Promise<unknown>;
  /** `space code`: what a test puts in place of the Space's conversations and the screen. */
  code?: Partial<CodeDeps>;
};

export type Verb = {
  /** The arguments after the verb, for the help line: `APP [--all]`. */
  usage: string;
  summary: string;
  /** One command as typed, for the noun's help: `space dashboard create "This week"`. */
  example?: string;
  run: (ctx: Ctx, argv: string[]) => Promise<number>;
};

export type Noun = {
  name: string;
  summary: string;
  verbs: Record<string, Verb>;
  /** The verb used when none is typed (`space logs x`). */
  defaultVerb?: string;
  /** What a caller must know beyond the verbs' lines, last in the noun's help. */
  notes?: string[];
  /** The noun alone runs its default verb although that verb takes flags (`space upgrade`); otherwise it prints the help. */
  bare?: boolean;
  /** The noun is the whole command (`space code PATH`): no word after it but `help` is a verb, and its errors name none. */
  self?: boolean;
};

/** The command line was wrong: exit 2, with the message and the usage. */
export class UsageError extends Error {}

/** ai-space answered, and said no. */
export class ApiError extends Error {
  constructor(
    readonly status: number,
    message: string,
    readonly body?: unknown,
  ) {
    super(message);
  }
}

/** ai-space did not answer at all. */
export class Unreachable extends Error {
  constructor(
    readonly url: string,
    cause: string,
  ) {
    super(`ai-space not reachable at ${url}: ${cause}`);
  }
}
