import { statSync } from "node:fs";
import { isAbsolute, resolve } from "node:path";
import { expandHome } from "../space/host-fs.ts";
import { LEVELS, type Level } from "../space/permissions/types.ts";
import { CHAT_EFFORTS, type ChatEffort } from "../space/runtimes/types.ts";
import { readWorkspaceEnv, resolveHome, workspacePaths } from "../space/workspace.ts";
import { type FlagSpec, parseArgs } from "./args.ts";
import { type Client, resolveTarget, sameSpace } from "./client.ts";
import { progress } from "./common.ts";
import type { CodeSession, CodeSpace, CodeView, OpenOptions, Resumable } from "./code/types.ts";
import { type Ctx, EXIT, type Noun, UsageError } from "./types.ts";

/**
 * `space` in a terminal (docs/cli.md#space-in-a-terminal): a conversation with the Developer in a
 * directory, `space` alone or `space code`, and `space -p` for one message. This file reads the flags
 * and opens the conversation; `code/` is the conversation, the screen and `-p`'s output. They are
 * loaded when used, so no other command waits for them.
 */

export type Lang = "en" | "zh";

/** The screen (`code/ui/index.ts`); it closes the session when it is left. */
export type CodeUi = {
  runCodeScreen(
    session: CodeSession,
    opts: { lang: Lang; space?: CodeSpace; notice?: string; first?: string },
  ): Promise<{ code: number; next?: { resume: Resumable } | { fresh: true } }>;
  pickOne(items: { label: string; description?: string }[], opts: { title: string; lang: Lang }): Promise<number | null>;
};

/**
 * What an agent, a runtime or another machine wrote must not move a terminal's cursor or turn its text
 * around: control characters go, but for tab and newline.
 */
export const harmless = (text: string): string => text.replace(/[\p{Cc}\u202a-\u202e\u2066-\u2069]/gu, (c) => (c === "\n" || c === "\t" ? c : ""));

/** What the command stands on; the tests pass their own. */
export type CodeDeps = {
  space: (client: Client) => Promise<CodeSpace>;
  ui: () => Promise<CodeUi>;
  /** Calls back with the exit code at each Ctrl+C and SIGTERM while `-p` runs; returns how to let go of them. */
  interrupts: (stop: (code: number) => void) => () => void;
  exit: (code: number) => void;
};

const DEPS: CodeDeps = {
  space: async (client) => (await import("./code/space.ts")).createCodeSpace(client),
  ui: () => import("./code/ui/index.ts"),
  interrupts: (stop) => {
    const int = () => stop(130);
    const term = () => stop(143);
    process.on("SIGINT", int).on("SIGTERM", term);
    return () => void process.off("SIGINT", int).off("SIGTERM", term);
  },
  exit: (code) => process.exit(code),
};

const SPEC = {
  continue: { kind: "bool", alias: "c" },
  resume: { kind: "value", alias: "r" },
  on: { kind: "value" },
  model: { kind: "value" },
  permission: { kind: "value" },
  effort: { kind: "value" },
  print: { kind: "value", alias: "p" },
  deny: { kind: "bool" },
} as const satisfies FlagSpec;

/** The flags as typed, for the completion and the nearest name of a mistyped one. */
export const CODE_FLAGS: string[] = Object.entries(SPEC).flatMap(([name, s]) => ["alias" in s ? [`-${s.alias}`] : [], `--${name}`].flat());

/** Whether a first word is this command's (`space -p "..."`, `space --on=david`). */
export const isCodeFlag = (word: string): boolean => CODE_FLAGS.includes(word.startsWith("--") ? word.split("=")[0]! : word);

/**
 * `-p` and `-r` may stand without their value, which the parser does not know: they become
 * `--print=WORDS` and `--resume=ID`, empty without one. The word after `-p` is the message, whatever it looks like.
 */
function withValues(argv: string[]): string[] {
  const out: string[] = [];
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]!;
    if (a === "--") return [...out, ...argv.slice(i)];
    const next = argv[i + 1];
    if (a === "-p" || a === "--print") out.push(`--print=${argv[++i] ?? ""}`);
    else if (a === "-r" || a === "--resume") {
      out.push(`--resume=${next !== undefined && !next.startsWith("-") ? argv[++i] : ""}`);
    } else {
      out.push(a);
      if (["--on", "--model", "--permission", "--effort"].includes(a) && next !== undefined) out.push(argv[++i]!);
    }
  }
  return out;
}

