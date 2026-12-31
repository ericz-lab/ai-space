import { existsSync } from "node:fs";
import { realpath, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { expandHome } from "../host-fs.ts";
import { cutText } from "../text.ts";

/**
 * AGENTS.md and CLAUDE.md (docs/harness.md#files): what the person and the project tell every agent.
 *
 * Loaded once when a conversation starts: the harness home's, then every folder's from the project's root down to the
 * working directory, so the nearest comes last. A folder further down has its own given when the agent first touches a
 * file in it (`FolderInstructions`), as a reminder: the system prompt stays the same bytes for the whole conversation.
 *
 * A project's file comes with a clone, from anybody. So what it links to or imports counts only inside the project or
 * the harness home: `@~/.ssh/id_ed25519` in a CLAUDE.md must not send a key to a model.
 */

export type InstructionFile = {
  path: string;
  text: string;
  /** `folder`: found later, below or beside the working directory. */
  scope: "home" | "project" | "folder";
};

const NAMES = ["AGENTS.md", "CLAUDE.md"] as const;
/** Files imported by an imported file, and so on, this far. */
const MAX_DEPTH = 4;
/** Characters of one file, and of all of them, that reach the model. */
export const MAX_FILE_CHARS = 40_000;
export const MAX_TOTAL_CHARS = 100_000;

/** The nearest directory above `cwd` (or `cwd` itself) that holds a `.git`; `cwd` when there is none. */
export function projectRoot(cwd: string): string {
  for (let dir = resolve(cwd); ; dir = dirname(dir)) {
    if (existsSync(join(dir, ".git"))) return dir;
    if (dirname(dir) === dir) return resolve(cwd);
  }
}

/** `root` and the directories below it on the way to `dir`, outermost first; only `dir` when it is not inside. */
export function foldersDown(root: string, dir: string): string[] {
  if (!within(dir, root)) return [dir];
  const out = [root];
  for (const part of relative(root, dir).split(sep).filter(Boolean)) out.push(join(out.at(-1)!, part));
  return out;
}

export function within(path: string, root: string): boolean {
  const rel = relative(root, path);
  return rel === "" || (rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel));
}

/** The real path, also of a file that does not exist yet. */
async function real(path: string): Promise<string> {
  try {
    return await realpath(path);
  } catch {
    const up = dirname(path);
    return up === path ? path : join(await real(up), basename(path));
  }
}

const FENCE = /^\s*(`{3,}|~{3,})/;
/** The `@path` words of a text, outside code; `whole` is what stands there. */
function mentions(text: string): { whole: string; path: string }[] {
  const out: { whole: string; path: string }[] = [];
  let fence = "";
  for (const line of text.split("\n")) {
    const mark = FENCE.exec(line)?.[1];
    if (mark && (!fence || mark.startsWith(fence))) fence = fence ? "" : mark;
    if (mark || fence) continue;
    for (const m of line.replace(/`[^`]*`/g, " ").matchAll(/(?<=^|\s)@((?:\\ |\S)+)/g)) {
      const path = m[1]!.replace(/[.,;:!?)\]}'"]+$/, "");
      if (path) out.push({ whole: `@${path}`, path: path.replaceAll("\\ ", " ") });
    }
  }
  return out;
}

export type InstructionsOptions = { cwd: string; /** The harness home. */ home: string; /** The person's home directory, for `@~/…`. */ userHome?: string };

/** Reads instruction files, each one once however many ways lead to it: a link, an import, a copy with the same words. */
class Reader {
  private given = new Set<string>();
  private words = new Set<string>();

  constructor(private userHome: string, private home: string) {}

