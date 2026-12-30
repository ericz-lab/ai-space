import { chmodSync, readFileSync, statSync } from "node:fs";
import { writeFileAtomicSync } from "./host-fs.ts";

/**
 * `.env` files (the workspace's and the apps'): how they are read and the one way ai-space changes
 * the workspace's. The file is the operator's: an edit replaces, comments out or adds only the
 * assignments it is asked to, and everything else (comments, blank lines, order, quoting, lines in a
 * shape it does not know) stays as it is.
 *
 * Reading (`parseEnvText`) follows Bun's own loader, so an app gets under ai-space what it gets when
 * started by hand, apart from the exceptions listed there. Text is taken apart by `segments`, for the
 * reader and the edits alike: a quoted value over several lines is one segment, so an edit of one key
 * never lands inside the value of another.
 *
 * One key grammar for the lines an edit recognises: `[A-Za-z_][A-Za-z0-9_]*`, after optional
 * leading whitespace and `export `, with optional whitespace before the `=`. A commented-out line
 * (`# KEY=value`, `#` first on the line, no space before the `=`) is taken over only when an edit asks
 * for it (`uncomment`). What an edit writes is always `KEY=value`, the value quoted by `quoteEnvValue`.
 * The reader also loads keys outside that grammar (`A-B`, `A.B`, `KEY: value`), which are never
 * rewritten.
 */

/** The workspace's `.env`, beside runtimes.yaml and gateway.yaml in the workspace directory. */
export const ENV_FILE = ".env";

/** The `.env` could not be read: the edit is not made. */
export class EnvFileError extends Error {}

const KEY = "[A-Za-z_][A-Za-z0-9_]*";
const ASSIGNMENT = new RegExp(`^(\\s*(?:export\\s+)?)(${KEY})(\\s*=)`);
/** What the reader takes for an assignment, as Bun does; the value starts where the match ends. */
const READ = /^\s*(?:export\s+)?([A-Za-z0-9_.-]+)(?:\s*=|:(?=\s))/;
const COMMENTED = new RegExp(`^#\\s*(?:export\\s+)?(${KEY})=`);

type Assignment = { lead: string; key: string; eq: string; value: string };

function assignmentOf(line: string): Assignment | undefined {
  const m = ASSIGNMENT.exec(line);
  return m ? { lead: m[1]!, key: m[2]!, eq: m[3]!, value: line.slice(m[0].length) } : undefined;
}

/** The key a line sets (`KEY=value`, `export KEY=value`, `  KEY = value`), or undefined for any other line. */
export function envKeyOf(line: string): string | undefined {
  return ASSIGNMENT.exec(line)?.[2];
}

/** Whitespace at the ends of a value; not JavaScript's `trim`, which also takes a no-break space. */
const trimValue = (s: string): string => s.replace(/^[ \t\v\f\r]+|[ \t\v\f\r]+$/g, "");

/** The index of the quote that closes the one `s` starts with, or -1; a `\` takes the next character with it. */
function closingQuote(s: string): number {
  for (let i = 1; i < s.length; i++) {
    if (s[i] === "\\") i++;
    else if (s[i] === s[0]) return i;
  }
  return -1;
}

