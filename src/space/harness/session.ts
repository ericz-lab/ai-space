/**
 * Conversations on disk (docs/harness.md#files): `sessions/<directory>/<id>.jsonl`, a head and then one line per entry.
 *
 * The file only grows. Every line names the one before it, so the lines are a tree: a rewind goes on from an earlier
 * line and leaves the later ones in the file, and two processes that write to the same session make two branches, never
 * a broken file; the one the person spoke on last is opened again. A line is one `write` in append mode; one cut off by a crash is skipped by the reader, and the next
 * line begins on a line of its own. Opening and reading write nothing.
 */
import { closeSync, existsSync, fstatSync, mkdirSync, openSync, readdirSync, readFileSync, readSync, realpathSync, statSync, writeSync } from "node:fs";
import { join, resolve } from "node:path";
import { array, boolean, type Decoder, type Fields, fieldsOrNull, lenient, number, object, oneOf, optional, string, tagged, unknown, withDefault } from "../decode.ts";
import type { Block, Message, Session, SessionEntry, SessionHead, SessionStore, ToolResultBlock, ToolUseBlock } from "./types.ts";

// ---------------------------------------------------------------- places

/** The directory as the system names it: macOS has /tmp and /private/tmp for one place. */
function real(path: string): string {
  const full = resolve(path);
  try {
    return realpathSync.native(full);
  } catch {
    return full;
  }
}