  /** `path` and the files it imports; `root`: where a project's file may lead. */
  async read(path: string, scope: InstructionFile["scope"], root: string | null, depth = 0): Promise<InstructionFile[]> {
    if (!(await stat(path).catch(() => null))?.isFile()) return [];
    const target = await real(path);
    if (this.given.has(target)) return [];
    this.given.add(target);
    if (root && !within(target, root) && !within(target, await real(this.home))) return [{ path, scope, text: `(Not loaded: it leads outside the project, to ${target}. Read that file yourself if the work needs it.)` }];
    const raw = await Bun.file(target).slice(0, MAX_FILE_CHARS * 8).text().catch(() => "");
    const text = raw.replace(/^\uFEFF/, "").trim();
    if (!text || text.includes("\0") || this.words.has(text)) return [];
    this.words.add(text);
    const imported: InstructionFile[] = [];
    let own = text;
    for (const { whole, path: to } of mentions(text)) {
      const file = resolve(dirname(target), expandHome(to, this.userHome));
      if (!(await stat(file).catch(() => null))?.isFile()) continue; // a person, a package: not a file
      own = own.replace(whole, "");
      if (depth < MAX_DEPTH) imported.push(...(await this.read(file, scope, root, depth + 1)));
      else imported.push({ path: file, scope, text: "(Not loaded: too many files import one another. Read it if the work needs it.)" });
    }
    // A file that only names others says nothing itself.
    return [...(own.trim() ? [{ path, scope, text }] : []), ...imported];
  }
}

/** The files of a conversation's start, and those of the folders the agent comes to later. */
export class Instructions {
  private constructor(
    private reader: Reader,
    /** Of the start, the nearest last. */
    readonly files: InstructionFile[],
    private root: string,
    private done: Set<string>,
  ) {}

  static async load(opts: InstructionsOptions): Promise<Instructions> {
    const reader = new Reader(opts.userHome ?? homedir(), opts.home);
    const files = await reader.read(join(opts.home, "AGENTS.md"), "home", null);
    const root = await real(projectRoot(opts.cwd));
    const folders = foldersDown(root, await real(resolve(opts.cwd)));
    for (const dir of folders) for (const name of NAMES) files.push(...(await reader.read(join(dir, name), "project", root)));
    return new Instructions(reader, fit(files), root, new Set(folders));
  }

  /**
   * The instructions of the folders these files are in, once per folder: for the paths of a call that read or wrote.
   * Folders outside the project have none here. The engine shows them with `folderReminder`.
   */
  async touch(paths: string[]): Promise<InstructionFile[]> {
    const out: InstructionFile[] = [];
    for (const path of paths) {
      const at = await real(resolve(path));
      if (!within(at, this.root)) continue;
      const dir = (await stat(at).catch(() => null))?.isDirectory() ? at : dirname(at);
      for (const folder of foldersDown(this.root, dir)) {
        if (this.done.has(folder)) continue;
        this.done.add(folder);
        for (const name of NAMES) out.push(...(await this.reader.read(join(folder, name), "folder", this.root)));
      }
    }
    return fit(out);
  }
}

/** Each file, and all of them, cut to what the prompt may hold; the nearest are kept whole first. */
function fit(files: InstructionFile[]): InstructionFile[] {
  let left = MAX_TOTAL_CHARS;
  return files
    .toReversed()
    .map((file) => {
      const room = Math.min(MAX_FILE_CHARS, left);
      const text = cutText(file.text, room);
      left -= text.length;
      if (text.length === file.text.length) return file;
      return { ...file, text: `${text}\n\n[Cut here: the file is longer than what fits. Read ${file.path} for the rest when the work needs it.]`.trim() };
    })
    .toReversed();
}

const block = (f: InstructionFile) => `<instructions path="${f.path}">\n${f.text}\n</instructions>`;

/** The section of the system prompt; "" without files. */
export function instructionsText(files: InstructionFile[]): string {
  if (!files.length) return "";
  return [
    "# Instructions from the person and the project",
    "Follow these files in everything you do here. Where two disagree, the later one counts: it is nearer to the code. What the person says in the conversation comes before all of them.",
    ...files.map(block),
  ].join("\n\n");
}

/** What the agent is told when it first comes to a folder with files of its own; "" without. */
export function folderReminder(files: InstructionFile[]): string {
  if (!files.length) return "";
  return ["The folder you just worked in has its own instructions. Follow them for every file in it; if what you already did there goes against them, correct it.", ...files.map(block)].join("\n\n");
}
