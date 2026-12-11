import { chmodSync, readFileSync, statSync } from "node:fs";
import { writeFileAtomicSync } from "./host-fs.ts";

/**
 * The workspace `.env`: how it is read and the one way ai-space changes it. The file is the
 * operator's: an edit replaces, comments out or adds only the lines it is asked to, and every other
 * line (comments, blank lines, order, quoting, lines in a shape it does not know) stays as it is.
 *
 * One key grammar for the lines an edit recognises: `[A-Za-z_][A-Za-z0-9_]*`, after optional
 * leading whitespace and `export `, with optional whitespace before the `=`, the shape Bun's own
 * loader and `parseEnvText` accept. A commented-out line (`# KEY=value`, `#` first on the line, no
 * space before the `=`) is taken over only when an edit asks for it (`uncomment`). What an edit
 * writes is always `KEY=value`, the value quoted by `quoteEnvValue`.
 *
 * The reader (`parseEnvText`) is more lenient than the edits: it loads any `name=value` line, so a
 * key outside the grammar is still loaded, never rewritten.
 */

/** The workspace's `.env`, beside runtimes.yaml and gateway.yaml in the workspace directory. */
export const ENV_FILE = ".env";

/** The `.env` could not be read: the edit is not made. */
export class EnvFileError extends Error {}

const KEY = "[A-Za-z_][A-Za-z0-9_]*";
const ASSIGNMENT = new RegExp(`^(\\s*(?:export\\s+)?)(${KEY})(\\s*=)`);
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

/**
 * The `.env` text as a map: `KEY=value` lines, `export` prefix and surrounding quotes stripped
 * (`\"` and `\\` unescaped inside double quotes, as `quoteEnvValue` writes them; single quotes are
 * literal), comments and blank lines skipped. A key set twice takes the last value.
 */
export function parseEnvText(text: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const raw of text.split("\n")) {
    const line = raw.trim();
    if (!line || line.startsWith("#")) continue;
    const eq = line.indexOf("=");
    if (eq <= 0) continue;
    const key = line.slice(0, eq).trim().replace(/^export\s+/, "");
    let value = line.slice(eq + 1).trim();
    if (value.length >= 2 && value.startsWith('"') && value.endsWith('"')) value = value.slice(1, -1).replace(/\\(["\\])/g, "$1");
    else if (value.length >= 2 && value.startsWith("'") && value.endsWith("'")) value = value.slice(1, -1);
    out[key] = value;
  }
  return out;
}

/** A value as `parseEnvText` reads it back: bare when it can be, else in double quotes with `"` and `\` escaped. */
export function quoteEnvValue(value: string): string {
  return /[\s#"']/.test(value) || value === "" ? `"${value.replace(/(["\\])/g, "\\$1")}"` : value;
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

/** The header `space setup`, a peer adopting a hub and adding magpie put above the keys they add. */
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
 * (an `export ` prefix, indentation and spacing around `=` are not kept), the keys it did not have
 * added under `header`. Every other line stays. The result ends with one newline (a missing one is
 * added, blank lines at the end are kept).
 */
export function setEnvText(text: string, updates: Record<string, string>, opts: SetEnvOptions): string {
  const pending = new Map(Object.entries(updates));
  const lines = text.length ? text.replace(/\n$/, "").split("\n") : [];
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
  let lines = text.split("\n").filter((l) => {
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
 * The `.env` text with the given keys' lines commented out in place (`# KEY=value`), a `note` line put
 * once above the first of them, so the owner can put them back by removing the `# `. Every other line,
 * and a line already commented, stays as it is. `found` lists the keys that had a line, with their
 * values as written (quotes kept).
 */
export function commentEnvText(text: string, keys: string[], note: string): { text: string; found: { key: string; value: string }[] } {
  const wanted = new Set(keys);
  const found: { key: string; value: string }[] = [];
  const out: string[] = [];
  for (const line of text.split("\n")) {
    const a = assignmentOf(line);
    if (a && wanted.has(a.key)) {
      if (!found.length) out.push(`# ${note}`);
      found.push({ key: a.key, value: a.value.trim() });
      out.push(`# ${line}`);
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
  return text
    .split("\n")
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
 * and adding magpie make the file 600 whatever it was). `create` starts from an empty file when there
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