/** The folder name that stands for a directory: its end, readable, and a hash of the whole, so that no two share one. */
export function directoryName(path: string): string {
  const full = real(path);
  const slug = full.replace(/[^A-Za-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(-48).replace(/^-+/, "");
  const hash = new Bun.CryptoHasher("sha256").update(full).digest("hex").slice(0, 10);
  return slug ? `${slug}-${hash}` : hash;
}

/** An id is a file name: nothing that leads elsewhere. */
const validId = (id: string): boolean => /^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/.test(id);

// ---------------------------------------------------------------- lines

const textBlock = object({ type: oneOf(["text"]), text: string });
const imageBlock = object({ type: oneOf(["image"]), source: object({ type: oneOf(["base64"]), media_type: string, data: string }) });
const said = tagged("type", { text: textBlock, image: imageBlock });
const block: Decoder<Block> = tagged("type", {
  text: textBlock,
  image: imageBlock,
  thinking: object({ type: oneOf(["thinking"]), thinking: string, signature: optional(string) }),
  redacted_thinking: object({ type: oneOf(["redacted_thinking"]), data: string }),
  tool_use: (raw: unknown, path: string): ToolUseBlock => {
    const { input, ...call } = object({ type: oneOf(["tool_use"]), id: string, name: string, input: unknown })(raw, path);
    return { ...call, input: input ?? {} };
  },
  tool_result: object({
    type: oneOf(["tool_result"]),
    tool_use_id: string,
    content: (raw: unknown, path: string) => (typeof raw === "string" ? raw : array(said)(raw, path)),
    is_error: optional(boolean),
  }),
});
const message: Decoder<Message> = object({ role: oneOf(["user", "assistant"]), content: array(block) });
const tokens = withDefault(number, 0);
const usage = object({ input_tokens: tokens, output_tokens: tokens, cache_read_input_tokens: tokens, cache_creation_input_tokens: tokens });
const parent: Decoder<string | null> = (raw) => (typeof raw === "string" ? raw : null);
const line = { uuid: string, parent, at: string };
const entry: Decoder<SessionEntry> = tagged("type", {
  message: object({ type: oneOf(["message"]), ...line, message, usage: lenient(optional(usage)), model: lenient(optional(string)), meta: lenient(optional(boolean)), steer: lenient(optional(boolean)) }),
  compact: object({ type: oneOf(["compact"]), ...line, summary: string, trigger: oneOf(["manual", "auto"]), preTokens: number, kept: array(string) }),
  todos: object({ type: oneOf(["todos"]), ...line, todos: array(object({ content: string, activeForm: string, status: oneOf(["pending", "in_progress", "completed"]) })) }),
  trimmed: object({ type: oneOf(["trimmed"]), ...line, ids: array(string) }),
});
const head: Decoder<SessionHead> = object({ type: oneOf(["session"]), version: (): 1 => 1, id: string, cwd: string, at: string, from: lenient(optional(string)), name: lenient(optional(string)) });

const decoded = <T>(raw: unknown, decoder: Decoder<T>): T | undefined => lenient(decoder)(raw, "$");

/** The lines that can be read. One that cannot (cut off, damaged) is left out; what named it goes on from the line before. */
function readLines(text: string): { head: SessionHead | undefined; entries: SessionEntry[] } {
  let first: SessionHead | undefined;
  const entries: SessionEntry[] = [];
  const known = new Set<string>();
  for (const raw of text.split("\n")) {
    let json: Fields | null = null;
    try {
      json = raw.trim() ? fieldsOrNull(JSON.parse(raw)) : null;
    } catch {}
    if (!json) continue;
    if (json.type === "session") first ??= decoded(json, head);
    else {
      const e = decoded(json, entry);
      if (!e || known.has(e.uuid)) continue;
      const orphan = e.parent !== null && !known.has(e.parent);
      known.add(e.uuid);
      entries.push(orphan ? { ...e, parent: entries.at(-1)?.uuid ?? null } : e);
    }
  }
  return { head: first, entries };
}

/** Whole lines in one write, on a line of their own even when a crash left half of one. Answers the file's size before and after. */
function appendLines(file: string, lines: unknown[]): { before: number; after: number } {
  // "a+": the last byte is read, and every write goes to the end wherever another process has moved it to.
  let fd: number | undefined;
  try {
    fd = openSync(file, "a+", 0o600);
    const { size } = fstatSync(fd);
    const last = Buffer.alloc(1);
    const torn = size > 0 && readSync(fd, last, 0, 1, size - 1) === 1 && last[0] !== 10;
    const bytes = Buffer.from(`${torn ? "\n" : ""}${lines.map((l) => JSON.stringify(l)).join("\n")}\n`);
    if (writeSync(fd, bytes) !== bytes.length) throw new Error("the disk is full");
    return { before: size, after: size + bytes.length };
  } catch (e) {
    throw new Error(`the conversation could not be saved in ${file}: ${e instanceof Error ? e.message : String(e)}`);
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}

// ---------------------------------------------------------------- one conversation

class StoredSession implements Session {
  private branch: SessionEntry[];
  /** What a new file begins with. Null once the file is there. */
  private unwritten: SessionEntry[] | null;
  /** The file's size as far as this process knows what is in it. */
  private known: number;

  /** `file: null`: only in memory. `size`: the file's when `entries` were read from it, null when it is not there. */
  constructor(
    readonly head: SessionHead,
    readonly file: string | null,
    entries: SessionEntry[],
    size: number | null,
  ) {
    this.branch = entries;
    this.unwritten = size === null ? [...entries] : null;
    this.known = size ?? 0;
  }

  entries(): SessionEntry[] {
    return [...this.branch];
  }

  context(): Message[] {
    const at = this.branch.findLastIndex((e) => e.type === "compact");
    const compact = this.branch[at];
    const after = this.branch.slice(at + 1).flatMap((e) => (e.type === "message" ? [e.message] : []));
    if (compact?.type !== "compact") return repair(after);
    const kept = new Set(compact.kept);
    const whole = this.branch.slice(0, at).flatMap((e) => (e.type === "message" && kept.has(e.uuid) ? [e.message] : []));
    return repair([{ role: "user", content: [{ type: "text", text: summaryText(compact.summary, whole.length > 0, this.file) }] }, ...whole, ...after]);
  }

  append(given: Parameters<Session["append"]>[0]): SessionEntry {
    const e: SessionEntry = { ...given, uuid: crypto.randomUUID(), parent: this.branch.at(-1)?.uuid ?? null, at: new Date().toISOString() };
    if (this.file) this.save([e]);
    this.branch.push(e);
    return e;
  }

  /** An empty conversation leaves no file until somebody has its id: it gets one with its first entry, or at the end of its first turn. */
  save(more: SessionEntry[] = []): void {
    if (!this.file) return;
    if (this.unwritten) {
      mkdirSync(join(this.file, ".."), { recursive: true, mode: 0o700 });
      this.write(this.file, [this.head, ...this.unwritten, ...more]);
      this.unwritten = null;
    } else if (more.length) this.write(this.file, more);
  }

  private write(file: string, lines: unknown[]): void {
    const { before, after } = appendLines(file, lines);
    // Else somebody else has written too, and the size stays one that `reread` finds changed.
    if (before === this.known) this.known = after;
  }

  reread(): void {
    if (!this.file || this.unwritten) return;
    let bytes: Buffer;
    try {
      if (statSync(this.file).size === this.known) return;
      bytes = readFileSync(this.file);
    } catch {
      return; // the next line that is written says what is wrong
    }
    this.known = bytes.length;
    const { entries } = readLines(bytes.toString("utf8"));
    const branch = withOwnIds(branchOf(entries, leafOf(entries)));
    const own = this.branch.at(-1);
    if (!own || branch.some((e) => e.uuid === own.uuid)) this.branch = branch;
  }
}

function summaryText(summary: string, whole: boolean, file: string | null): string {
  return [
    "This conversation became too long, so its earlier part was replaced by the summary below. The summary is reliable: go on from it, do not ask for what it already says and do not do finished work again.",
    `<summary>\n${summary.trim()}\n</summary>`,
    file ? `The earlier part word for word is in ${file} (one JSON object per line). Use Grep on it when you need an exact detail that the summary does not have.` : "",
    whole ? "The latest messages follow unchanged." : "",
  ]
    .filter(Boolean)
    .join("\n\n");
}

// ---------------------------------------------------------------- the store

const upTo = (entries: SessionEntry[], at: string): SessionEntry[] => {
  const end = entries.findIndex((e) => e.uuid === at);
  if (end < 0) throw new Error(`this conversation has no message ${at}`);
  return entries.slice(0, end + 1);
};

/**
 * Where a conversation goes on: at the end of the branch the person spoke on last. Not simply at the last line: a
 * process left behind (its Server was killed) may still write to an old branch while another one has answered since.
 */
function leafOf(entries: SessionEntry[]): SessionEntry | undefined {
  const last = entries.findLastIndex((e) => e.type === "message" && !e.meta && e.message.role === "user" && !e.message.content.some((b) => b.type === "tool_result"));
  if (last < 0) return entries.at(-1);
  let leaf = entries[last]!;
  const after = new Set([leaf.uuid]);
  for (const e of entries.slice(last + 1)) {
    if (e.parent === null || !after.has(e.parent)) continue;
    after.add(e.uuid);
    leaf = e;
  }
  return leaf;
}

/** The lines from the first to `leaf`, oldest first. Parents come before their children in the file, so there is no way round in a circle. */
function branchOf(entries: SessionEntry[], leaf: SessionEntry | undefined): SessionEntry[] {
  const byId = new Map(entries.map((e) => [e.uuid, e]));
  const out: SessionEntry[] = [];
  for (let e = leaf; e; e = e.parent === null ? undefined : byId.get(e.parent)) out.push(e);
  return out.reverse();
}

/**
 * The loop gives a call whose id was used before one of its own; conversations stored before it did so have `call_0` in
 * every answer. Such a call gets its id here, made of its line's, so it is the same each time. The first keeps what it has:
 * a name depends only on what stands before it, and stays after a rewind.
 */
function withOwnIds(branch: SessionEntry[]): SessionEntry[] {
  /** The calls that a stored id stands for, the latest last. */
  const calls = new Map<string, string[]>();
  const given = new Set<string>();
  return branch.map((e) => {
    // Trimmed then: every result with that id so far. A line that has one of the new ids names each.
    if (e.type === "trimmed") return e.ids.some((id) => given.has(id)) ? e : { ...e, ids: e.ids.flatMap((id) => calls.get(id) ?? [id]) };
    if (e.type !== "message") return e;
    const content = e.message.content.map((b): Block => {
      if (b.type === "tool_result") return { ...b, tool_use_id: calls.get(b.tool_use_id)?.at(-1) ?? b.tool_use_id };
      if (b.type !== "tool_use") return b;
      const before = calls.get(b.id);
      if (!before) {
        calls.set(b.id, [b.id]);
        return b;
      }
      const id = `${b.id}_${e.uuid.slice(0, 8)}`;
      given.add(id);
      before.push(id);
      return { ...b, id };
    });
    return { ...e, message: { ...e.message, content } };
  });
}

export function createSessionStore(home: string): SessionStore {
  const folder = (cwd: string) => join(home, "sessions", directoryName(cwd));
  const fileOf = (cwd: string, id: string) => join(folder(cwd), `${id}.jsonl`);
  const newHead = (cwd: string, id: string, more: { from?: string; name?: string }): SessionHead => ({
    type: "session",
    version: 1,
    id,
    cwd: real(cwd),
    at: new Date().toISOString(),
    ...(more.from ? { from: more.from } : {}),
    ...(more.name ? { name: more.name } : {}),
  });

  const store: SessionStore = {
    create({ cwd, id = crypto.randomUUID(), ...more }) {
      if (!validId(id)) throw new Error(`"${id}" cannot be a session id: letters, digits, "-" and "_" only`);
      const file = fileOf(cwd, id);
      if (existsSync(file)) throw new Error(`session ${id} is there already; resume it instead`);
      return new StoredSession(newHead(cwd, id, more), file, [], null);
    },

    open(cwd, id) {
      if (!validId(id)) return null;
      const file = fileOf(cwd, id);
      let bytes: Buffer;
      try {
        bytes = readFileSync(file);
      } catch {
        return null;
      }
      const read = readLines(bytes.toString("utf8"));
      if (!read.head && !read.entries.length) return null;
      // A damaged head costs its name, not the conversation.
      const own = read.head ?? { ...newHead(cwd, id, {}), at: read.entries[0]!.at };
      return new StoredSession({ ...own, id }, file, withOwnIds(branchOf(read.entries, leafOf(read.entries))), bytes.length);
    },

    fork(session, { at, keep = true } = {}) {
      const entries = at === undefined ? session.entries() : upTo(session.entries(), at);
      const id = crypto.randomUUID();
      const { cwd, name } = session.head;
      const copy = new StoredSession(newHead(cwd, id, { from: session.head.id, ...(name ? { name } : {}) }), keep ? fileOf(cwd, id) : null, entries, null);
      if (entries.length) copy.save();
      return copy;
    },

    rewind(session, at) {
      const entries = at === null ? [] : upTo(session.entries(), at);
      const file = session instanceof StoredSession ? session.file : null;
      return new StoredSession(session.head, file, entries, (file !== null && statSync(file, { throwIfNoEntry: false })?.size) || null);
    },

    latest(cwd) {
      let names: string[];
      try {
        names = readdirSync(folder(cwd));
      } catch {
        return null;
      }
      const files = names.flatMap((name) => {
        const id = name.replace(/\.jsonl$/, "");
        if (id === name || !validId(id)) return [];
        try {
          return [{ id, at: statSync(join(folder(cwd), name)).mtimeMs }];
        } catch {
          return [];
        }
      });
      files.sort((a, b) => b.at - a.at);
      return files.find(({ id }) => store.open(cwd, id)?.entries().some((e) => e.type === "message"))?.id ?? null;
    },
  };
  return store;
}

// ---------------------------------------------------------------- what the API takes

export const NO_RESULT = "No result: the call was interrupted before it finished, and may have done part of its work. Check before you do it again.";

/**
 * The same conversation as the API takes it: it begins with the person, the roles take turns, and every tool call is
 * answered in the message after it, results first and in the order of the calls. A call without a result gets one that
 * says so; a result without its call becomes plain text. The blocks are shared with `messages`, not copied.
 */
export function repair(messages: Message[]): Message[] {
  const merged: Message[] = [];
  for (const { role, content } of messages) {
    if (!content.length) continue;
    const last = merged.at(-1);
    if (last?.role === role) last.content.push(...content);
    else merged.push({ role, content: [...content] });
  }
  if (merged[0]?.role === "assistant") merged.unshift({ role: "user", content: [{ type: "text", text: "(The beginning of this conversation is not here.)" }] });

  const out: Message[] = [];
  let open: ToolUseBlock[] = [];
  const missing = (call: ToolUseBlock): ToolResultBlock => ({ type: "tool_result", tool_use_id: call.id, content: NO_RESULT, is_error: true });
  for (const m of merged) {
    if (m.role === "assistant") {
      out.push(m);
      open = m.content.filter((b) => b.type === "tool_use");
      continue;
    }
    const results = new Map<string, ToolResultBlock>();
    const rest: Block[] = [];
    for (const b of m.content) {
      if (b.type !== "tool_result") rest.push(b);
      else if (open.some((call) => call.id === b.tool_use_id)) {
        if (!results.has(b.tool_use_id)) results.set(b.tool_use_id, b);
      } else rest.push({ type: "text", text: "Result of an earlier tool call:" }, ...(typeof b.content === "string" ? [{ type: "text" as const, text: b.content }] : b.content));
    }
    out.push({ role: "user", content: [...open.map((call) => results.get(call.id) ?? missing(call)), ...rest] });
    open = [];
  }
  if (open.length) out.push({ role: "user", content: open.map(missing) });
  return out;
}
