import { lstat, mkdir, readdir, unlink } from "node:fs/promises";
import { dirname, join } from "node:path";
import { writeFileAtomic } from "../host-fs.ts";
import type { Workspace } from "../workspace.ts";

/**
 * An agent's long-term memory (docs/app-spec.md#memory): a directory of plain Markdown files the
 * agent keeps itself and the person reads and corrects in Settings › Memory.
 *
 *   <dir>/MEMORY.md        the index, generated from the files' frontmatter (`refreshIndex`): one line per
 *                          memory, `- [Title](file.md) — description`; nobody writes it by hand
 *   <dir>/<fact>.md        one fact per file, a `name`/`description` (maybe `machine`) frontmatter, then the fact
 *   <dir>/local/<fact>.md  a fact of this machine alone: indexed here, never synced to another machine
 *
 * Where `<dir>` is, by the agent's `memory:` key:
 *
 *   shared   <workspace>/memory/              every agent that keeps the default, and Space Assistant and the Director
 *   app      <workspace>/data/<app>/memory/   the app's agents only; beside the app's data, so a deploy leaves it alone
 *   none     nothing is mounted
 *
 * A fact whose frontmatter names a `machine:` is about that machine: every machine keeps the file (the
 * workspace memory is synced over the peer channel, memory-sync.ts), but only that machine's index lists it.
 *
 * Every turn's system prompt says where the directory is, how to keep it, and carries the index,
 * capped at `INDEX_MAX_LINES` lines and `INDEX_MAX_CHARS` characters. The runtime is handed the
 * directory as one it may write (`ChatTurn.addDirs`); runtimes/claude-code.ts and codex-*.ts say how.
 */

export type MemoryScope = { kind: "shared" } | { kind: "app"; app: string };

export const MEMORY_INDEX = "MEMORY.md";
/** The subdirectory of facts that stay on this machine: indexed here, never synced. */
export const LOCAL_DIR = "local";
/** The index's first line: it is generated, so an edit belongs in the files. */
export const INDEX_HEADER = "<!-- Generated from each file's frontmatter (name, description, machine). Edit the files, not this index. -->";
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

/** Whether `name` may be a memory file's name: a flat `.md` name. */
export function isMemoryName(name: string): boolean {
  return NAME_RE.test(name) && !name.includes("..");
}

/** Whether `name` names a memory file: a flat name, or `local/<flat name>` for a fact of this machine alone (never the index). */
export function isMemoryFile(name: string): boolean {
  if (name.startsWith(`${LOCAL_DIR}/`)) {
    const rest = name.slice(LOCAL_DIR.length + 1);
    return isMemoryName(rest) && rest !== MEMORY_INDEX;
  }
  return isMemoryName(name);
}

/**
 * The path of `name` in `dir`, refused when the name is not a memory file's name or the entry (or the
 * `local/` directory on its way) is not a plain file or directory: a link could point out of the directory.
 */
