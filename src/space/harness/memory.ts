import { lstat, mkdir, readdir, rename } from "node:fs/promises";
import { readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { capIndex, INDEX_HEADER, INDEX_MAX_LINES, isMemoryName, MEMORY_INDEX, readIndex, refreshIndex } from "../agents/memory.ts";
import { projectRoot } from "./instructions.ts";
import { directoryName } from "./session.ts";

/**
 * What an agent knows from earlier conversations (docs/harness.md#files): `<home>/memory/<directory>/`, one file per
 * fact and MEMORY.md, the index. The files are the format of the Space's own agent memory (`agents/memory.ts`), and so
 * is the index: made from each file's frontmatter, so the model has one file to write and none to keep in step.
 */

/** The project whose memory a directory uses: its git root, for a worktree the checkout it belongs to. */
export function memoryProject(cwd: string): string {
  const root = projectRoot(cwd);
  try {
    // A worktree's `.git` is a file: `gitdir: <main checkout>/.git/worktrees/<name>`.
    const gitdir = /^gitdir:\s*(.+)$/m.exec(readFileSync(join(root, ".git"), "utf8"))?.[1]?.trim();
    const main = gitdir && /^(.*)[\\/]\.git[\\/]worktrees[\\/][^\\/]+$/.exec(resolve(root, gitdir))?.[1];
    return main || root;
  } catch {
    return root; // `.git` is a directory, or there is none
  }
}

export const memoryDir = (home: string, cwd: string): string => join(home, "memory", directoryName(memoryProject(cwd)));

/** What was written straight into MEMORY.md becomes a file of its own, before the index is made anew over it. */
async function keepHandWritten(dir: string): Promise<void> {
  const own = (await readIndex(dir))
    .split(/\r?\n/)
    .filter((l) => l !== INDEX_HEADER && !/^#+ /.test(l) && !/^\s*[-*] \[[^\]]*\]\([^)]*\.md\)/.test(l))
    .join("\n")
    .trim();
  if (!own) return;
  const notes = join(dir, "notes.md");
  const before = await Bun.file(notes).text().catch(() => "---\nname: Notes\ndescription: Facts once written into the index itself; read them when none of the others fits\n---\n");
  await Bun.write(notes, `${before.trimEnd()}\n\n${own}\n`);
}

/** The index takes only names of plain letters (`agents/memory.ts`): a fact saved as `用户的猫.md` would never be seen again, so it gets a name that counts. */
async function renameUnfit(dir: string): Promise<void> {
  const there = (path: string) => lstat(path).catch(() => null);
  for (const name of await readdir(dir)) {
    if (!/^[^.].*\.md$/i.test(name) || isMemoryName(name) || !(await there(join(dir, name)))?.isFile()) continue;
    const plain = name.slice(0, -3).normalize("NFKD").replace(/\p{M}/gu, "").replace(/[^\w.-]+/g, "-").replace(/\.{2,}/g, ".").replace(/^[^A-Za-z0-9]+|[-.]+$/g, "").slice(0, 80);
    const base = !plain || plain.toUpperCase() === "MEMORY" ? "fact" : plain; // never the index itself
    let to = join(dir, `${base}.md`);
    for (let n = 2; await there(to); n++) to = join(dir, `${base}-${n}.md`);
    await rename(join(dir, name), to).catch(() => {}); // another conversation was faster
  }
}

/** Makes the project's memory directory and its index; `text` is the section of the system prompt. The agent must be allowed to write in `dir`. */
export async function mountMemory(opts: { home: string; cwd: string }): Promise<{ dir: string; text: string }> {
  const dir = memoryDir(opts.home, opts.cwd);
  await mkdir(dir, { recursive: true });
  await keepHandWritten(dir);
  await renameUnfit(dir);
  return { dir, text: memoryText(dir, await refreshIndex(dir)) };
}

export function memoryText(dir: string, index: string): string {
  const shown = capIndex(index);
  return [
    "# Memory",
    `You keep facts between conversations in files under ${dir}. They are about this project and this person. The index below is what you know so far; read a fact's file when it matters to the request.`,
    "",
    `- To save a fact, write one file with Write: ${join(dir, "<short-name>.md")}. The name has only a-z, 0-9 and -, in every language. One fact per file, in this form:`,
    "  ---",
    "  name: <short title>",
    "  description: <one line that says what it is about and when it matters>",
    "  ---",
    "  <the fact; for a wish or a correction also why, and when it applies>",
    `- Never write ${MEMORY_INDEX}: it is made from those files.`,
    "- Save at once when the person asks you to remember something, or corrects how you work. Save also what they tell you about themselves, their setup and their plans that a later conversation needs.",
    "- Do not save what the code, git or the instructions already say, nor the progress of this task.",
    "- Never save a secret: no password, token, key or account number, also when asked. Say that you did not.",
    "- Look in the index first. If a file covers the subject, change that file. If a fact turns out wrong, correct or delete its file.",
    "- A memory was true when it was written. Check it against the files before you act on it.",
    "",
    "Index:",
    shown.lines ? shown.text : "(empty: nothing saved yet)",
    ...(shown.truncated ? [`(Cut here: the index has ${shown.lines} lines and ${INDEX_MAX_LINES} at most are shown. Read ${join(dir, MEMORY_INDEX)} for the rest.)`] : []),
  ].join("\n");
}
