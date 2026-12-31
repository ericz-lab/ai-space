import { stat } from "node:fs/promises";
import { dirname } from "node:path";
import { closedNote, isDenied, lookAt, pathIn, roomFor, shellDir, shownPath, tokensOf } from "../files.ts";
import { slashed } from "../shell-path.ts";
import type { ToolContext, ToolOutcome } from "../types.ts";
import { pathMatcher, plainBrackets, startsIgnored, walk } from "../walk.ts";
import { defineTool, failed } from "./define.ts";

const MAX_FILE_BYTES = 20 * 1024 * 1024;
const MAX_LINE = 400;
const MAX_MS = 20_000;
/** Tokens of one answer: 30,000 characters of English. */
const MAX_TOKENS = 9_000;
const DEFAULT_LINES = 250;

type Row = { n: number; text: string; hit: boolean };
type Hits = { path: string; count: number; rows: Row[] };
type Mode = "content" | "files_with_matches" | "count";
type Search = { pattern: string; root: string; isFile: boolean; globs: string[]; mode: Mode; ignoreCase: boolean; before: number; after: number; multiline: boolean; /** `.` fits a line break too. */ dotall: boolean; /** Rows (or files) after which nothing more is needed. */ enough: number; ctx: ToolContext };
type Searched = { hits: Hits[]; /** Stopped before every file was read. */ cut: boolean; notes: string[]; /** What could not be opened. */ closed: string[] };
class BadPattern extends Error {}

const TYPES: Record<string, string> = { js: "*.{js,jsx,mjs,cjs}", ts: "*.{ts,tsx,mts,cts}", py: "*.{py,pyi}", rust: "*.rs", go: "*.go", java: "*.java", kotlin: "*.{kt,kts}", swift: "*.swift", c: "*.{c,h}", cpp: "*.{cc,cpp,cxx,hpp,hh,h}", ruby: "*.rb", php: "*.php", css: "*.{css,scss,less}", html: "*.{html,htm}", md: "*.{md,markdown}", json: "*.json", yaml: "*.{yaml,yml}", sh: "*.{sh,bash,zsh}", sql: "*.sql" };
const LONG_NAMES: Record<string, string> = { javascript: "js", typescript: "ts", python: "py", golang: "go", markdown: "md", shell: "sh", bash: "sh", "c++": "cpp", yml: "yaml" };
function globOfType(type: string): string {
  const name = type.toLowerCase().replace(/^\./, "");
  return TYPES[LONG_NAMES[name] ?? name] ?? `*.${name}`;
}

