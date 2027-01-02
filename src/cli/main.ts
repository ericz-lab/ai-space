import { loadConfig, type Config } from "../space/config.ts";
import { bypassLoopback } from "../space/proxy-env.ts";
import { authNoun } from "./auth.ts";
import { readOperatorToken } from "../space/auth/operator-token.ts";
import { type Workspace, ensureWorkspace, loadWorkspaceEnv, readWorkspaceEnv, resolveHome, workspacePaths } from "../space/workspace.ts";
import { parseArgs } from "./args.ts";
import { Client, resolveTarget, unreachableHint } from "./client.ts";
import { Printer } from "./output.ts";
import { ApiError, type Ctx, EXIT, type GlobalFlags, type Io, type Noun, Unreachable, UsageError } from "./types.ts";
import { apiNoun } from "./api.ts";
import { appNoun } from "./app.ts";
import { backupNoun } from "./backup.ts";
import { chatNoun } from "./chat.ts";
import { CODE_FLAGS, type CodeDeps, codeNoun, harmless, isCodeFlag } from "./code.ts";
import { completionNoun } from "./completion.ts";
import { consumerNoun } from "./consumer.ts";
import { harnessNoun, runHarness } from "./harness.ts";
import { hookNoun } from "./hook.ts";
import { messengerNoun } from "./messenger.ts";
import { delegateNoun } from "./delegate.ts";
import { ordersNoun } from "./orders.ts";
import { pagesNoun } from "./pages.ts";
import { eventNoun } from "./event.ts";
import { lifecycleNouns } from "./lifecycle.ts";
import { logsNoun } from "./logs.ts";
import { modelNoun } from "./model.ts";
import { usageNoun } from "./usage.ts";
import { notifyNoun } from "./notify.ts";
import { peerNoun } from "./peer.ts";
import { connectionNoun } from "./connection.ts";
import { memoryNoun } from "./memory.ts";
import { browserNoun } from "./browser.ts";
import { meshNoun } from "./mesh.ts";
import { relayNoun } from "./relay.ts";
import { remoteNoun } from "./remote.ts";
import { opsNoun } from "./ops.ts";
import { routerNoun } from "./router.ts";
import { serviceNoun } from "./service.ts";
import { upgradeNoun } from "./upgrade.ts";
import { uninstallNoun } from "./uninstall.ts";
import { openNoun } from "./open.ts";
import { statusNoun } from "./status.ts";
import { taskNoun } from "./task.ts";
import { worktreeNoun } from "./worktree.ts";
import { developNoun } from "./develop.ts";
import { dashboardNoun } from "./dashboard.ts";
import { componentNoun } from "./component.ts";
import { widgetNoun } from "./widget.ts";
import { interfaceNoun } from "./interface.ts";

/**
 * The `space` command: nouns, then verbs (docs/cli.md).
 *
 *   space <noun> <verb> [args] [--json] [--url U] [--token T] [-q]
 *
 * `space` alone in a terminal, and a first word that is a flag of `code.ts`, is the conversation there.
 * `bin/space` and `bun src/index.ts` both end up in `run`. The older
 * single-word spellings of the entry point are aliases (`ALIASES`), so what
 * the docs and the scheduler's tasks spell keeps working.
 */

export const NOUNS: Noun[] = [codeNoun, statusNoun, opsNoun, authNoun, appNoun, taskNoun, logsNoun, modelNoun, usageNoun, notifyNoun, backupNoun, chatNoun, delegateNoun, worktreeNoun, developNoun, harnessNoun, ordersNoun, dashboardNoun, componentNoun, widgetNoun, interfaceNoun, pagesNoun, eventNoun, consumerNoun, hookNoun, messengerNoun, peerNoun, connectionNoun, meshNoun, remoteNoun, relayNoun, memoryNoun, routerNoun, browserNoun, apiNoun, serviceNoun, upgradeNoun, uninstallNoun, openNoun, ...lifecycleNouns, completionNoun];

/** Older spellings of `src/index.ts`: word → noun and verb. */
export const ALIASES: Record<string, string[]> = {
  env: ["app", "env"],
  "new-app": ["app", "new"],
  backup: ["backup", "run"],
  "backup-verify": ["backup", "verify"],
  backups: ["backup", "ls"],
  restore: ["backup", "restore"],
  "model-import": ["model", "import"],
  "chat-import": ["chat", "import"],
};