/** The terminal's language, by the variables' own order; only Chinese has words here besides English. */
export function langOf(env: Record<string, string | undefined>): Lang {
  const locale = env.LC_ALL?.trim() || env.LC_MESSAGES?.trim() || env.LANG?.trim() || "";
  return /^zh(?![a-z])/i.test(locale) ? "zh" : "en";
}

const WORDS = {
  en: { project: (m: string) => `A project on ${m}`, none: "No conversation to go on with here yet: this is a new one." },
  zh: { project: (m: string) => `${m} 上的项目`, none: "这里还没有可以继续的对话，已新开一个。" },
};

/** The person closed a picker without choosing. */
class NothingChosen extends Error {
  override message = "nothing chosen";
}

/** The command line, checked before the Space is asked for anything; `message` only with `-p`. */
async function commandLine(ctx: Ctx, argv: string[]) {
  const { flags, positional } = parseArgs(withValues(argv), SPEC);
  const print = flags.print !== undefined;
  const terminal = ctx.io.isTTY && Boolean(ctx.io.stdoutTTY);
  const [typed, extra] = positional;
  if (extra !== undefined) throw new UsageError(`unexpected argument: ${extra} (${print ? "quote the message: space -p \"...\"" : "words are not a message: space -p \"...\" sends one"})`);
  if (typed === "") throw new UsageError("PATH is empty");
  if (flags.on === "" || flags.model === "") throw new UsageError(`${flags.on === "" ? "--on" : "--model"} needs a value`);
  if (flags.continue && flags.resume !== undefined) throw new UsageError("--continue or --resume, not both");
  if (flags.resume && typed) throw new UsageError("a conversation has its directory: --resume ID takes no PATH");
  if (flags.permission !== undefined && !(LEVELS as readonly string[]).includes(flags.permission)) throw new UsageError("--permission takes ask, edit, plan, full");
  if (flags.effort !== undefined && !(CHAT_EFFORTS as readonly string[]).includes(flags.effort)) throw new UsageError(`--effort takes ${CHAT_EFFORTS.join(", ")}`);
  if (flags.deny && !print) throw new UsageError("--deny goes with -p: on the screen you answer the requests");
  if (!print && !terminal) throw new UsageError("a conversation needs a terminal; space -p \"...\" sends one message and prints the answer");
  if (!print && ctx.flags.json) throw new UsageError("--json goes with -p");
  if (flags.resume === "" && !terminal) throw new UsageError("--resume needs a conversation's number without a terminal to choose in: --resume ID, or MACHINE/ID for another machine's");
  const message = !print ? undefined : (flags.print === "-" ? await ctx.io.stdin() : flags.print!).trim();
  if (message === "") throw new UsageError(flags.print === "-" ? "the message on stdin is empty" : "-p needs the message: space -p \"...\", or - to read it from stdin");
  const options: OpenOptions = {
    ...(flags.model ? { model: flags.model } : {}),
    ...(flags.permission ? { permission: flags.permission as Level } : {}),
    ...(flags.effort ? { effort: flags.effort as ChatEffort } : {}),
  };
  return { flags, typed, message, options, terminal };
}

