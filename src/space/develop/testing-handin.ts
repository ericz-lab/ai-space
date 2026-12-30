import { afterAll, beforeAll, setDefaultTimeout } from "bun:test";
import { chmod, mkdir, mkdtemp, realpath, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { removeTemp } from "../testing.ts";
import type { GhRunner } from "../worktrees/pr.ts";
import { HandInService, type HandInOp, type HandInOptions, type HandInView } from "./handin.ts";
import { DevelopError } from "./service.ts";

/**
 * What the tests of handing in work share (handin.test.ts, handin-remote.test.ts): real git
 * repositories in a temporary folder, with a bare one as the remote, and the page's way of asking.
 */

export const windows = process.platform === "win32";

export async function sh(cwd: string, ...args: string[]): Promise<string> {
  const proc = Bun.spawn(["git", "-c", "init.defaultBranch=main", "-c", "commit.gpgsign=false", ...args], { cwd, stdout: "pipe", stderr: "pipe", env: { ...process.env, GIT_DIR: undefined, GIT_WORK_TREE: undefined, GIT_INDEX_FILE: undefined } });
  const [out, err, code] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited]);
  if (code !== 0) throw new Error(`git ${args.join(" ")}: ${err}`);
  return out.trimEnd();
}

export let root = "";
/** Call once in a test file: its temporary folder. */
export function tempRoot(): void {
  setDefaultTimeout(30_000);
  beforeAll(async () => {
    root = await realpath(await mkdtemp(join(tmpdir(), "space-develop-handin-")));
  });
  afterAll(() => removeTemp(root));
}

/** A repository with one commit on main. */
export async function repo(name: string): Promise<string> {
  const dir = join(root, name);
  await mkdir(dir, { recursive: true });
  await sh(dir, "init", "-q");
  await sh(dir, "config", "user.name", "Person");
  await sh(dir, "config", "user.email", "person@example.com");
  await writeFile(join(dir, "a.txt"), "one\n");
  await writeFile(join(dir, "b.txt"), "one\n");
  await sh(dir, "add", "-A");
  await sh(dir, "commit", "-q", "-m", "first");
  return dir;
}

/** The same with a bare remote that has main, on the branch `work`. */
export async function cloned(name: string): Promise<{ dir: string; bare: string }> {
  const dir = await repo(name);
  const bare = join(root, `${name}.git`);
  await sh(root, "init", "-q", "--bare", bare);
  await sh(dir, "remote", "add", "origin", bare);
  await sh(dir, "push", "-q", "origin", "main");
  await sh(dir, "checkout", "-q", "-b", "work");
  return { dir, bare };
}

export async function hook(dir: string, name: string, script: string): Promise<void> {
  await writeFile(join(dir, ".git", "hooks", name), `#!/bin/sh\n${script}\n`);
  await chmod(join(dir, ".git", "hooks", name), 0o755);
}

export const noGh: GhRunner = async () => ({ code: 127, out: "", err: "gh could not start: ENOENT" });

export function service(cwd: string, o: Partial<HandInOptions> = {}): HandInService {
  return new HandInService({
    target: (id) => {
      if (id !== 1) throw new DevelopError(404, `no develop session #${id}`);
      return { id, cwd, worktree: undefined, session: { title: "Tidy the letters" } };
    },
    pr: { known: () => null, refresh: async () => {} },
    gh: noGh,
    ...o,
  });
}

export type InGit = Extract<HandInView, { git: true }>;
export async function look(s: HandInService): Promise<InGit> {
  const v = await s.view(1);
  if (!v.git) throw new Error("not a repository");
  return v;
}
/** Commit these files (all listed ones when absent) as the page does: from the list just read. */
export async function commit(s: HandInService, message: string, paths?: string[]): Promise<HandInOp> {
  const v = await look(s);
  return s.commit(1, { branch: v.branch!, head: v.head, message, files: v.files.filter((f) => !paths || paths.includes(f.path)) });
}
export async function push(s: HandInService, toDefault = false): Promise<HandInOp> {
  const v = await look(s);
  return s.push(1, { branch: v.branch!, head: v.head, toDefault });
}