/** "*.ts, *.tsx" is two patterns; a comma in braces belongs to one, and so does a space in a name ("My File.js"). */
function globsIn(text: string): string[] {
  return (text.match(/(?:\{[^}]*\}|[^,{])+/g) ?? []).map((part) => part.trim()).filter(Boolean).flatMap((part) => {
    const pieces = part.match(/(?:\{[^}]*\}|[^\s{])+/g) ?? [];
    return pieces.every((p) => /[*?[{]|^[!.]|\.\w+$/.test(p)) ? pieces : [part];
  });
}

/** Whether a file fits the globs: one of them, and none that begins with `!`. */
function fits(root: string, globs: string[]): (path: string) => boolean {
  const some = (all: string[]) => {
    const each = all.map((g) => pathMatcher(root, g, true));
    return (path: string) => each.some((m) => m(path));
  };
  const wanted = some(globs.filter((g) => !g.startsWith("!"))), any = globs.every((g) => g.startsWith("!"));
  // `!gen` leaves out the directory too.
  const not = some(globs.filter((g) => g.startsWith("!")).map((g) => g.slice(1)).flatMap((g) => [g, g.includes("/") ? `${g}/**` : `**/${g}/**`]));
  return (path) => (any || wanted(path)) && !not(path);
}

// ---------------------------------------------------------------- without ripgrep

const CLASSES: Record<string, string> = { alpha: "a-zA-Z", digit: "0-9", alnum: "a-zA-Z0-9", space: "\\s", upper: "A-Z", lower: "a-z", punct: "!-\\/:-@\\[-`{-~", word: "\\w", xdigit: "0-9a-fA-F", blank: " \\t" };

/** The pattern as a JavaScript expression: the few spellings ripgrep and grep have and JavaScript does not are put into its own. */
export function expression(pattern: string, opts: { ignoreCase: boolean; dotall: boolean }): RegExp {
  let source = pattern, flags = `gm${opts.ignoreCase ? "i" : ""}${opts.dotall ? "s" : ""}`;
  const inline = /^\(\?([ims]+)\)/.exec(source);
  if (inline) {
    source = source.slice(inline[0].length);
    for (const f of inline[1]!) if (!flags.includes(f)) flags += f;
  }
  source = source.replace(/\[:(\w+):\]/g, (all, name: string) => CLASSES[name] ?? all).replace(/\(\?P</g, "(?<").replace(/\\A/g, "^").replace(/\\[zZ]/g, "$").replace(/\\h/g, "[ \\t]");
  if (/\\p\{/i.test(source)) flags += "u";
  try {
    return new RegExp(source, flags);
  } catch (e) {
    throw new BadPattern((e as Error).message);
  }
}

/** Lets a stop through while a slow expression works, and ends it when its time is up. */
type Clock = { until: number; breathed: number };
async function breathe(clock: Clock, signal: AbortSignal): Promise<boolean> {
  if (Date.now() - clock.breathed > 50) {
    await Bun.sleep(0);
    signal.throwIfAborted();
    clock.breathed = Date.now();
  }
  return clock.breathed < clock.until;
}

async function searchText(text: string, re: RegExp, s: Search, clock: Clock): Promise<{ count: number; rows: Row[] } | null> {
  // The whole text first: most files have nothing, and one pass is much faster than one per line. A lookaround may
  // see the next line there, so a pattern with one goes line by line; so does one that took so long that JavaScriptCore
  // may have given up on it (it then says "no match").
  re.lastIndex = 0;
  if (!/\(\?<?[=!]/.test(s.pattern)) {
    const started = Date.now();
    if (!re.test(text) && (s.multiline || Date.now() - started < 150)) return null;
  }
  const lines = text.split("\n");
  if (lines.at(-1) === "") lines.pop();
  const hit = new Set<number>();
  let count = 0;
  if (s.multiline) {
    re.lastIndex = 0;
    let line = 0, end = text.indexOf("\n");
    for (let m = re.exec(text); m; m = re.exec(text)) {
      if (!m[0]) re.lastIndex++;
      if (count % 1024 === 0 && !(await breathe(clock, s.ctx.signal))) break;
      for (; end >= 0 && end < m.index; end = text.indexOf("\n", end + 1)) line++;
      const last = line + (m[0].replace(/\n$/, "").match(/\n/g)?.length ?? 0);
      for (let i = line; i <= last; i++) hit.add(i);
      count++;
    }
  } else {
    for (const [i, line] of lines.entries()) {
      if (i % 64 === 0 || Date.now() - clock.breathed > 50) if (!(await breathe(clock, s.ctx.signal))) break;
      re.lastIndex = 0;
      if (re.test(line.endsWith("\r") ? line.slice(0, -1) : line)) hit.add(i);
    }
    count = hit.size;
  }
  if (!count) return null;
  if (s.mode !== "content") return { count, rows: [] };
  const rows = new Map<number, Row>();
  for (const i of hit) for (let j = Math.max(0, i - s.before); j <= Math.min(lines.length - 1, i + s.after); j++) rows.set(j, { n: j + 1, text: lines[j]!, hit: hit.has(j) });
  return { count, rows: [...rows.values()].sort((a, b) => a.n - b.n) };
}

async function ownSearch(s: Search): Promise<Searched> {
  const re = expression(s.pattern, s);
  const clock: Clock = { until: Date.now() + MAX_MS, breathed: Date.now() };
  const seen = s.isFile ? { found: [{ path: s.root, kind: "file" as const }], cut: false, closed: [] } : await walk(s.root, { signal: s.ctx.signal });
  const match = fits(s.root, s.globs);
  const files = seen.found.filter((f) => f.kind === "file" && (s.isFile || match(f.path)));
  const notes: string[] = [], closed = seen.closed;
  if (!files.length && s.globs.length) notes.push(`No file fits the glob ${s.globs.join(", ")}.`);
  const hits: Hits[] = [];
  let cut = seen.cut, found = 0, large = 0;
  for (let i = 0; i < files.length; i += 32) {
    s.ctx.signal.throwIfAborted();
    const texts = await Promise.all(files.slice(i, i + 32).map(async ({ path }) => {
      const file = Bun.file(path);
      if (file.size > MAX_FILE_BYTES && !s.isFile) return void large++;
      const bytes = await file.bytes().catch((e) => {
        if (isDenied(e)) closed.push(path);
        return null;
      });
      // One file that was asked for is searched also behind a zero byte.
      return bytes && (s.isFile || !bytes.subarray(0, 8192).includes(0)) ? { path, text: new TextDecoder().decode(bytes) } : undefined;
    }));
    for (const t of texts) {
      const got = t && (await breathe(clock, s.ctx.signal)) && (await searchText(t.text, re, s, clock));
      if (!got || s.ctx.hides?.(t.path)) continue;
      hits.push({ path: t.path, ...got });
      found += s.mode === "content" ? got.rows.length : 1;
    }
    if (Date.now() > clock.until || (s.mode === "content" && found > s.enough)) {
      cut ||= i + 32 < files.length || Date.now() > clock.until;
      break;
    }
  }
  if (large) notes.push(`${large} file${large > 1 ? "s" : ""} over 20 MB skipped; give one as path to search it.`);
  return { hits, cut, notes, closed };
}

// ---------------------------------------------------------------- ripgrep

/** Bytes of a line that ripgrep prints; of a longer one it only says that it is there, and the line is read here. */
const RG_LINE = 10_000;
const LEFT_OUT = /^\[Omitted long .*line.*\]\r?$/;

/** `rg: ./a/b: Permission denied (os error 13)`, for a directory with some words more. */
const DENIED = /^rg: (.+?): (?:IO error for operation on .*: )?(?:Permission denied|Operation not permitted|Access is denied).*\n?/gm;

/** Puts in the lines that ripgrep left out. A file that is too large for that keeps the words in their place. */
async function readLong({ path, rows }: Hits): Promise<void> {
  const long = rows.filter((r) => LEFT_OUT.test(r.text)), file = Bun.file(path);
  if (!long.length) return;
  const lines = file.size > MAX_FILE_BYTES ? [] : await file.text().then((t) => t.split("\n"), () => []);
  for (const r of long) r.text = lines[r.n - 1] ?? `[a line of more than ${RG_LINE} bytes]`;
}

async function rgSearch(rg: string, s: Search): Promise<Searched> {
  const args = [rg, "--no-config", "--hidden", "--no-require-git", "--sort", "path"];
  // `$` stands before the `\r\n` of Windows too; then ripgrep takes no `\r` in a pattern.
  if (!/\\r|\r/.test(s.pattern)) args.push("--crlf");
  if (s.mode === "content") args.push("--line-number", "--with-filename", "--null", "--no-heading", "--color", "never", "--max-columns", String(RG_LINE), "-B", String(s.before), "-A", String(s.after));
  else args.push(s.multiline ? "--count-matches" : "--count", "--with-filename", "--null");
  // One file that was asked for is searched also behind a zero byte.
  if (s.isFile) args.push("--text");
  if (s.ignoreCase) args.push("-i");
  if (s.multiline) args.push("-U", ...(s.dotall ? ["--multiline-dotall"] : []));
  // As file types, not with --glob: that one also brings back what .gitignore leaves out. A type knows names only.
  const paths = !s.isFile && s.globs.some((g) => /^!|\/|[^ -~]/.test(g)) ? fits(s.root, s.globs) : null;
  if (s.globs.length && !paths && !s.isFile) args.push(...s.globs.flatMap((g) => [g, plainBrackets(g)]).flatMap((g) => ["--type-add", `wanted:${g}`]), "--type", "wanted");
  if (!s.isFile && (await startsIgnored(s.root))) args.push("--no-ignore");
  else args.push("--glob", "!node_modules");
  args.push("--glob", "!.git", "-e", s.pattern, "--", s.isFile ? s.root : ".");
  const cwd = s.isFile ? dirname(s.root) : s.root;
  const proc = Bun.spawn(args, { cwd, stdin: "ignore", stdout: "pipe", stderr: "pipe", signal: s.ctx.signal, timeout: MAX_MS });
  const problem = new Response(proc.stderr).text();
  const hits: Hits[] = [];
  let rest = "", found = 0, cut = false;
  let hidden = "";
  const hides = (path: string) => path === hidden || (!!s.ctx.hides?.(path) && !!(hidden = path));
  const full = (p: string) => (s.isFile ? s.root : `${s.root.replace(/\/$/, "")}/${p.replace(/^\.\//, "")}`);
  const line = (raw: string) => {
    if (!raw) return;
    if (s.mode !== "content") {
      const [name, n] = raw.split("\0"), path = full(name!);
      if ((!paths || paths(path)) && !hides(path)) hits.push({ path, count: Number(n) || 1, rows: [] });
      return;
    }
    // `path\0 12:the line` for a match, `path\0 12-the line` around one.
    const [, name, n, kind, text] = /^([^\0]*)\0(\d+)([:-])(.*)$/s.exec(raw) ?? [];
    if (name === undefined || text === undefined) return;
    const path = full(name), hit = kind === ":";
    let file = hits.at(-1);
    if (file?.path !== path) {
      if ((paths && !paths(path)) || hides(path)) return;
      hits.push((file = { path, count: 0, rows: [] }));
    }
    file.rows.push({ n: Number(n), text, hit });
    if (hit) file.count++;
    found++;
  };
  const decoder = new TextDecoder();
  const reader = proc.stdout.getReader();
  for (let part = await reader.read(); !part.done; part = await reader.read()) {
    const lines = (rest + decoder.decode(part.value, { stream: true })).split("\n");
    rest = lines.pop()!;
    lines.forEach(line);
    if (s.mode === "content" && found > s.enough) {
      cut = true;
      proc.kill();
      break;
    }
  }
  if (!cut) line(rest);
  const code = await proc.exited;
  s.ctx.signal.throwIfAborted();
  const closed: string[] = [];
  const said = (await problem).replace(DENIED, (_, name: string) => (closed.push(full(name)), ""));
  if (code === 2 && !hits.length && /regex|parse|look-around|backreference/i.test(said)) throw new BadPattern(said.trim());
  for (const file of hits) await readLong(file);
  return { hits, cut: cut || proc.signalCode !== null, notes: [], closed };
}

// ---------------------------------------------------------------- the answer

const escaped = (s: string) => s.replace(/[\\^$.*+?()[\]{}|]/g, "\\$&");

/** Finds, and where the pattern is not one, or is written for another grep, finds what it most likely meant and says so. */
async function search(s: Search): Promise<Searched> {
  const rg = Bun.which("rg", { PATH: s.ctx.env.PATH ?? "" });
  const run = async (pattern: string): Promise<Searched> => {
    const one = { ...s, pattern };
    if (!rg) return ownSearch(one);
    try {
      return await rgSearch(rg, one);
    } catch (e) {
      // Lookarounds and backreferences are JavaScript's but not ripgrep's.
      if (e instanceof BadPattern && /look|backreference/i.test(e.message)) return ownSearch(one);
      throw e;
    }
  };
  let got: Searched;
  try {
    got = await run(s.pattern);
  } catch (e) {
    if (!(e instanceof BadPattern)) throw e;
    const plain = await run(escaped(s.pattern));
    plain.notes.unshift(`"${s.pattern}" is not a valid regular expression, so it was searched as plain text.`);
    return plain;
  }
  if (!got.hits.length && /\\[|(){}+]/.test(s.pattern)) {
    const other = s.pattern.replace(/\\([|(){}+])/g, "$1");
    const again = await run(other).catch(() => null);
    if (again?.hits.length) {
      again.notes.unshift(`"${s.pattern}" matched nothing; these are the matches of "${other}" (here | ( ) { } + are special without a backslash).`);
      return again;
    }
  }
  return got;
}

/** A long line around its match. */
function around(line: string, s: Search): string {
  if (line.length <= MAX_LINE) return line;
  let at = 0;
  try {
    at = Math.max(0, line.slice(0, 100_000).search(new RegExp(s.pattern, s.ignoreCase ? "i" : "")));
  } catch {
    /* ripgrep knew the pattern, JavaScript does not: the line's start is shown */
  }
  const from = Math.max(0, Math.min(at - 100, line.length - MAX_LINE));
  return `${from ? "…" : ""}${line.slice(from, from + MAX_LINE)}${from + MAX_LINE < line.length ? "…" : ""}`;
}

async function grep(s: Search, limit: number, numbered: boolean): Promise<ToolOutcome> {
  const { hits, cut, notes, closed } = await search(s);
  const { ctx } = s;
  // Said at every search: said only when such a file has the pattern, it would tell what is in there.
  if (ctx.hides && !s.isFile) notes.push("Files that the person's rules forbid to read are left out.");
  if (closed.length) notes.push(closedNote(ctx, closed));
  const total = hits.reduce((n, h) => n + h.count, 0);
  const filenames = hits.slice(0, 1000).map((h) => shownPath(ctx, h.path));
  const detail = { mode: s.mode, numFiles: hits.length, numMatches: total, filenames };
  if (!hits.length) {
    const where = shownPath(ctx, s.root);
    return { content: [`No matches for "${s.pattern}" in ${where === ctx.cwd ? "the working directory" : where}${s.globs.length ? ` (files ${s.globs.join(", ")})` : ""}.`, ...notes, cut ? "Not every file could be searched in time; give a path further down." : ""].filter(Boolean).join(" "), detail };
  }
  const out: string[] = [];
  const room = roomFor(ctx, MAX_TOKENS);
  let tokens = 0, rows = 0, full = false;
  const put = (line: string) => {
    if (full || rows >= limit || (tokens += tokensOf(`${line}\n`)) > room) return !(full = true);
    out.push(line);
    return true;
  };
  if (s.mode === "content") {
    for (const h of hits) {
      if (full || rows >= limit) {
        full = true;
        break;
      }
      if (out.length) out.push("");
      out.push(shownPath(ctx, h.path));
      let before = 0;
      for (const r of h.rows) {
        if (before && r.n > before + 1 && (s.before || s.after)) put("--");
        if (!put(`${numbered ? `${r.n}${r.hit ? ":" : "-"}` : ""}${around(r.text.replace(/\r$/, ""), s)}`)) break;
        rows++;
        before = r.n;
      }
    }
  } else {
    if (s.mode === "files_with_matches") {
      const times = new Map(await Promise.all(hits.slice(0, 5000).map(async (h) => [h.path, await stat(h.path).then((i) => i.mtimeMs, () => 0)] as const)));
      hits.sort((a, b) => (times.get(b.path) ?? 0) - (times.get(a.path) ?? 0) || (a.path < b.path ? -1 : 1));
    }
    for (const h of hits) {
      if (!put(s.mode === "count" ? `${shownPath(ctx, h.path)}:${h.count}` : shownPath(ctx, h.path))) break;
      rows++;
    }
    if (s.mode === "count" && !full) out.push("", `${total} matches in ${hits.length} file${hits.length === 1 ? "" : "s"}.`);
  }
  if (s.multiline && !s.dotall) notes.unshift("The pattern has a line break in it, so it was searched as with multiline.");
  if (full) notes.push(s.mode === "content" ? `Only the first ${rows} lines are here; there are more. Narrow it with path or glob, or make head_limit larger.` : `${rows} of ${hits.length} files are here. Narrow it with path or glob, or make head_limit larger.`);
  else if (cut) notes.push("Not every file could be searched; give a path further down to see the rest.");
  return { content: `${out.join("\n")}${notes.length ? `\n\n[${notes.join(" ")}]` : ""}`, detail };
}

export const grepTool = defineTool({
  name: "Grep",
  description: `Searches the text of files for a regular expression.
- output_mode "files_with_matches" (default) gives the names of the files, newest first; "content" gives the lines, with -A, -B or -C for lines around them; "count" gives how many matches each file has.
- | ( ) { } + . * ? [ are special. Put a backslash before one to find the character itself: "foo\\(bar".
- Narrow it with path (a directory or one file) and glob ("*.ts", "src/**/*.tsx").
- A match is within one line. To match across lines, set multiline to true.
- Files that .gitignore leaves out, .git, node_modules and binary files are skipped. Use this instead of grep or rg in Bash.`,
  params: {
    pattern: { type: "string", required: true, about: "The regular expression.", also: ["query", "regex", "search"] },
    path: { type: "string", about: "The file or directory to search. Leave it out for the working directory.", also: ["file_path", "directory", "dir"] },
    glob: { type: "string", about: 'Only files whose name fits, such as "*.ts" or "*.{js,css}". "!*.test.ts" leaves files out.', also: ["include", "file_pattern"] },
    output_mode: { type: "string", values: ["files_with_matches", "content", "count"], about: "What to give back. Default files_with_matches." },
    "-i": { type: "boolean", about: "Ignore upper and lower case.", also: ["ignore_case", "case_insensitive", "i"] },
    "-n": { type: "boolean", about: "Show line numbers with content. Default true.", also: ["line_numbers", "n"] },
    "-A": { type: "integer", min: 0, max: 100, about: "Lines to show after each match (content only).", also: ["A", "after_context"] },
    "-B": { type: "integer", min: 0, max: 100, about: "Lines to show before each match (content only).", also: ["B", "before_context"] },
    "-C": { type: "integer", min: 0, max: 100, about: "Lines to show before and after each match (content only).", also: ["C", "context"] },
    head_limit: { type: "integer", min: 0, about: `How many lines or files to give at most. Default ${DEFAULT_LINES}.`, also: ["limit", "max_results"] },
    type: { type: "string", about: 'Only files of a language: "ts", "py", "go", "rust" and so on.' },
    multiline: { type: "boolean", about: "Let a match go over several lines, and let . match a line break. Default false." },
  },
  parallel: true,
  access: (input, ctx) => ({ kind: "read", paths: [input.path === undefined ? shellDir(ctx) : pathIn(ctx, input.path)] }),
  async run(input, ctx) {
    const root = input.path === undefined ? shellDir(ctx) : pathIn(ctx, input.path);
    const info = await lookAt(ctx, root);
    if (typeof info === "string") return failed(info);
    const globs = input.glob?.trim() ? globsIn(slashed(input.glob)) : input.type ? [globOfType(input.type)] : [];
    const limit = input.head_limit || (input.head_limit === 0 ? 10_000 : DEFAULT_LINES);
    // A line break in it, as `\n` or as itself, but not one that a class leaves out.
    const breaks = /(?<!\\)(?:\\\\)*(?:\\n|\n)/.test(input.pattern.replace(/\[\^(?:\\.|[^\]\\])*\]/g, "."));
    // Asked for lines around a match: the lines are what is wanted.
    const lines = input["-A"] ?? input["-B"] ?? input["-C"];
    const mode = input.output_mode ?? (lines ? "content" : "files_with_matches");
    return grep({ pattern: input.pattern, root, isFile: !info.isDirectory(), globs, mode, ignoreCase: input["-i"] ?? false, before: input["-B"] ?? input["-C"] ?? 0, after: input["-A"] ?? input["-C"] ?? 0, multiline: input.multiline || breaks, dotall: input.multiline ?? false, enough: limit, ctx }, limit, input["-n"] ?? true);
  },
});