const run = async (ctx: Ctx, argv: string[]): Promise<number> => {
  const { flags, typed, message, options, terminal } = await commandLine(ctx, argv);
  const { io } = ctx;
  const lang = langOf(io.env);
  const words = WORDS[lang];

  const client = await ctx.client();
  const elsewhere = await mayBeElsewhere(ctx, client.url);
  const here = flags.on === undefined && !elsewhere;
  if (elsewhere && flags.on === undefined && flags.resume === undefined && typed === undefined) {
    throw new UsageError(`PATH is required: ${client.url} is not this workspace's own Space and may be on another machine, where this directory means nothing. Name a directory there, or --on MACHINE`);
  }
  let path = typed === undefined ? undefined : here ? localDir(ctx, typed) : typed;
  if (!here && path !== undefined && !isAbsolutePath(path)) throw new UsageError(`${path} is a directory on ${flags.on ?? "the Space's machine"}: type it absolute, or from ~`);

  const deps: CodeDeps = { ...DEPS, ...ctx.code };
  const space = await deps.space(client);
  const pick = async (items: { label: string; description?: string }[], title: string): Promise<number> => {
    const n = await (await deps.ui()).pickOne(items, { title, lang });
    if (n === null) throw new NothingChosen();
    return n;
  };
  const projectOn = (machine: string) => projectOf(space, machine, terminal ? (items) => pick(items, words.project(machine)) : undefined);
  let notice: string | undefined;

  const open = async (): Promise<CodeSession> => {
    if (flags.resume) return space.resume(await conversation(space, flags.resume, flags.on), options);
    const machine = flags.on === undefined ? null : await onlineMachine(space, flags.on);
    if (flags.resume !== undefined) {
      const all = await space.resumable(path === undefined ? (machine === null ? {} : { machine }) : { machine, path });
      if (!all.length) throw new Error("no conversation to go on with yet");
      // Said as the screen's own `/resume` says it.
      const t = (await import("./code/ui/strings.ts")).stringsOf(lang);
      const n = await pick(
        all.map((r) => ({ label: r.title || t.untitled, description: [`#${r.session}`, t.conversation[r.state], r.machine ?? t.thisMachine, t.ago(Date.now() - r.lastActiveAt)].filter(Boolean).join(" · ") })),
        t.resumeTitle,
      );
      return space.resume(all[n]!, options);
    }
    if (machine === null) path ??= io.cwd;
    if (flags.continue) {
      // Another machine has no current directory: without PATH it is the newest of all it has.
      const [newest] = await space.resumable({ machine, ...(path === undefined ? {} : { path }) });
      if (newest) return space.resume(newest, options);
      notice = words.none;
    }
    return space.start({ machine, path: path ?? (await projectOn(machine!)) }, options);
  };

  let session: CodeSession;
  try {
    session = await open();
  } catch (e) {
    if (!(e instanceof NothingChosen)) throw e;
    return message === undefined ? EXIT.ok : EXIT.failed;
  }

  if (message !== undefined) {
    if (notice) progress(ctx, WORDS.en.none);
    const { printTurn } = await import("./code/print.ts");
    return printTurn(ctx, session, message, { deny: Boolean(flags.deny), interrupts: deps.interrupts, exit: deps.exit });
  }

  const ui = await deps.ui();
  for (;;) {
    const left = await ui.runCodeScreen(session, { lang, space, ...(notice ? { notice } : {}) });
    if (!left.next) return left.code;
    notice = undefined;
    const from = session.view();
    try {
      const { machine, path: at } = from.place;
      // A conversation gone on with on another machine does not tell its directory.
      session = "resume" in left.next ? await space.resume(left.next.resume) : await space.start({ machine, path: at || (machine === null ? io.cwd : await projectOn(machine)) }, settingsOf(from));
    } catch (e) {
      // Back to the one it came from, with what went wrong; when that fails too, this is the error.
      const back = await reopen(space, from).catch(() => null);
      if (!back) throw e;
      session = back;
      if (!(e instanceof NothingChosen)) notice = harmless((e as Error).message);
    }
  }
};

/** What a conversation runs with now, which the person may have changed since the command line. */
const settingsOf = ({ model, permission, effort }: CodeView): OpenOptions => ({ ...(model ? { model } : {}), permission, ...(effort ? { effort } : {}) });

/** The conversation of a screen that was left (it closed its session). */
async function reopen(space: CodeSpace, view: CodeView): Promise<CodeSession | null> {
  const { place, session } = view;
  const options = settingsOf(view);
  if (session === null) return space.start(place, options);
  const found = (await space.resumable({ machine: place.machine })).find((r) => r.session === session && r.machine === place.machine);
  return found ? space.resume(found, options) : null;
}

/**
 * Whether the API address may be another machine's. One that was named (`--url`, SPACE_API_URL) is, unless it is this
 * workspace's own: a port of this machine may be forwarded to another. What the Space runs itself (a turn, a task,
 * an app) has the Space's address in SPACE_API_URL, also where the workspace does not know the port.
 */
async function mayBeElsewhere({ flags, io }: Ctx, url: string): Promise<boolean> {
  const named = flags.url?.trim();
  const given = io.env.SPACE_API_URL?.trim();
  if (!named && !given) return false;
  const inside = Boolean(given && (io.env.SPACE_AGENT_ID || io.env.SPACE_APP));
  if (inside && (!named || sameSpace(named, given!))) return false;
  const own = await resolveTarget({}, { ...io.env, SPACE_API_URL: undefined }, () => readWorkspaceEnv(workspacePaths(resolveHome(io.env))));
  return !sameSpace(url, own.url);
}

/** Absolute as another machine may write it: `/x`, `~`, `~/x`, `C:\x`. */
const isAbsolutePath = (path: string): boolean => /^(?:\/|~(?:[/\\]|$)|[A-Za-z]:[/\\]|\\\\)/.test(path);