const GLOBAL = {
  json: { kind: "bool" },
  quiet: { kind: "bool", alias: "q" },
  url: { kind: "value" },
  token: { kind: "value" },
  help: { kind: "bool", alias: "h" },
} as const;

export type RunOptions = {
  io?: Partial<Io>;
  boot?: (ws: Workspace, config: Config) => Promise<unknown>;
  code?: Partial<CodeDeps>;
};

export async function run(argv: string[], options: RunOptions = {}): Promise<number> {
  const io: Io = { ...realIo(), ...options.io };
  // Before the first request: the Server, the tasks and an app are on this machine.
  bypassLoopback(io.env);
  // It has Claude Code's flags, not this CLI's: `-p "--json"` is a prompt there.
  if (argv[0] === harnessNoun.name && argv[1] !== "help") return runHarness(argv.slice(1));
  // Global flags may sit anywhere; everything else stays in order for the verb.
  const { global, rest } = splitGlobal(argv);
  let flags: GlobalFlags;
  try {
    const g = parseArgs(global, GLOBAL).flags;
    flags = { json: Boolean(g.json), quiet: Boolean(g.quiet), url: g.url, token: g.token };
    if (g.help) rest.unshift("help");
  } catch (e) {
    io.err(`space: ${(e as Error).message}`);
    return EXIT.usage;
  }
  const print = new Printer(io, flags.json, flags.quiet);

  let clientPromise: Promise<Client> | undefined;
  let wsPromise: Promise<{ ws: Workspace; config: Config }> | undefined;
  const ctx: Ctx = {
    io,
    flags,
    print,
    boot: options.boot,
    code: options.code,
    client: () =>
      (clientPromise ??= (async () => {
        const home = resolveHome(io.env);
        const target = await resolveTarget(flags, io.env, () => readWorkspaceEnv(workspacePaths(home)), () => readOperatorToken(home));
        return new Client(target, io.fetch);
      })()),
    workspace: () =>
      (wsPromise ??= (async () => {
        const { ws, created, updated } = await ensureWorkspace(resolveHome(io.env), io.env);
        for (const p of created) io.err(`[space] created ${p}`);
        for (const p of updated) io.err(`[space] regenerated ${p}`);
        await loadWorkspaceEnv(ws);
        return { ws, config: loadConfig(ws, io.env) };
      })()),
  };

  let words = expandAlias(rest);
  // `bin/space` hands on no word as an empty one: `src/index.ts` without any is `start`.
  const alone = !words[0] && words.length < 2;
  if (alone && io.isTTY && io.stdoutTTY && !flags.json) words = [codeNoun.name];
  else if (words[0] && isCodeFlag(words[0])) words.unshift(codeNoun.name);
  else if (words[0] === "help" && words[1] && isCodeFlag(words[1])) words = ["help", codeNoun.name];
  const first = words[0];
  if (!first || first === "help") {
    // `space help backups` (and `space backups --help`) is the help of the alias's noun.
    const nounName = words[1] && !NOUNS.some((n) => n.name === words[1]) ? (ALIASES[words[1]]?.[0] ?? words[1]) : words[1];
    const noun = nounName ? NOUNS.find((n) => n.name === nounName) : undefined;
    if (nounName && !noun) {
      io.err(`space: unknown command: ${nounName}${didYouMean(nounName, NOUNS.map((n) => n.name), (w) => `space help ${w}`)}`);
      return EXIT.usage;
    }
    for (const l of noun ? nounHelp(noun) : help()) io.out(l);
    return EXIT.ok;
  }
  const noun = NOUNS.find((n) => n.name === first);
  if (!noun) {
    const known = first.startsWith("--") ? CODE_FLAGS.filter((f) => f.startsWith("--")) : [...NOUNS.map((n) => n.name), ...Object.keys(ALIASES)];
    // A path is never taken for a missing command, nor the other way round: say how it is written.
    const instead = /^[.~/]/.test(first) ? ` (to work in a directory: space code ${first})` : " (space help lists them)";
    io.err(`space: unknown command: ${first}${didYouMean(first, known, (w) => `space ${w}`) || instead}`);
    return EXIT.usage;
  }
  let verbName = words[1];
  let args = words.slice(2);
  // A noun alone prints its help, unless its default verb takes no argument at all (`space status`, `space init`).
  const bare = noun.defaultVerb ? noun.verbs[noun.defaultVerb] : undefined;
  if (verbName === "help" || (verbName === undefined && bare?.usage !== "" && !noun.bare)) {
    for (const l of nounHelp(noun)) io.out(l);
    return EXIT.ok;
  }
  if (verbName === undefined || noun.self || (!noun.verbs[verbName] && noun.defaultVerb)) {
    args = verbName === undefined ? [] : words.slice(1);
    verbName = noun.defaultVerb!;
  }
  const verb = noun.verbs[verbName];
  if (!verb) {
    io.err(`space: unknown verb: ${noun.name} ${verbName}${didYouMean(verbName, Object.keys(noun.verbs), (w) => `space ${noun.name} ${w}`) || ` (space ${noun.name} help lists them)`}`);
    return EXIT.usage;
  }
  const called = noun.self ? noun.name : `${noun.name} ${verbName}`;
  // A conversation's errors are the Space's own words, also when no `code` was typed.
  const at = noun.self ? "" : `${called}: `;
  // They hold names and words from other machines and runtimes.
  const err = noun.self ? (line: string) => io.err(harmless(line)) : io.err;
  try {
    return await verb.run(ctx, args);
  } catch (e) {
    if (e instanceof UsageError) {
      err(`space: ${e.message}`);
      io.err(`usage: space ${called} ${verb.usage}`.trim());
      return EXIT.usage;
    }
    if (e instanceof Unreachable) {
      err(`space: ${e.message}`);
      io.err(`space: ${unreachableHint(e.url)}`);
      if (alone) io.err("space: `space help` lists the commands");
      return EXIT.unreachable;
    }
    if (e instanceof ApiError) {
      err(`space: ${at}${e.message}`);
      return EXIT.failed;
    }
    err(`space: ${at}${(e as Error).message ?? String(e)}`);
    return EXIT.failed;
  }
}

