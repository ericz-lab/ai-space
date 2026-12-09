import { lstat, mkdir, readdir, rename, unlink } from "node:fs/promises";
import { join } from "node:path";
import type { Workspace } from "../workspace.ts";

/**
 * An agent's long-term memory (docs/app-spec.md#memory): a directory of plain Markdown files the
 * agent keeps itself and the person reads and corrects in Settings › Memory.
 *
 *   <dir>/MEMORY.md        the index: one line per memory, `- [Title](file.md) — hook`
 *   <dir>/<fact>.md        one fact per file, a `name`/`description` frontmatter, then the fact
 *
 * Where `<dir>` is, by the agent's `memory:` key:
 *
 *   shared   <workspace>/memory/              every agent that keeps the default, and Space Assistant and the Director
 *   app      <workspace>/data/<app>/memory/   the app's agents only; beside the app's data, so a deploy leaves it alone
 *   none     nothing is mounted
 *
 * Every turn's system prompt says where the directory is, how to keep it, and carries the index,
 * capped at `INDEX_MAX_LINES` lines and `INDEX_MAX_CHARS` characters. The runtime is handed the
 * directory as one it may write (`ChatTurn.addDirs`); runtimes/claude-code.ts and codex-*.ts say how.
 */

export type MemoryScope = { kind: "shared" } | { kind: "app"; app: string };

export const MEMORY_INDEX = "MEMORY.md";
/** How much of the index reaches the prompt: the first lines, then at most this many characters. */
export const INDEX_MAX_LINES = 200;
export const INDEX_MAX_CHARS = 12_000;
/** The largest memory file the panel writes; an agent's own writes are not limited. */
export const MEMORY_FILE_MAX_BYTES = 64 * 1024;

/** A memory file's name: one flat `.md` file, no path, no leading dot. */
const NAME_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,99}\.md$/;

/** A request the memory store refuses: a bad name, a link, a file too large. */
export class MemoryError extends Error {
  constructor(message: string, readonly status = 400) {
    super(message);
  }
}

/** The scope an agent's `memory:` key mounts, or null for `none`. */
export function scopeOf(app: string, memory: "shared" | "app" | "none"): MemoryScope | null {
  if (memory === "none") return null;
  return memory === "app" ? { kind: "app", app } : { kind: "shared" };
}

/** The directory of a scope. */
export function memoryDir(ws: Pick<Workspace, "home" | "data">, scope: MemoryScope): string {
  return scope.kind === "shared" ? join(ws.home, "memory") : join(ws.data, scope.app, "memory");
}

/** Whether `name` may be a memory file's name. */
export function isMemoryName(name: string): boolean {
  return NAME_RE.test(name) && !name.includes("..");
}

/**
 * The path of `name` in `dir`, refused when the name is not a flat `.md` name or the entry is not a
 * plain file (a link could point out of the directory).
 */
export async function memoryPath(dir: string, name: string): Promise<string> {
  if (!isMemoryName(name)) throw new MemoryError(`invalid memory file name: ${name.slice(0, 120)} (a flat name ending in .md: letters, digits, . _ -)`);
  const path = join(dir, name);
  const st = await lstat(path).catch(() => null);
  if (st && !st.isFile()) throw new MemoryError(`${name} is not a plain file`);
  return path;
}

/** The index as the prompt carries it: the first `INDEX_MAX_LINES` lines, then at most `INDEX_MAX_CHARS` characters. */
export function capIndex(text: string): { text: string; lines: number; truncated: boolean } {
  const all = text.replace(/\s+$/, "").split(/\r?\n/);
  const lines = all.length === 1 && all[0] === "" ? 0 : all.length;
  let kept = all.slice(0, INDEX_MAX_LINES).join("\n");
  let truncated = lines > INDEX_MAX_LINES;
  if (kept.length > INDEX_MAX_CHARS) {
    // Cut at the last whole line inside the limit.
    const cut = kept.lastIndexOf("\n", INDEX_MAX_CHARS);
    kept = kept.slice(0, cut > 0 ? cut : INDEX_MAX_CHARS);
    truncated = true;
  }
  return { text: kept, lines, truncated };
}

/** The index file's text, "" when there is none (or it is not a plain file). */
export async function readIndex(dir: string): Promise<string> {
  try {
    return await Bun.file(await memoryPath(dir, MEMORY_INDEX)).text();
  } catch {
    return "";
  }
}