/** True when nothing but a comment follows a closing quote. */
const onlyComment = (rest: string): boolean => /^\s*(?:#.*)?$/s.test(rest);

/**
 * The text's lines, a quoted value over several lines kept together with the line it starts on;
 * joined with line breaks they are the text again. A quote that no later line closes, or that is closed in
 * the middle of one (it is the opening quote of another value), belongs to its own line only.
 */
function segments(text: string): string[] {
  const lines = text.split("\n");
  const out: string[] = [];
  for (let i = 0; i < lines.length; i++) {
    const m = READ.exec(lines[i]!);
    let value = m ? trimValue(lines[i]!.slice(m[0].length)) : "";
    let last = i;
    if (/^["'`]/.test(value) && closingQuote(value) < 0) {
      for (let j = i + 1; j < lines.length; j++) {
        value += `\n${lines[j]}`;
        if (!lines[j]!.includes(value[0]!)) continue;
        const close = closingQuote(value);
        if (close < 0) continue;
        if (onlyComment(value.slice(close + 1))) last = j;
        break;
      }
    }
    out.push(lines.slice(i, last + 1).join("\n"));
    i = last;
  }
  return out;
}

/** The text of a value as written, without its quotes and comment, and whether it stood in double quotes. */
function valueText(written: string): { text: string; double: boolean } {
  const value = trimValue(written);
  if (/^["'`]/.test(value)) {
    const double = value[0] === '"';
    const close = closingQuote(value);
    const whole = value.length > 1 && value.endsWith(value[0]!);
    if (close >= 0 && (onlyComment(value.slice(close + 1)) || !whole)) return { text: value.slice(1, close), double };
    // Quotes inside quotes (`"{"a": 1}"`), or a `\` before the last one (`"C:\dir\"`): the outer pair counts.
    if (whole) return { text: value.slice(1, -1), double };
  }
  return { text: trimValue(written.replace(/[ \t\v\f]#.*$/s, "")), double: false };
}

const REFERENCE = String.raw`\$\{([A-Za-z0-9_]+)(?::-([^}]*))?\}|\$([A-Za-z0-9_]+)`;
const PLAIN = new RegExp(String.raw`\\(\$)|${REFERENCE}`, "g");
const DOUBLE = new RegExp(String.raw`\\(["\\nr$])|${REFERENCE}`, "g");
const ESCAPES: Record<string, string> = { n: "\n", r: "\r" };

/**
 * The `.env` text as a map, read as Bun reads it (env-file.test.ts runs the same table through Bun):
 * - `KEY=value`, `export KEY=value`, `KEY: value`; the last assignment of a key wins;
 * - a comment is a line that starts with `#`, or ` #` after a value, quoted or not;
 * - a value in `"`, `'` or `` ` `` may go over several lines; `\n` and `\r` are line breaks in `"` only;
 * - `$NAME`, `${NAME}` and `${NAME:-default}` are filled in, whatever the quotes, from the file, then
 *   from `env`; `\$` is a dollar sign.
 *
 * Where Bun would damage a value that has always worked under ai-space, the value wins instead:
 * - a `$NAME` nobody defines stays as written, so a password with a `$` in it is not cut (Bun: empty);
 * - a `#` with no space before it is part of an unquoted value (Bun: a comment);
 * - `\"` and `\\` in double quotes are `"` and `\` (Bun keeps the backslash);
 * - `"{"a": 1}"` is what stands between the outer quotes (Bun stops at the second quote).
 */
export function parseEnvText(text: string, env: Record<string, string | undefined> = process.env): Record<string, string> {
  const written = new Map<string, string>();
  for (const segment of segments(text.replace(/\r\n?/g, "\n"))) {
    const m = READ.exec(segment);
    if (m) written.set(m[1]!, segment.slice(m[0].length));
  }
  const values = new Map<string, string>();
  const open = new Set<string>();
  /** A name's value; a value that refers to itself (`PATH=/x:$PATH`) means the environment's. */
  const lookup = (name: string): string | undefined => {
    if (!written.has(name) || open.has(name)) return name === "_" ? undefined : env[name]; // the shell's own `$_` says nothing
    let value = values.get(name);
    if (value === undefined) {
      open.add(name);
      const v = valueText(written.get(name)!);
      value = v.text.replace(v.double ? DOUBLE : PLAIN, (as: string, escaped?: string, braced?: string, fallback?: string, bare?: string) =>
        escaped ? (ESCAPES[escaped] ?? escaped) : (lookup((braced ?? bare)!) ?? fallback ?? as));
      open.delete(name);
      // Read half-way round a loop (`A=$B`, `B=$A`) it is not the name's own value.
      if (!open.size) values.set(name, value);
    }
    return value;
  };
  return Object.fromEntries([...written.keys()].map((key) => [key, lookup(key)!]));
}

/**
 * A value as `parseEnvText` and Bun both read it back unchanged: bare when it can be, else in the first
 * quotes that hold it without an escape the two read differently; `$` always as `\$`, a line break
 * as `\n` in double quotes. Only a value none of these can hold (all three quotes and a line break, a
 * `\r` beside a `"`) is written with `\"` and `\\`, which Bun would keep the backslashes of.
 */
export function quoteEnvValue(value: string): string {
  const text = value.replaceAll("$", "\\$");
  const lines = text.replace(/\n/g, "\\n").replace(/\r/g, "\\r");
  if (value !== "" && !/[\s#"'`]/.test(value)) return text;
  if (!/["\\]/.test(value)) return `"${lines}"`;
  if (!value.includes("\r") && !value.endsWith("\\")) {
    for (const quote of ["'", "`"]) if (!value.includes(quote)) return `${quote}${text}${quote}`;
  }
  if (!/[\r\n#]|^["'`]/.test(value) && trimValue(value) === value) return text;
  return `"${value.replace(/["\\$]/g, "\\$&").replace(/\n/g, "\\n").replace(/\r/g, "\\r")}"`;
}

const SECRET_RE = /(TOKEN|SECRET|KEY|PASSWORD)/;

/** True for keys whose values are masked when shown (`space setup`'s summary). */
export function isSecretKey(key: string): boolean {
  if (key === "SPACE_NOTIFY_TASKS" || key.endsWith("_ENABLED")) return false;
  return SECRET_RE.test(key) || key.startsWith("SPACE_NOTIFY_") || key === "SPACE_PG_ADMIN_URL";
}

/** A secret value as it may be shown: its first and last four characters, or stars when it is short. */
export function mask(value: string): string {
  if (value.length <= 8) return "*".repeat(value.length);
  return `${value.slice(0, 4)}…${value.slice(-4)}`;
}

/** The header `space setup` and a peer adopting a hub put above the keys they add. */
export const SETUP_HEADER = "# Added by `bun src/index.ts setup`";

export type SetEnvOptions = {
  /** The comment line above keys the text did not have. */
  header: string;
  /**
   * Also take over a commented-out `# KEY=value` line: it is uncommented and set. The first line
   * of the key, commented or not, is the one set.
   */
  uncomment?: boolean;
  /**
   * Keys the text did not have go at the end of the block under an existing `header` line, the run
   * of lines after it whose key passes `block`. Without it, or with no such header, they go under a
   * new `header` at the end, after a blank line.
   */
  block?: (key: string) => boolean;
};

/**
 * The `.env` text with `updates` set: the first line of each key replaced in place by `KEY=value`
 * (an `export ` prefix, indentation, spacing around `=` and a comment after the value are not kept), the keys it did not have
 * added under `header`. Every other line stays. The result ends with one newline (a missing one is
 * added, blank lines at the end are kept).
 */
export function setEnvText(text: string, updates: Record<string, string>, opts: SetEnvOptions): string {
  const pending = new Map(Object.entries(updates));
  const lines = text.length ? segments(text.replace(/\n$/, "")) : [];
  const out = lines.map((raw) => {
    const key = envKeyOf(raw) ?? (opts.uncomment ? COMMENTED.exec(raw)?.[1] : undefined);
    if (key === undefined || !pending.has(key)) return raw;
    const line = `${key}=${quoteEnvValue(pending.get(key)!)}`;
    pending.delete(key);
    return line;
  });
  if (pending.size) {
    const added = [...pending].map(([k, v]) => `${k}=${quoteEnvValue(v)}`);
    const header = opts.block ? out.indexOf(opts.header) : -1;
    if (header >= 0) {
      let end = header;
      while (end + 1 < out.length && inBlock(out[end + 1]!, opts.block!)) end++;
      out.splice(end + 1, 0, ...added);
    } else {
      if (out.length && out[out.length - 1] !== "") out.push("");
      out.push(opts.header, ...added);
    }
  }
  return `${out.join("\n")}\n`;
}

function inBlock(line: string, block: (key: string) => boolean): boolean {
  const key = envKeyOf(line);
  return key !== undefined && block(key);
}

/**
 * The `.env` text without the lines that set `keys` (a commented-out line stays). With `block`, its
 * `header` goes too once no line of its block is left, with the blank line before it when nothing
 * follows. Every other line stays, and so does the end of the text.
 */
export function removeEnvText(text: string, keys: string[], block?: { header: string; block: (key: string) => boolean }): string {
  const drop = new Set(keys);
  let lines = segments(text).filter((l) => {
    const key = envKeyOf(l);
    return key === undefined || !drop.has(key);
  });
  const header = block ? lines.indexOf(block.header) : -1;
  if (header >= 0 && !inBlock(lines[header + 1] ?? "", block!.block)) {
    lines.splice(header, 1);
    if (header > 0 && lines[header - 1] === "" && (lines[header] === undefined || lines[header] === "")) lines.splice(header - 1, 1);
    lines = lines.length === 1 && lines[0] === "" ? [] : lines;
  }
  return lines.join("\n");
}

/**
 * The `.env` text with the given keys' lines commented out in place (`# KEY=value`, every line of a value over several), a `note` line put
 * once above the first of them, so the owner can put them back by removing the `# `. Every other line,
 * and a line already commented, stays as it is. `found` lists the keys that had a line, with their
 * values as written (quotes kept).
 */
export function commentEnvText(text: string, keys: string[], note: string): { text: string; found: { key: string; value: string }[] } {
  const wanted = new Set(keys);
  const found: { key: string; value: string }[] = [];
  const out: string[] = [];
  for (const line of segments(text)) {
    const a = assignmentOf(line);
    if (a && wanted.has(a.key)) {
      if (!found.length) out.push(`# ${note}`);
      found.push({ key: a.key, value: a.value.trim() });
      out.push(...line.split("\n").map((l) => `# ${l}`));
    } else out.push(line);
  }
  return { text: out.join("\n"), found };
}

/**
 * The `.env` text with keys renamed in place (`renames`, old key to new): the key changes, and its
 * indentation, `export `, spacing, value and position stay. `revalue` may change the value of a line
 * that is not renamed (written back as it is, only the value changed). Every other line is untouched.
 */
export function renameEnvKeysText(text: string, renames: Map<string, string>, revalue?: (key: string, value: string) => string): string {
  return segments(text)
    .map((line) => {
      const a = assignmentOf(line);
      if (!a) return line;
      const renamed = renames.get(a.key);
      if (renamed) return `${a.lead}${renamed}${a.eq}${a.value}`;
      const value = revalue ? revalue(a.key, a.value) : a.value;
      return value === a.value ? line : `${a.lead}${a.key}${a.eq}${value}`;
    })
    .join("\n");
}

/**
 * The one way ai-space changes the workspace `.env`: read it, let `edit` return the new text, write
 * that to a temporary file and rename it over the old one (`writeFileAtomicSync`). The file keeps its
 * mode (600 for a new one); `mode` sets it instead, also when the edit changes nothing (`space setup`
 * makes the file 600 whatever it was). `create` starts from an empty file when there
 * is none. An edit that changes nothing writes nothing. A file that cannot be read is an
 * `EnvFileError`, and nothing is written.
 */
export function editEnvFile(path: string, edit: (text: string) => string, opts: { create?: boolean; mode?: number } = {}): void {
  let text = "";
  let mode: number | undefined;
  try {
    text = readFileSync(path, "utf8");
    mode = statSync(path).mode & 0o777;
  } catch (e) {
    if (!opts.create || (e as NodeJS.ErrnoException).code !== "ENOENT") throw new EnvFileError(`cannot read ${path}: ${(e as Error).message}`);
  }
  const next = edit(text);
  if (next === text) {
    if (mode !== undefined && opts.mode !== undefined && mode !== opts.mode) chmodSync(path, opts.mode);
    return;
  }
  writeFileAtomicSync(path, next, { mode: opts.mode ?? mode ?? 0o600 });
}