/** `; did you mean: space status?` for the nearest word at edit distance 2 or less; empty when none is that close. */
export function didYouMean(word: string, words: string[], spell: (w: string) => string): string {
  let best: string | undefined;
  let bestDistance = 3;
  for (const w of words) {
    const d = editDistance(word, w);
    if (d < bestDistance) [best, bestDistance] = [w, d];
  }
  return best === undefined ? "" : `; did you mean: ${spell(best)}?`;
}

/** Levenshtein distance: insertions, deletions and substitutions. */
export function editDistance(a: string, b: string): number {
  let prev = Array.from({ length: b.length + 1 }, (_, j) => j);
  for (let i = 1; i <= a.length; i++) {
    const row = [i];
    for (let j = 1; j <= b.length; j++) row[j] = Math.min(prev[j]! + 1, row[j - 1]! + 1, prev[j - 1]! + (a[i - 1] === b[j - 1] ? 0 : 1));
    prev = row;
  }
  return prev[b.length]!;
}

/**
 * `backup x` → `backup run x`; a word that is already a noun is left alone. `<alias> help` is the help of the
 * alias's noun (`backups help` → `backup help`), not its verb run with the word `help`.
 */
export function expandAlias(words: string[]): string[] {
  const first = words[0];
  if (!first) return words;
  const alias = ALIASES[first];
  if (!alias || NOUNS.some((n) => n.name === first && n.verbs[words[1] ?? ""])) return words;
  if (words[1] === "help") return [alias[0]!, "help"];
  return [...alias, ...words.slice(1)];
}

const GLOBAL_WORDS = new Set(["--json", "--quiet", "-q", "--help", "-h"]);
const GLOBAL_VALUES = new Set(["--url", "--token"]);
/** The verbs of `notify` that are not `send`, its default: only `send` has a `--url` of its own. */
const NOTIFY_OTHER_VERBS = new Set(Object.keys(notifyNoun.verbs).filter((v) => v !== "send"));