/** The memory section of an agent's system prompt. */
export function memoryPrompt(scope: MemoryScope, dir: string, index: string): string {
  const capped = capIndex(index);
  const shared = scope.kind === "shared"
    ? "It is shared with every agent of this Space that uses the workspace memory, so write what is true for the person and the Space, not for one app."
    : `It is shared by the agents of the app "${scope.app}" and no others.`;
  const lines = [
    "--- Memory ---",
    `You have a long-term memory: the directory ${dir}. ${shared} It lasts across conversations, its index is below at the start of every turn, and the person reads and corrects it in Settings › Memory.`,
    "How to keep it:",
    `- One fact per file: ${join(dir, "<short-name>.md")} (lowercase words joined by -), starting with a frontmatter of \`name\` (a short title) and \`description\` (one line that says when the fact matters), then the fact. For a preference or a correction, add why and when it applies.`,
    `- ${MEMORY_INDEX} is the index: one line per file, \`- [Title](file.md) — one-line hook\`, and nothing else. Only its first ${INDEX_MAX_LINES} lines reach you, so keep each line short.`,
    "- Save what will help in a later conversation and cannot be looked up again: what the person asks you to remember, their preferences and their corrections of how you work, facts about their setup, people and plans that no file holds. Do not save what the code, the files, the apps' data or the conversation already hold, nor the progress of the task at hand.",
    "- Before you write, read the index: update the file that covers the subject instead of adding a second one, and when a memory turns out wrong, correct it or delete the file and its index line.",
    "- Never write secrets: passwords, tokens, API keys, private keys, one-time codes, card or account numbers.",
    "- A memory says what was true when it was written: check it against the current state before you act on it.",
    `- Write only inside ${dir}, with your file tools. When this turn may not write files there, say what you would have saved instead.`,
    "",
    `Index (${MEMORY_INDEX}):`,
    capped.lines ? capped.text : "(empty: no memories yet)",
  ];
  if (capped.truncated) lines.push(`(The index is cut here: it has ${capped.lines} lines; read ${join(dir, MEMORY_INDEX)} for the rest and shorten it.)`);
  return lines.join("\n");
}

/** Make the directory of a scope and return it with the prompt section for this turn. */
export async function mountMemory(ws: Pick<Workspace, "home" | "data">, scope: MemoryScope): Promise<{ dir: string; prompt: string }> {
  const dir = memoryDir(ws, scope);
  await mkdir(dir, { recursive: true });
  return { dir, prompt: memoryPrompt(scope, dir, await readIndex(dir)) };
}

/** One memory file as the panel lists it. */
export type MemoryFile = {
  name: string;
  size: number;
  modifiedAt: number;
  /** The frontmatter's `name`, else the first heading; "" when it has neither. */
  title: string;
  description: string;
  /** Whether the index names the file; always true for the index itself. */
  indexed: boolean;
};

/** `name` and `description` of a frontmatter, else the first `# ` heading as the title. */
export function memoryMeta(text: string): { title: string; description: string } {
  const fm = /^---\r?\n([\s\S]*?)\r?\n---/.exec(text)?.[1] ?? "";
  const field = (key: string) => (new RegExp(`^${key}:[ \\t]*(.*)$`, "m").exec(fm)?.[1] ?? "").trim().replace(/^(["'])([\s\S]*)\1$/, "$2");
  const heading = /^#\s+(.+)$/m.exec(text)?.[1]?.trim() ?? "";
  return { title: (field("name") || heading).slice(0, 200), description: field("description").slice(0, 400) };
}

/** The `.md` files of a memory directory, the index first, then by name; links and other entries are left out. */
export async function listMemory(dir: string): Promise<MemoryFile[]> {
  let names: string[];
  try {
    names = await readdir(dir);
  } catch {
    return [];
  }
  const index = await readIndex(dir);
  const out: MemoryFile[] = [];
  for (const name of names) {
    if (!isMemoryName(name)) continue;
    const st = await lstat(join(dir, name)).catch(() => null);
    if (!st?.isFile()) continue;
    // Only the head is read for the title: a memory file is small, but nothing guarantees it.
    const head = await Bun.file(join(dir, name)).slice(0, 4096).text();
    out.push({ name, size: st.size, modifiedAt: Math.round(st.mtimeMs), ...memoryMeta(head), indexed: name === MEMORY_INDEX || index.includes(`(${name})`) });
  }
  return out.sort((a, b) => (a.name === MEMORY_INDEX ? -1 : b.name === MEMORY_INDEX ? 1 : a.name.localeCompare(b.name)));
}

/** A memory file's text; a `MemoryError` with status 404 when it does not exist. */
export async function readMemory(dir: string, name: string): Promise<string> {
  const file = Bun.file(await memoryPath(dir, name));
  if (!(await file.exists())) throw new MemoryError(`no memory file ${name}`, 404);
  return file.text();
}

/** Write a memory file whole (through a temporary file, so a reader never sees half of it). */
export async function writeMemory(dir: string, name: string, text: string): Promise<void> {
  const path = await memoryPath(dir, name);
  if (new TextEncoder().encode(text).length > MEMORY_FILE_MAX_BYTES) throw new MemoryError(`a memory file is at most ${MEMORY_FILE_MAX_BYTES / 1024} KB`, 413);
  await mkdir(dir, { recursive: true });
  const tmp = join(dir, `.${name}.${process.pid}.${Date.now()}.tmp`);
  await Bun.write(tmp, text);
  await rename(tmp, path);
}

/**
 * Delete a memory file and its line in the index (a line that links to it), so the index does not
 * point at nothing. The index itself may be deleted too: the agent starts a new one.
 */
export async function deleteMemory(dir: string, name: string): Promise<void> {
  const path = await memoryPath(dir, name);
  if (!(await Bun.file(path).exists())) throw new MemoryError(`no memory file ${name}`, 404);
  await unlink(path);
  if (name === MEMORY_INDEX) return;
  const index = await readIndex(dir);
  const kept = index.split("\n").filter((l) => !l.includes(`](${name})`));
  if (kept.join("\n") !== index) await writeMemory(dir, MEMORY_INDEX, kept.join("\n"));
}
