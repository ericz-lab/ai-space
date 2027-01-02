import { existsSync, readdirSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, isAbsolute, join, parse, resolve, sep } from "node:path";
import { callsSpace, drastic, type Finds, findsOf, type Item, parseCommand, programName, programs, readsOnly, simpleCommands, type Word, wantsNetwork, wordsText } from "./command.ts";
import { guardedPath, onOtherMachine, realTarget, realTargetThere, within } from "./real-path.ts";
import { secretPaths } from "./secrets.ts";
import { shellPath, slashed } from "./shell-path.ts";
import type { Access, PermissionMode, Verdict } from "./types.ts";

/**
 * What a tool call may do (docs/harness.md#permissions). Rules have Claude Code's syntax: `Bash(git status:*)`,
 * `Edit(//abs/**)`, `Read(~/notes/**)`, `WebFetch(domain:example.com)`, `mcp__server`, `mcp__server__tool`, or a
 * tool's bare name. Deny beats ask beats allow; then the mode decides. A refusal says what to do instead: the
 * model reads it.
 */

export type Rule = { tool: string; /** What is in the brackets; absent: every call of the tool. */ content?: string };

/** `Tool(content)` or `Tool`; null for anything else. */
export function parseRule(text: string): Rule | null {
  const m = /^([\w*-]+)(?:\(([\s\S]*)\))?$/.exec(text.trim());
  const content = m?.[2]?.trim();
  if (!m || content === "") return null;
  return { tool: m[1]!, ...(content && content !== "*" ? { content } : {}) };
}

export type PermissionOptions = {
  mode(): PermissionMode;
  allow?: string[];
  deny?: string[];
  ask?: string[];
  cwd: string;
  /** Directories outside `cwd` that count as part of it. */
  dirs?: string[];
  /** The harness home: its `outputs/` and `memory/` may be read. */
  home: string;
  /** Files that run outside the sandbox (real-path.ts `programFiles`): a change of them is the person's to allow. */
  programs?: readonly string[];
  /** Whether commands run in a sandbox (`sandbox.kind !== "none"`). */
  sandboxed(): boolean;
  /** More that is read without asking (skills' files). */
  readable?: string[];
  /** The conversation's own file: a summary sends the agent there for what it left out. */
  session?(): string | undefined;
  /** Written without asking, except in plan mode: the session's memory. */
  writable?: string[];
  env?: Record<string, string | undefined>;
};

export type Permissions = {
  decide(tool: string, input: unknown, access: Access): Verdict;
  /** Whether a deny rule forbids to read the file; absent when there is no such rule. */
  hides?: ((path: string) => boolean) | undefined;
  /** Rules that would allow a call like this one from now on; none when no rule could. */
  suggest(tool: string, input: unknown, access: Access): string[];
  /** Adds allow rules until the session ends; what is no rule is left out. */
  allowForSession(rules: string[]): void;
  /** The allow rules in force. */
  rules(): string[];
};

const ALLOW: Verdict = { decision: "allow" };
const ask = (reason: string): Verdict => ({ decision: "ask", reason });
const deny = (reason: string): Verdict => ({ decision: "deny", reason });
/** Not tidied: the shell takes `..` after a link from where the link leads. */
const from = (cwd: string, path: string) => (isAbsolute(path) ? path : `${cwd}/${path}`);
const PLAN = "Plan mode is on: only reading is allowed until the person approves a plan. Find out what you need by reading, then call ExitPlanMode with the plan.";

const WINDOWS = process.platform === "win32";
/** Entries of folders looked at to judge one command. */
const MAX_FOUND = 50_000;
const WRITERS = new Set(["Write", "Edit", "MultiEdit", "NotebookEdit"]);
const FINDERS = new Set(["Read", "Grep", "Glob", "LS"]);