export async function memoryPath(dir: string, name: string): Promise<string> {
  if (!isMemoryFile(name)) throw new MemoryError(`invalid memory file name: ${name.slice(0, 120)} (a flat name ending in .md: letters, digits, . _ -; or local/<name>.md)`);
  if (name.startsWith(`${LOCAL_DIR}/`)) {
    const st = await lstat(join(dir, LOCAL_DIR)).catch(() => null);
    if (st && !st.isDirectory()) throw new MemoryError(`${LOCAL_DIR} is not a plain directory`);
  }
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

/** The index file's text as it is on disk, "" when there is none (or it is not a plain file). */
export async function readIndex(dir: string): Promise<string> {
  try {
    return await Bun.file(await memoryPath(dir, MEMORY_INDEX)).text();
  } catch {
    return "";
  }
}

/** The memory section of an agent's system prompt. `machine` is this machine's name (`SPACE_NAME`), for the shared memory's rules. */
export function memoryPrompt(scope: MemoryScope, dir: string, index: string, machine?: string): string {
  const capped = capIndex(index);
  const shared = scope.kind === "shared"
    ? "It is shared with every agent of this Space that uses the workspace memory and copied to every machine of the Space, so write what is true for the person and the Space, not for one app."
    : `It is shared by the agents of the app "${scope.app}" and no others.`;
  const here = machine ? ` (this machine is "${machine}")` : "";
  const lines = [
    "--- Memory ---",
    `You have a long-term memory: the directory ${dir}. ${shared} It lasts across conversations, its index is below at the start of every turn, and the person reads and corrects it in Settings › Memory.`,
    "How to keep it:",
    `- One fact per file: ${join(dir, "<short-name>.md")} (lowercase words joined by -), starting with a frontmatter of \`name\` (a short title) and \`description\` (one line that says when the fact matters), then the fact. For a preference or a correction, add why and when it applies.`,
    `- ${MEMORY_INDEX} is generated from the files' frontmatter: do not write it. A file's line in it is \`- [name](file.md) — description\`, so keep both short. Only its first ${INDEX_MAX_LINES} lines reach you.`,
    ...(scope.kind === "shared"
      ? [
          `- A fact about one machine${here} carries \`machine: <that machine's name>\` in its frontmatter: every machine keeps the file, only that machine's index lists it. A fact that names an absolute path, a port, a hostname, a service unit (systemd, LaunchAgent), hardware or a tool's version is such a fact and must carry \`machine:\`. A fact without it holds on every machine: write it machine-neutrally (\`<workspace>/apps/x\`, not a home directory) and name models by tier (basic, junior, intermediate), not by model name.`,
          `- A fact that must never leave this machine goes in ${join(dir, LOCAL_DIR)}/: indexed here, never copied to another machine.`,
        ]
      : []),
    "- Save what will help in a later conversation and cannot be looked up again: what the person asks you to remember, their preferences and their corrections of how you work, facts about their setup, people and plans that no file holds. Do not save what the code, the files, the apps' data or the conversation already hold, nor the progress of the task at hand.",
    "- Before you write, read the index: update the file that covers the subject instead of adding a second one, and when a memory turns out wrong, correct it or delete the file.",
    "- Never write secrets: passwords, tokens, API keys, private keys, one-time codes, card or account numbers.",
    "- A memory says what was true when it was written: check it against the current state before you act on it.",
    `- Write only inside ${dir}, with your file tools. When this turn may not write files there, say what you would have saved instead.`,
    "",
    `Index (${MEMORY_INDEX}):`,
    capped.lines ? capped.text : "(empty: no memories yet)",
  ];
  if (capped.truncated) lines.push(`(The index is cut here: it has ${capped.lines} lines; read ${join(dir, MEMORY_INDEX)} for the rest, and merge or delete facts to shorten it.)`);
  return lines.join("\n");
}

/**
 * Make the directory of a scope, generate its index and return the directory with the prompt section for this
 * turn. `machine` is this machine's name: the facts whose `machine:` names another machine are left out of the index.
 */
export async function mountMemory(ws: Pick<Workspace, "home" | "data">, scope: MemoryScope, machine?: string): Promise<{ dir: string; prompt: string }> {
  const dir = memoryDir(ws, scope);
  await mkdir(dir, { recursive: true });
  return { dir, prompt: memoryPrompt(scope, dir, await refreshIndex(dir, machine), machine) };
}

/** One memory file as the panel lists it. */
export type MemoryFile = {
  name: string;
  size: number;
  modifiedAt: number;
  /** The frontmatter's `name`, else the first heading; "" when it has neither. */
  title: string;
  description: string;
  /** Whether this machine's index lists the file; always true for the index itself. */
  indexed: boolean;
  /** The frontmatter's `machine`: the one machine the fact is about; absent for a fact that holds everywhere. */
  machine?: string;
  /** A file under `local/`: this machine's alone, never synced. */
  local?: boolean;
};

/** `name`, `description` and `machine` of a frontmatter, else the first `# ` heading as the title. */
export function memoryMeta(text: string): { title: string; description: string; machine?: string } {
  const fm = /^---\r?\n([\s\S]*?)\r?\n---/.exec(text)?.[1] ?? "";
  const field = (key: string) => (new RegExp(`^${key}:[ \\t]*(.*)$`, "m").exec(fm)?.[1] ?? "").trim().replace(/^(["'])([\s\S]*)\1$/, "$2");
  const heading = /^#\s+(.+)$/m.exec(text)?.[1]?.trim() ?? "";
  const machine = field("machine").slice(0, 100);
  return { title: (field("name") || heading).slice(0, 200), description: field("description").slice(0, 400), ...(machine ? { machine } : {}) };
}

/** Whether a fact tagged `machine:` (or not) belongs in the index of `here`; without a name for `here`, every fact does. */
export function indexedOn(machine: string | undefined, here: string | undefined): boolean {
  return !machine || !here || machine.toLowerCase() === here.toLowerCase();
}

/**
 * The index of `files` as `here` sees it: the header, one line per fact that holds here (no `machine:`, or this
 * machine's), the synced ones first, then `local/`; then one line on the facts of other machines, if any.
 */
export function buildIndex(files: MemoryFile[], here?: string): string {
  const facts = files.filter((f) => f.name !== MEMORY_INDEX);
  const line = (f: MemoryFile) => {
    const title = (f.title || f.name.replace(/\.md$/, "").split("/").pop()!).replace(/[[\]\r\n]/g, " ");
    return `- [${title}](${f.name})${f.description ? ` — ${f.description.replace(/[\r\n]+/g, " ")}` : ""}`;
  };
  const shown = facts.filter((f) => indexedOn(f.machine, here));
  const others = facts.filter((f) => !indexedOn(f.machine, here));
  const lines = [INDEX_HEADER, ...shown.filter((f) => !f.local).map(line), ...shown.filter((f) => f.local).map(line)];
  if (others.length) {
    const machines = [...new Set(others.map((f) => f.machine!))].sort();
    lines.push(`- (${others.length} more ${others.length === 1 ? "fact is" : "facts are"} about other machines: ${machines.join(", ")}. Their files carry \`machine:\`; read one only when you work on that machine.)`);
  }
  return `${lines.join("\n")}\n`;
}

/**
 * Generate the index from the files' frontmatter as `here` sees it, and write it when it changed (through a
 * temporary file). Returns the index text, "" for a directory without facts. A missing directory is not made.
 */
export async function refreshIndex(dir: string, here?: string): Promise<string> {
  if (!(await lstat(dir).catch(() => null))) return "";
  const facts = (await listMemory(dir, here)).filter((f) => f.name !== MEMORY_INDEX);
  const text = facts.length ? buildIndex(facts, here) : "";
  const path = await memoryPath(dir, MEMORY_INDEX).catch(() => undefined);
  if (!path) return text;
  const file = Bun.file(path);
  const exists = await file.exists();
  if (exists ? (await file.text()) !== text : text !== "") await writeFileAtomic(path, text);
  return text;
}

/**
 * The `.md` files of a memory directory and of its `local/`, the index first, then by name, `local/` last; links
 * and other entries are left out. `indexed` follows `here`, this machine's name (`indexedOn`).
 */
export async function listMemory(dir: string, here?: string): Promise<MemoryFile[]> {
  let names: string[];
  try {
    names = await readdir(dir);
  } catch {
    return [];
  }
  const localSt = await lstat(join(dir, LOCAL_DIR)).catch(() => null);
  if (localSt?.isDirectory()) names.push(...(await readdir(join(dir, LOCAL_DIR)).catch(() => [] as string[])).map((n) => `${LOCAL_DIR}/${n}`));
  const out: MemoryFile[] = [];
  for (const name of names) {
    if (!isMemoryFile(name)) continue;
    const st = await lstat(join(dir, name)).catch(() => null);
    if (!st?.isFile()) continue;
    // Only the head is read for the title: a memory file is small, but nothing guarantees it.
    const head = await Bun.file(join(dir, name)).slice(0, 4096).text();
    const meta = memoryMeta(head);
    const local = name.startsWith(`${LOCAL_DIR}/`);
    out.push({ name, size: st.size, modifiedAt: Math.round(st.mtimeMs), ...meta, indexed: name === MEMORY_INDEX || indexedOn(meta.machine, here), ...(local ? { local } : {}) });
  }
  const rank = (f: MemoryFile) => (f.name === MEMORY_INDEX ? 0 : f.local ? 2 : 1);
  return out.sort((a, b) => rank(a) - rank(b) || a.name.localeCompare(b.name));
}

/** A memory file's text; a `MemoryError` with status 404 when it does not exist. */
export async function readMemory(dir: string, name: string): Promise<string> {
  const file = Bun.file(await memoryPath(dir, name));
  if (!(await file.exists())) throw new MemoryError(`no memory file ${name}`, 404);
  return file.text();
}

/** Write a memory file whole (through a temporary file, so a reader never sees half of it), then generate the index again. */
export async function writeMemory(dir: string, name: string, text: string, here?: string): Promise<void> {
  if (name === MEMORY_INDEX) throw new MemoryError(`${MEMORY_INDEX} is generated from the files' frontmatter: change the files instead`);
  const path = await memoryPath(dir, name);
  if (new TextEncoder().encode(text).length > MEMORY_FILE_MAX_BYTES) throw new MemoryError(`a memory file is at most ${MEMORY_FILE_MAX_BYTES / 1024} KB`, 413);
  await mkdir(dirname(path), { recursive: true });
  await writeFileAtomic(path, text);
  await refreshIndex(dir, here);
}

/** Delete a memory file, then generate the index again, so it does not point at nothing. The index is generated, not deleted. */
export async function deleteMemory(dir: string, name: string, here?: string): Promise<void> {
  if (name === MEMORY_INDEX) throw new MemoryError(`${MEMORY_INDEX} is generated from the files' frontmatter: delete a fact's file instead`);
  const path = await memoryPath(dir, name);
  if (!(await Bun.file(path).exists())) throw new MemoryError(`no memory file ${name}`, 404);
  await unlink(path);
  await refreshIndex(dir, here);
}