/** A directory of this machine, absolute from where it was typed. */
function localDir(ctx: Ctx, typed: string): string {
  const expanded = expandHome(typed, ctx.io.env.HOME ?? "");
  const path = isAbsolute(expanded) ? expanded : resolve(ctx.io.cwd, expanded);
  const stat = statSync(path, { throwIfNoEntry: false });
  if (!stat) throw new UsageError(`no such directory: ${path}`);
  if (!stat.isDirectory()) throw new UsageError(`${path} is a file, not a directory`);
  return path;
}

/** A machine by its name, when the Space knows it and it answers; else an error naming the ones there are. */
async function onlineMachine(space: CodeSpace, name: string): Promise<string> {
  const all = await space.machines();
  const found = all.find((m) => m.name === name) ?? all.find((m) => m.name.toLowerCase() === name.toLowerCase());
  const known = all.length ? `there ${all.length === 1 ? "is" : "are"} ${all.map((m) => (m.online ? m.name : `${m.name} (offline)`)).join(", ")}` : "this Space has no other machine (docs/peers.md)";
  if (!found) throw new UsageError(`no machine named ${name}: ${known}`);
  if (!found.online) throw new Error(`${found.name} is offline: ${known}`);
  return found.name;
}

/** The directory of a machine's project, chosen by `choose`; without a terminal, an error that lists them. */
async function projectOf(space: CodeSpace, machine: string, choose: ((items: { label: string; description: string }[]) => Promise<number>) | undefined): Promise<string> {
  const projects = (await space.projects(machine)).filter((p) => !p.missing);
  if (!projects.length) throw new UsageError(`PATH is required: ${machine} has no project yet`);
  if (!choose) throw new UsageError(`PATH is required: a directory on ${machine}. Its projects: ${projects.map((p) => p.path).join(", ")}`);
  return projects[await choose(projects.map((p) => ({ label: p.name, description: p.path })))]!.path;
}

/** The conversation `--resume` names: a Develop session's number, `<machine>/<number>` for a peer's, or its id in the list. */
async function conversation(space: CodeSpace, raw: string, on: string | undefined): Promise<Resumable> {
  const [, named, number] = /^(?:(.+)\/)?#?([1-9]\d*)$/.exec(raw) ?? [];
  const byId = /[0-9a-f]{8}-[0-9a-f-]{27}$/i.test(raw);
  if (!number && !byId) throw new UsageError(`${raw} is not a conversation's number (12, or MACHINE/12 for another machine's)`);
  if (named && on && named.toLowerCase() !== on.toLowerCase()) throw new UsageError(`--resume ${raw} is on ${named}, --on says ${on}`);
  const name = named ?? on;
  const machine = name === undefined ? null : await onlineMachine(space, name);
  const all = await space.resumable(number || on !== undefined ? { machine } : {});
  const found = all.find((r) => (number ? r.machine === machine && r.session === Number(number) : r.id === raw || r.sid === raw));
  if (!found) throw new Error(`no conversation ${raw}${name === undefined ? "" : ` on ${machine}`} to go on with: space --resume lists them`);
  return found;
}

export const codeNoun: Noun = {
  name: "code",
  summary: "a conversation with the Developer in this directory; `space` alone in a terminal is the same",
  defaultVerb: "chat",
  bare: true,
  self: true,
  verbs: {
    chat: {
      usage: "[PATH] [-c | -r [ID]] [--on MACHINE] [--model M] [--permission ask|edit|plan|full] [--effort E] [-p WORDS|- [--deny]]",
      summary: "talk to the Developer in PATH (default: here); the conversation goes on in the panel and on the phone (docs/cli.md#space-in-a-terminal)",
      run,
    },
  },
  notes: [
    "  -c, --continue       go on with the newest conversation of the directory",
    "  -r, --resume [ID]    choose a conversation, or go on with ID (MACHINE/ID for another machine's)",
    "  --on MACHINE         work on another machine of this Space; PATH is a directory there",
    "  --model M            the model, RUNTIME/TIER as the panel names it",
    "  --permission LEVEL   ask, edit, plan or full: what the Developer may do without asking",
    `  --effort E           ${CHAT_EFFORTS.join(", ")}`,
    "  -p, --print WORDS    send one message, print the answer, exit; - reads it from stdin",
    "  --deny               with -p: deny every request instead of waiting for your answer",
    "",
    "The flags work without the noun too: space -c, space -p \"what changed today?\", space --on david ~/work/x",
  ],
};