export function createPermissions(o: PermissionOptions): Permissions {
  const person = realTarget(o.env?.HOME || homedir());
  const home = realTarget(o.home);
  const work = [o.cwd, ...(o.dirs ?? [])].map(realTarget);
  const homes = { person, home, env: o.env ?? {} };
  const guard = { person, home, ...(o.programs ? { programs: o.programs } : {}) };
  /** Files with credentials are the person's to show, whatever a rule or a work directory opens. */
  const secretAt = (tool: string, real: string[]) => {
    const secrets = secretPaths(homes, work).map((path) => path.toLowerCase());
    // A search below a directory prints what it finds in them; names alone (Glob) give nothing away.
    return real.map((path) => path.toLowerCase()).some((path) => secrets.some((secret) => within(secret, path) || (tool === "Grep" && within(path, secret))));
  };
  const readable = [...work, ...["outputs", "memory"].map((sub) => join(home, sub)), ...(o.readable ?? []).map(realTarget), "/dev/null", "/dev/stdin"];
  const writable = (o.writable ?? []).map(realTarget);
  const read = (list: string[] | undefined) => (list ?? []).flatMap((text) => parseRule(text) ?? []);
  const allowed = read(o.allow);
  const denied = read(o.deny);
  const asked = read(o.ask);
  const inside = (dirs: string[], path: string) => dirs.some((dir) => within(dir, path));

  /** The real places a path may lead to: as the kernel walks it, and with `..` taken off first, as programs do. */
  const places = (path: string) => WINDOWS && (path === "/dev/null" || path === "/dev/stdin") ? [path] : [...new Set([from(o.cwd, path), resolve(o.cwd, path)].map((p) => (onOtherMachine(p) && inside(work, resolve(p)) ? realTargetThere(p) : realTarget(p))))];

  /** Whether a rule for files names the path, given by its real place or as typed. */
  const fileRule = (rule: Rule, kind: "read" | "write", tool: string, path: string, typed: string) => {
    const of = rule.tool === tool || (kind === "write" ? rule.tool === "Edit" || rule.tool === "Write" : rule.tool === "Read");
    return of && (rule.content === undefined || [path, typed].some((p) => pathMatches(rule.content!, p, work[0]!, person) || pathMatches(rule.content!, p, resolve(o.cwd), person)));
  };

  /** Whether the rules name a file, in any of its places. */
  const names = (rules: Rule[], kind: "read" | "write", tool: string, path: string) => rules.length > 0 && places(path).some((p) => rules.some((r) => fileRule(r, kind, tool, p, resolve(o.cwd, path))));
  const unread = denied.filter((r) => (r.tool === "Read" || r.tool === "Grep") && r.content !== undefined);
  const hides = unread.length ? (path: string) => names(unread, "read", "Grep", path) : undefined;

  function file(tool: string, kind: "read" | "write", path: string): Verdict {
    const real = places(path);
    const typed = resolve(o.cwd, path);
    const hit = (rules: Rule[], as: "read" | "write" = kind) => real.some((p) => rules.some((r) => fileRule(r, as, tool, p, typed)));
    if (hit(denied) || real.includes("")) return deny(`${kind === "read" ? "Reading" : "Writing"} ${path} is forbidden by the person's rules. Do not try another way to it; go on without it, or say what you need it for.`);
    const mode = o.mode();
    if (mode === "bypassPermissions") return ALLOW;
    const far = real.find((p) => onOtherMachine(p) && !inside(work, p));
    if (far !== undefined && (kind === "read" || mode !== "plan")) return ask(`${far} is on another machine or a device`);
    if (kind === "read") {
      if (hit(asked)) return ask(`a rule asks before reading ${path}`);
      if (secretAt(tool, real)) return ask(tool === "Grep" ? `files with keys or tokens are in ${path}` : `${path} is where keys or tokens are kept`);
      const session = o.session?.();
      const own = session && realTarget(session);
      const all = real.every((p) => inside(readable, p) || inside(writable, p) || p === own || allowed.some((r) => fileRule(r, "read", tool, p, p) || (r.content !== undefined && fileRule(r, "write", tool, p, p))));
      return all ? ALLOW : ask(`${path} is outside the work directories`);
    }
    if (mode === "plan") return deny(`${path} was not written. ${PLAN}`);
    const guarded = real.map((p) => guardedPath(p, guard)).find(Boolean);
    if (guarded) return ask(`${path} is protected: ${guarded}`);
    if (hit(asked)) return ask(`a rule asks before writing ${path}`);
    if (real.every((p) => inside(writable, p) || (mode === "acceptEdits" && inside(work, p)) || allowed.some((r) => fileRule(r, "write", tool, p, p)))) return ALLOW;
    return ask(real.every((p) => inside(work, p)) ? `it changes ${path}` : `${path} is outside the work directories`);
  }

  /** The strictest of several verdicts. */
  const strictest = (verdicts: Verdict[]) => verdicts.find((v) => v.decision === "deny") ?? verdicts.find((v) => v.decision === "ask") ?? ALLOW;

  /** The parts of a command that would still have to be asked for: neither reading only nor allowed by a rule. */
  function open(text: string, cwd: string): Item[] {
    const { items, loops } = parseCommand(text, person);
    const parts = simpleCommands(items);
    const moves = parts.filter((p) => p.words[0]?.text === "cd").length;
    // After one `cd` into the work directories a relative path means another file than it says from here.
    const here = (word: Word) => !moves || isAbsolute(word.text);
    if (moves > 1 || (moves && loops)) return parts;
    return parts.filter((part) => {
      const line = [...part.assigns, ...part.words.map((w) => w.raw), ...part.redirects.map((r) => `${r.op}${r.target.raw}`)].join(" ");
      const own = readsOnly(line, { cwd, home: person });
      const still = part.words[0]?.text === "cd" || part.words.slice(1).every((w) => (WINDOWS ? /^-[^\\/:]*$/ : /^-[^/]*$/).test(w.text) || here(w));
      if (own.readOnly && still && !part.secret) return !own.paths.every((path) => file("Read", "read", path).decision === "allow");
      // An output goes where a file tool may write, whatever the program is.
      const outputs = part.redirects.every(({ op, target }) => {
        if (op === "<<<" || ((op === ">&" || op === "<&") && /^(\d+-?|-)$/.test(target.text)) || (target.text === "/dev/null" && !target.dynamic)) return true;
        const kind = op === "<" || op === "<&" ? "read" : "write";
        const path = shellPath(target.text, cwd);
        return !target.dynamic && target.glob < 0 && here(target) && path !== null && file(kind === "read" ? "Read" : "Write", kind, path).decision === "allow";
      });
      const said = [...part.assigns, wordsText(part.words)].join(" ");
      return !(outputs && part.words.length && allowed.some((r) => r.tool === "Bash" && r.content !== undefined && commandMatches(r.content, said)));
    });
  }

  /** The path a command names that a rule keeps from the file tools: it is kept from the command too. */
  function namesForbidden(parts: Item[], reads: string[] | null, cwd: string): string | undefined {
    const rules = denied.filter((r) => r.content !== undefined);
    if (!rules.length) return undefined;
    const words = parts.flatMap((p) => [...p.words.slice(1), ...p.redirects.map((r) => r.target)]).filter((w) => !w.dynamic && w.text && !w.text.startsWith("-"));
    const forbidden = (path: string, kind: "read" | "write") => names(rules, kind, kind === "read" ? "Read" : "Write", path);
    return (reads ?? words.flatMap((w) => shellPath(w.text, cwd) ?? [])).find((path) => forbidden(path, "read") || (!reads && forbidden(path, "write")));
  }

  /** What a command would print of a file that the rules forbid to read, though it does not name it; null when it goes through too many to tell. */
  function findsForbidden(finds: Finds[]): string | null | undefined {
    if (!hides) return undefined;
    /** The folders the rules begin in: only what lies on the way to one, or in it, has to be looked at. */
    let begins: (string | null)[] | undefined;
    const fixed = () => (begins ??= unread.map((r) => patternRoot(r.content!, work[0]!, person)));
    let left = MAX_FOUND;
    const list = (dir: string) => {
      try {
        const entries = readdirSync(dir, { withFileTypes: true });
        left -= entries.length;
        return entries;
      } catch {
        return [];
      }
    };
    for (const { dir, pattern, deep, tracked } of finds) {
      if (tracked) {
        const files = gitFiles(dir, tracked);
        const hit = files?.find((path) => unread.some((r) => pathMatches(r.content!, path, work[0]!, person)));
        if (hit || !files) return hit ?? null;
        continue;
      }
      let paths = [dir];
      for (const part of pattern) {
        const glob = new Bun.Glob(part);
        paths = paths.flatMap((at) => (left < 0 ? [] : /[*?[]/.test(part) ? ["..", ...list(at).map((e) => e.name)].filter((name) => glob.match(name) && (!name.startsWith(".") || part.startsWith("."))).map((name) => `${at}/${name}`) : [`${at}/${part}`]));
      }
      const hit = pattern.length || deep ? paths.find((path) => left >= 0 && hides(path) && existsSync(path)) : undefined;
      if (hit) return hit;
      if (!deep) continue;
      const folders = paths.map(realTarget);
      for (const folder of folders) {
        for (const e of left < 0 ? [] : list(folder)) {
          const path = join(folder, e.name);
          if (e.isDirectory()) {
            if (deep.enters(path) && fixed().some((at) => at === null || within(at, path) || within(path, at))) folders.push(path);
          } else if (deep.prints(path) && (e.isSymbolicLink() ? hides(path) : unread.some((r) => pathMatches(r.content!, path, work[0]!, person)))) return path;
        }
      }
    }
    return left < 0 ? null : undefined;
  }

  function command({ command: text, cwd = o.cwd, outside }: Extract<Access, { kind: "command" }>): Verdict {
    const parsed = parseCommand(text, person);
    const parts = simpleCommands(parsed.items);
    const forbidden = denied.filter((r) => r.tool === "Bash").find((r) => mentions(r.content, text, parts, person));
    if (forbidden) return deny(`This command is forbidden by the person's rule Bash(${forbidden.content ?? "*"}). Do not try another way to the same thing; go on without it, or say what you need it for.`);
    const reading = readsOnly(text, { cwd, home: person });
    const path = namesForbidden(parts, reading.readOnly ? reading.paths : null, cwd);
    if (path) return deny(`The command names ${path}, which is forbidden by the person's rules. Go on without it, or say what you need it for.`);
    const found = findsForbidden(reading.readOnly ? reading.finds : parts.flatMap((part) => findsOf(part, [cwd])));
    if (found !== undefined) return deny(`The command was not run: ${found === null ? "it goes through more files than can be checked against the person's rules" : `it could print ${found}, which the person's rules forbid to read`}. Search with Grep, which leaves such files out, or name the files you need.`);

    const mode = o.mode();
    if (mode === "bypassPermissions") return ALLOW;
    if (mode === "plan" && (outside || !reading.readOnly)) return deny(`The command was not run: ${outside || reading.readOnly ? "it would run outside the sandbox" : reading.why}. ${PLAN}`);
    if (outside) return ask("it runs outside the sandbox");
    const questioned = asked.filter((r) => r.tool === "Bash").find((r) => mentions(r.content, text, parts, person));
    if (questioned) return ask(`the rule Bash(${questioned.content ?? "*"}) asks first`);
    const secret = reading.readOnly && reading.paths.find((path) => secretAt(o.sandboxed() ? "Read" : "Grep", places(path)));
    // The sandbox would refuse it after the person said yes.
    if (secret && o.sandboxed()) return deny(`The command was not run: keys or tokens are kept in ${secret}, and commands cannot read them. If the work really needs one of these files, use Read on it: the person is asked.`);
    if (secret) return ask(`it reads ${secret}, where keys or tokens are kept`);
    if (reading.readOnly) return strictest(reading.paths.map((path) => file("Read", "read", path)));
    if (allowed.some((r) => r.tool === "Bash" && (r.content === undefined || r.content === text.trim()))) return ALLOW;
    if (!parsed.why && parts.length && !open(text, cwd).length) return ALLOW;
    const danger = drastic(text, person) ?? (callsSpace(text) ? "it calls the Space, outside the sandbox" : null) ?? (wantsNetwork(text) ? "it uses the network" : null);
    if (mode === "acceptEdits" && o.sandboxed()) {
      // A deny rule cannot be checked in what is not understood, so then the person looks at it.
      return danger ? ask(danger) : programs(text, person) === null && denied.some((r) => r.tool === "Bash") ? ask("it cannot be checked against the rules that forbid commands") : ALLOW;
    }
    return danger ? ask(danger) : { decision: "ask", reason: reading.why, routine: true };
  }

  function decide(tool: string, input: unknown, access: Access): Verdict {
    const whole = (rules: Rule[]) => rules.some((r) => toolMatches(r, tool, input, access));
    if (whole(denied)) return deny(`${tool} is forbidden by the person's rules${access.kind === "network" ? ` for ${access.url}` : ""}. Go on without it, or say what you need it for.`);
    if (access.kind === "person") return ask("only the person can answer");
    const mode = o.mode();
    if (access.kind === "command") return command(access);
    if (access.kind === "read" || access.kind === "write") {
      const { kind } = access;
      const verdict = strictest(access.paths.map((path) => file(tool, kind, path)));
      return verdict.decision === "allow" && mode !== "bypassPermissions" && whole(asked) ? ask(`a rule asks before ${tool}`) : verdict;
    }
    const files = access.kind === "network" && access.paths ? strictest(access.paths.map((path) => file(tool, "read", path))) : ALLOW;
    if (files.decision !== "allow") return files;
    if (mode === "bypassPermissions") return ALLOW;
    if (whole(asked)) return ask(`a rule asks before ${tool}`);
    if (access.kind === "none") return ALLOW;
    if (access.kind === "mcp" && mode === "plan" && !access.readOnly) return deny(`${tool} was not called: it may change something. ${PLAN}`);
    const anywhere = access.kind === "network" && access.anywhere;
    if (anywhere ? allowed.some((r) => r.tool === tool && r.content === undefined) : whole(allowed)) return ALLOW;
    return ask(access.kind === "network" ? `it reads ${access.url}${anywhere ? " and lets it load from the internet" : ""}` : `it calls ${tool} of the MCP server ${access.server}`);
  }

  function suggest(tool: string, _input: unknown, access: Access): string[] {
    if (access.kind === "mcp") return [tool];
    if (access.kind === "network") {
      const host = hostOf(access.url);
      return host && !access.anywhere ? [`WebFetch(domain:${host})`] : [];
    }
    if (access.kind === "read" || access.kind === "write") {
      const real = access.paths.flatMap(places);
      if (access.kind === "write" && real.some((p) => guardedPath(p, guard))) return [];
      if (secretAt(tool, real)) return [];
      const name = access.kind === "read" ? "Read" : "Edit";
      return [...new Set(real.map((p) => work.find((dir) => within(dir, p)) ?? dirname(p)))].filter((dir) => dir !== dirname(dir) && dir !== person && !onOtherMachine(dir)).slice(0, 3).map((dir) => `${name}(/${escaped(patternPath(dir))}/**)`);
    }
    if (access.kind !== "command" || access.outside) return [];
    const { why } = parseCommand(access.command, person);
    const exact = access.command.trim();
    const whole = exact.length <= 300 && !exact.includes("\n") && !/[*]|:$/.test(exact) ? [`Bash(${exact})`] : [];
    if (why) return whole;
    const rules = open(access.command, access.cwd ?? o.cwd).map(commandRule);
    const good = [...new Set(rules)].filter((r): r is string => !!r);
    // Half of what a command needs would still ask next time.
    return good.length && !rules.includes(null) && good.length <= 5 ? good : whole;
  }

  return { decide, hides, suggest, allowForSession: (rules) => void allowed.push(...read(rules)), rules: () => allowed.map((r) => (r.content === undefined ? r.tool : `${r.tool}(${r.content})`)) };
}

// ---------------------------------------------------------------- rules

const literal = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
/** A path as a rule names it after its first `/`: `C:\a` is `/C:/a`. */
const patternPath = (path: string) => (WINDOWS ? `/${slashed(path)}` : path);
const escaped = (dir: string) => dir.replace(/[*?[\]{}!]/g, "\\$&");

/** `npm run test:*` and `npm run *`: the words, alone or with more after them; a `*` elsewhere is any text. */
function commandMatches(rule: string, text: string): boolean {
  const open = /^([\s\S]*?)(?::\*| \*)$/.exec(rule);
  const head = (open ? open[1]! : rule).split("*").map(literal).join("[\\s\\S]*");
  return new RegExp(`^${head}${open ? "(?:\\s[\\s\\S]*)?" : ""}$`).test(text.trim());
}

/** Whether a command does, in any of its parts and through `sudo`, `sh -c` and the like, what a deny or ask rule names. */
function mentions(rule: string | undefined, text: string, parts: Item[], home: string): boolean {
  if (rule === undefined || commandMatches(rule, text)) return true;
  const known = programs(text, home);
  const lines = known
    ? [...parts.map((p) => [...p.assigns, wordsText(p.words)].join(" ")), ...known.flatMap((words) => [wordsText(words), wordsText(words).replace(/^\S*/, programName)])]
    : // Not understood: every place where a program may begin.
      text.split(/[\n;|&(){}`]|\b(?:do|then|else|in)\b/).map((s) => s.trim().replace(/^["'\\]+/, "")).filter(Boolean).flatMap((s) => (WINDOWS ? [s, s.replace(/^\S*/, programName)] : [s]));
  return lines.some((line) => commandMatches(rule, line));
}

/** The files git knows in `dir`, all or those that `paths` name; none where it fails, for then `git grep` does too, and null where it takes too long. */
function gitFiles(dir: string, paths: string[]): string[] | null {
  try {
    // The repository's own settings may name a program to ask for changes.
    const { stdout, signalCode } = Bun.spawnSync(["git", "--no-optional-locks", "-c", "core.fsmonitor=false", "ls-files", "-z", "--", ...paths], { cwd: dir, stdin: "ignore", stderr: "ignore", timeout: 5_000 });
    if (signalCode) return null;
    const at = realTarget(dir);
    return stdout.toString().split("\0").filter(Boolean).map((path) => join(at, path));
  } catch {
    return [];
  }
}

/** The folder that every path of a pattern lies in; null where that is not plain. */
function patternRoot(rule: string, cwd: string, home: string): string | null {
  if (WINDOWS && rule.startsWith("//")) return null;
  const names = rule.replace(/^(~|\.)?\/+/, "").split("/");
  const loose = names.findIndex((name) => /[*?[\]{}\\]/.test(name));
  // A name alone may be anywhere.
  if (names.length === 1 && !/^[~.]?\//.test(rule)) return cwd;
  return realTarget(join(rule.startsWith("//") ? "/" : rule.startsWith("~/") ? home : cwd, ...names.slice(0, loose < 0 ? names.length : loose)));
}

/** Gitignore's patterns, with Claude Code's roots: `//` the disk, `~/` the home, `/` and none the project. */
function pathMatches(rule: string, path: string, cwd: string, home: string): boolean {
  let dir = rule.startsWith("//") ? "/" : rule.startsWith("~/") ? home : cwd;
  let pattern = rule.replace(/^(~|\.)?\/+/, "");
  if (WINDOWS && dir === "/") {
    // `//c/Users/**` as Claude Code has it, or `//C:/Users/**`; a pattern in the drive's place is for all of them.
    const drive = /^([a-z]):?(?:\/|$)/i.exec(pattern);
    if (!drive && !/^[*?[{]/.test(pattern)) return false;
    dir = drive ? `${drive[1]}:\\` : parse(path).root;
    if (drive) pattern = pattern.slice(drive[0].length);
  }
  if (dir !== cwd) {
    // The person may write a path through a link (`//etc`, `//tmp`). In a project a link is the project's word, not theirs.
    const names = pattern.split("/");
    const fixed = names.findIndex((name, i) => i === names.length - 1 || /[*?[\]{}\\]/.test(name));
    dir = realTarget(join(dir, ...names.slice(0, fixed)));
    pattern = names.slice(fixed).join("/");
  }
  if (!within(dir, path)) return false;
  const rel = path === dir ? "" : slashed(path.slice(dir.endsWith(sep) ? dir.length : dir.length + 1));
  const clean = pattern.replace(/\/$/, "");
  if (clean === "**" || clean === "") return true;
  if (rel === "") return false;
  // Without a slash before its end it names files at any depth.
  const anywhere = !clean.includes("/") && !/^[~.]?\//.test(rule);
  const glob = new Bun.Glob(anywhere ? `**/${clean}` : clean);
  // A pattern that names a directory names all that is in it, and `dir/**` the directory too.
  const own = clean.endsWith("/**") ? new Bun.Glob(clean.slice(0, -3)) : null;
  for (let at = rel; at && at !== "."; at = dirname(at)) if (glob.match(at) || own?.match(at)) return true;
  return false;
}

/** `example.com.` is `example.com` to the name servers. */
function hostOf(url: string): string | null {
  try {
    return new URL(url).hostname.toLowerCase().replace(/\.$/, "") || null;
  } catch {
    return null;
  }
}

/** Rules for a tool as a whole, for a server's tools, for a site, and for a named skill or agent. Files and commands have their own. */
function toolMatches(rule: Rule, tool: string, input: unknown, access: Access): boolean {
  // A rule for a site holds for every way to open it.
  const family = rule.tool === tool || (rule.tool === "WebFetch" && access.kind === "network") || (tool.startsWith("mcp__") && (tool.startsWith(`${rule.tool}__`) || (rule.tool.includes("*") && new Bun.Glob(rule.tool).match(tool))));
  if (rule.content === undefined) return family || (rule.tool === "Edit" && WRITERS.has(tool)) || (rule.tool === "Read" && FINDERS.has(tool));
  if (!family) return false;
  if (access.kind === "network") {
    const host = hostOf(access.url);
    const domain = /^domain:(.+)$/.exec(rule.content)?.[1]?.toLowerCase();
    return !!host && !!domain && (domain === host || (domain.startsWith("*.") && host.endsWith(domain.slice(1))));
  }
  if (access.kind !== "none" && access.kind !== "person") return false;
  const given = input && typeof input === "object" ? Object.entries(input).flatMap(([key, value]) => (/^(skill|name|command|type|subagent_type)$/.test(key) && typeof value === "string" ? [value] : [])) : [];
  return given.includes(rule.content);
}

/** Programs whose first word after them says what they do, so a rule names both. */
const TWO = new Set("git npm pnpm yarn bun cargo go docker podman kubectl gh brew pip pip3 uv poetry make deno dotnet gradle mvn terraform systemctl launchctl".split(" "));
/** Programs that run whatever they are given: a rule for all their uses would allow everything. */
const ANYTHING = /^(ba|z|da|k|fi)?sh$|^(python|ruby|perl|node|php|lua)[\d.]*$|^(env|sudo|doas|su|xargs|eval|exec|source|\.|command|builtin|nohup|nice|time|timeout|find|awk|sed|ssh|osascript|rm|curl|wget|dd|tee|npx|bunx|uvx|pnpx)$/;

/** The rule that would allow this part next time, or null when none should be offered. */
function commandRule(part: Item): string | null {
  const [program, sub, third] = part.words;
  if (!program || program.dynamic || part.assigns.length || part.redirects.some((r) => r.op.startsWith(">") || r.op.startsWith("&>")) || /[*()]/.test(program.text)) return null;
  const line = wordsText(part.words);
  const exact = part.words.every((w) => !w.dynamic) && line.length <= 300 && !/[*\n]|:$/.test(line) ? `Bash(${line})` : null;
  if (ANYTHING.test(programName(program.text)) || slashed(program.text).includes("/")) return exact;
  if (!TWO.has(program.text)) return `Bash(${program.text}:*)`;
  if (!sub) return exact;
  if (sub.dynamic || !/^[\w:.-]+$/.test(sub.text) || sub.text.startsWith("-")) return exact;
  if (/^(run|exec|x|dlx)$/.test(sub.text)) return sub.text === "run" && third && !third.dynamic && /^[\w:.-]+$/.test(third.text) && !third.text.startsWith("-") && program.text !== "docker" && program.text !== "uv" && program.text !== "deno" ? `Bash(${program.text} run ${third.text}:*)` : exact;
  return `Bash(${program.text} ${sub.text}:*)`;
}