function splitGlobal(argv: string[]): { global: string[]; rest: string[] } {
  const global: string[] = [];
  const rest: string[] = [];
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]!;
    if (a === "--") {
      rest.push(...argv.slice(i));
      break;
    }
    // `notify send --url <link>` is the notification's link; the API's address goes before `notify` there.
    const own = (a === "--url" || a.startsWith("--url=")) && rest[0] === "notify" && !NOTIFY_OTHER_VERBS.has(rest[1] ?? "");
    // The word after `space -p` is the message, whatever it looks like.
    const message = (a === "-p" || a === "--print") && (rest[0] === undefined || rest[0] === codeNoun.name || isCodeFlag(rest[0]));
    if (message) rest.push(...argv.slice(i, ++i + 1));
    else if (GLOBAL_WORDS.has(a)) global.push(a);
    else if (own) rest.push(a);
    else if (GLOBAL_VALUES.has(a)) global.push(a, argv[++i] ?? "");
    else if ([...GLOBAL_VALUES].some((g) => a.startsWith(`${g}=`))) global.push(a);
    else rest.push(a);
  }
  return { global, rest };
}

export function help(): string[] {
  const width = Math.max(...NOUNS.map((n) => n.name.length));
  return [
    "usage: space <command> [<verb>] [args] [--json] [--url <api url>] [--token <token>] [-q]",
    "",
    ...NOUNS.map((n) => `  ${n.name.padEnd(width)}  ${n.summary}`),
    "",
    "space <command> help lists its verbs; docs/cli.md is the design.",
  ];
}

export function nounHelp(noun: Noun): string[] {
  const entries = Object.entries(noun.verbs);
  if (entries.length === 1 && noun.defaultVerb) {
    const [, v] = entries[0]!;
    return [`usage: space ${noun.name} ${v.usage}`.trim(), "", `  ${v.summary}`, ...(noun.notes ? ["", ...noun.notes] : [])];
  }
  // Long usages get their summary on the next line so the table stays readable.
  const MAX = 56;
  const width = Math.min(MAX, Math.max(...entries.map(([name, v]) => `${name} ${v.usage}`.trim().length)));
  const lines = entries.flatMap(([name, v]) => {
    const left = `${name} ${v.usage}`.trim();
    return left.length > MAX ? [`  ${left}`, `  ${"".padEnd(width)}  ${v.summary}`] : [`  ${left.padEnd(width)}  ${v.summary}`];
  });
  const examples = entries.flatMap(([, v]) => (v.example ? [`  ${v.example}`] : []));
  return [`usage: space ${noun.name} <verb> [args]`, "", `  ${noun.summary}`, "", ...lines, ...(examples.length ? ["", "Examples:", ...examples] : []), ...(noun.notes ? ["", ...noun.notes] : [])];
}

/** One line from the terminal without echoing it (a password). */
function readSecret(question: string): Promise<string> {
  const stdin = process.stdin;
  return new Promise((resolve, reject) => {
    let value = "";
    const done = () => {
      stdin.off("data", onData);
      stdin.setRawMode(false);
      stdin.pause();
      process.stdout.write("\n");
    };
    const onData = (chunk: string) => {
      for (const ch of chunk) {
        if (ch === "\r" || ch === "\n") return done(), resolve(value);
        if (ch === "\u0003" || ch === "\u0004") return done(), reject(new UsageError("cancelled"));
        value = ch === "\u007f" || ch === "\b" ? value.slice(0, -1) : value + ch;
      }
    };
    process.stdout.write(question);
    stdin.setRawMode(true);
    stdin.setEncoding("utf8");
    stdin.resume();
    stdin.on("data", onData);
  });
}

function realIo(): Io {
  let written: Promise<void> = Promise.resolve();
  let unread = () => {};
  return {
    out: (l) => console.log(l),
    err: (l) => console.error(l),
    write: (chunk) => {
      // Chunks leave in order, so the last one's callback is all of them's; an empty one is called back at once.
      if (chunk) written = new Promise((resolve) => {
        process.stdout.write(chunk, (e) => {
          if (e) unread();
          resolve();
        });
      });
    },
    drained: () => written,
    closed: (gone) => {
      unread = gone;
      process.stdout.on("error", gone);
    },
    fetch: globalThis.fetch,
    env: process.env,
    stdin: () => Bun.stdin.text(),
    isTTY: Boolean(process.stdin.isTTY),
    stdoutTTY: Boolean(process.stdout.isTTY),
    columns: process.stdout.columns,
    stderrTTY: Boolean(process.stderr.isTTY),
    prompt: async (question) => {
      process.stdout.write(question);
      for await (const line of console) return line;
      return "";
    },
    secret: readSecret,
    cwd: process.cwd(),
  };
}
