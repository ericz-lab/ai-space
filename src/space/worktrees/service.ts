import { lstat, readdir, realpath } from "node:fs/promises";
import { basename, dirname, isAbsolute, join, resolve } from "node:path";
import { CHECKOUT_TIMEOUT_MS, FETCH_TIMEOUT_MS, type GitResult, git, gitError } from "./git.ts";
import type { PrView } from "./pr-service.ts";
import type { Worktree, WorktreeStore } from "./store.ts";

/**
 * The worktree service (docs/worktrees.md): makes a git worktree on a new branch for a piece of
 * work, records it with the topic and delegation it belongs to, tells how far it is from its base,
 * lists the ones that can go, and removes one when asked. Nothing is removed by itself.
 *
 * Git runs here, in the Server's process, for the person (the panel, the operator's token) and for
 * an agent's turn (`space worktree` with its run token) alike, so there is one implementation.
 */

/** Who a worktree belongs to: the topic and delegation of the turn that made it, and its agent. */
export type WorktreeBinding = { topicId: number | null; delegationId: number | null; agent: string | null };

export type AddInput = {
  /** An app's name (its `app-src/<app>/`) or the absolute path of a repository (any directory in it). */
  repo: string;
  /** The worktree's suffix and the branch's name; default: `topic-<id>`, `delegation-<id>` or `work-<seconds in base 36>`. */
  name?: string;
  /** What to branch from; default: the remote's default branch after a fetch, else the local default branch. */
  base?: string;
};

export type WorktreeStatus = {
  /** The directory is there. */
  exists: boolean;
  /** The branch's tip; null when the branch is gone. */
  head: string | null;
  /** Changed and untracked files in the tree (ignored files do not count). */
  dirty: number;
  /** Commits on the branch not on the base ref, and on the base ref not on the branch; null when either is gone. */
  ahead: number | null;
  behind: number | null;
  /** The branch has commits of its own and all of them are on the base ref now (a merge or a fast-forward; not a squash). */
  merged: boolean;
};

/** Why the sweep lists a worktree. */
export type SweepReason = "topic-archived" | "merged" | "missing";

/** A worktree as the routes answer it. */
export type WorktreeView = {
  id: number;
  repo: string;
  /** The repository's directory name, for a chip. */
  repoName: string;
  path: string;
  branch: string;
  baseRef: string;
  baseSha: string;
  topicId: number | null;
  delegationId: number | null;
  agent: string | null;
  createdAt: string;
  removedAt: string | null;
  /** Read from git for a worktree not removed. */
  status?: WorktreeStatus;
  /** With the sweep: why it can go. */
  sweep?: SweepReason[];
  /** Its branch's pull request, once looked up (pr-service.ts). */
  pr?: PrView;
};

export class WorktreeError extends Error {
  constructor(
    readonly status: number,
    message: string,
    readonly reason?: string,
  ) {
    super(message);
  }
}

export type WorktreeServiceOptions = {
  store: WorktreeStore;
  /** The workspace root: an app's repository is `<home>/app-src/<app>/`. */
  home: string;
  /** Whether a topic is archived; undefined for a topic that is not there. */
  topicArchived?: (topicId: number) => boolean | undefined;
  /** Who works in the worktree now, in words for a refusal ("delegation #5 (space/engineer)"), leaving out `by`, the turn that asks; undefined for nobody. */
  worker?: (w: Worktree, by: WorktreeBinding | null) => string | undefined;
  publish?: (name: string, data: Record<string, unknown>) => void;
  /** The pull request of a worktree's branch as last looked up (pr-service.ts). */
  pr?: (id: number) => PrView | undefined;
  log?: (line: string) => void;
  now?: () => number;
};

/** A name: the worktree's suffix and the branch. Lower case so the same name never makes two directories on a case-insensitive disk. */
const NAME_RE = /^[a-z0-9][a-z0-9._-]{0,47}$/;
const APP_RE = /^[a-z0-9][a-z0-9-]{0,63}$/;
const DIRTY_SHOWN = 5;
const COMMITS_SHOWN = 3;

/** What git leaves in a worktree's own git directory while an operation waits, and how it is called; `am` keeps `rebase-apply` too. */
const PAUSED = [["rebase-merge", "rebase"], ["rebase-apply", "rebase"], ["MERGE_HEAD", "merge"], ["CHERRY_PICK_HEAD", "cherry-pick"], ["REVERT_HEAD", "revert"], ["sequencer", "cherry-pick"]] as const;

export class WorktreeService {
  private readonly store: WorktreeStore;
  private readonly now: () => number;
  /** One add or remove at a time per repository: git's own locks would fail the second. */
  private readonly queues = new Map<string, Promise<unknown>>();

  constructor(private readonly opts: WorktreeServiceOptions) {
    this.store = opts.store;
    this.now = opts.now ?? Date.now;
  }

  get(id: number): Worktree | undefined {
    return this.store.get(id);
  }

  /** The records, newest first; removed ones only with `removed`. */
  list(filter: { topicId?: number; delegationId?: number; removed?: boolean } = {}): Worktree[] {
    return this.store.list(filter);
  }

  /** The view of a record, with its status read from git while it is not removed. */
  async view(w: Worktree, withStatus = true): Promise<WorktreeView> {
    const v: WorktreeView = {
      id: w.id,
      repo: w.repo,
      repoName: basename(w.repo),
      path: w.path,
      branch: w.branch,
      baseRef: w.baseRef,
      baseSha: w.baseSha,
      topicId: w.topicId,
      delegationId: w.delegationId,
      agent: w.agent,
      createdAt: new Date(w.createdAt).toISOString(),
      removedAt: w.removedAt === null ? null : new Date(w.removedAt).toISOString(),
    };
    if (withStatus && w.removedAt === null) v.status = await this.status(w);
    const pr = this.opts.pr?.(w.id);
    if (pr) v.pr = pr;
    return v;
  }

  /**
   * Make the worktree: resolve the repository's main checkout, fetch, resolve the base, choose the
   * name, `git worktree add --no-track -b <name> <path> <base sha>`, check git lists it, record it.
   * The path is `<main checkout>-<name>` beside the main checkout: `app-src/<app>-<name>/` for an app.
   */
  async add(input: AddInput, binding: WorktreeBinding): Promise<{ worktree: Worktree; fetched: boolean | null; warning?: string }> {
    const repo = await this.mainCheckout(input.repo);
    return this.serial(repo, async () => {
      const base = await this.resolveBase(repo, input.base?.trim() || undefined);
      const explicit = input.name?.trim();
      if (explicit !== undefined && !NAME_RE.test(explicit)) throw new WorktreeError(400, `${explicit} is not a usable name: 1 to 48 of a-z, 0-9, ".", "_", "-", starting with a letter or digit`, "bad-name");
      if (explicit !== undefined && /\.\.|\.lock$|\.$/.test(explicit)) throw new WorktreeError(400, `${explicit} is not a usable branch name`, "bad-name");
      const name = explicit ?? (await this.freeName(repo, defaultName(binding, this.now())));
      const path = `${repo}-${name}`;
      if (await exists(path)) throw new WorktreeError(409, `${path} already exists: choose another --name`, "path-taken");
      if (await this.branchExists(repo, name)) throw new WorktreeError(409, `the branch ${name} already exists in ${repo}: choose another --name`, "branch-taken");
      // A registration whose directory is gone would block the path: let git forget it first.
      await this.forget(repo, path);
      const r = await git(repo, ["worktree", "add", "--no-track", "-b", name, "--end-of-options", path, base.sha], CHECKOUT_TIMEOUT_MS);
      if (r.code !== 0) {
        const why = await this.addError(repo, path, r);
        await this.rollback(repo, path, name);
        throw new WorktreeError(500, why, "git");
      }
      if (!(await this.listed(repo, path))) {
        await this.rollback(repo, path, name);
        throw new WorktreeError(500, `git did not list ${path} as a worktree after creating it`, "git");
      }
      const worktree = this.store.create({ repo, path, branch: name, baseRef: base.ref, baseSha: base.sha, topicId: binding.topicId, delegationId: binding.delegationId, agent: binding.agent });
      this.opts.publish?.("worktree.created", { id: worktree.id, repo, path, branch: name, base: base.ref, baseSha: base.sha, ...(binding.topicId !== null ? { topic: binding.topicId } : {}), ...(binding.delegationId !== null ? { delegation: binding.delegationId } : {}), ...(binding.agent ? { agent: binding.agent } : {}) });
      return { worktree, fetched: base.fetched, ...(base.warning ? { warning: base.warning } : {}) };
    });
  }

  /**
   * Remove the worktree's directory and its registration; the branch stays (its commits, a pull
   * request). Without `force` a tree is refused while an agent works in it (other than the turn `by`
   * that asks), and when removing it would lose something: changed or
   * untracked files, commits no branch, tag or remote ref holds, a rebase or merge not finished. A
   * directory that is already gone is pruned and recorded as removed.
   */
  async remove(id: number, opts: { force?: boolean; by?: WorktreeBinding | null } = {}): Promise<Worktree> {
    const w = this.store.get(id);
    if (!w) throw new WorktreeError(404, `unknown worktree ${id}`);
    if (w.removedAt !== null) throw new WorktreeError(409, `worktree #${id} was already removed`, "removed");
    return this.serial(w.repo, async () => {
      if (await exists(w.path)) {
        if (!(await this.listed(w.repo, w.path))) throw new WorktreeError(409, `${w.path} is not a worktree of ${w.repo} any more; it was not removed`, "not-listed");
        // Git removes a tree with checked-out submodules only by force; what force would lose in them is checked here.
        let force = opts.force === true;
        if (!force) {
          const worker = this.opts.worker?.(w, opts.by ?? null);
          if (worker) throw new WorktreeError(409, `${worker} is working in worktree #${id}: wait for it to end or stop it, then remove the worktree`, "working");
          const dirty = await this.dirtyFiles(w.path);
          if (!dirty) throw new WorktreeError(409, `worktree #${id}: its changed files could not be read; remove it with --force only if nothing in it is needed`, "git");
          if (dirty.length) throw new WorktreeError(409, `worktree #${id} has ${dirty.length} changed or untracked file${dirty.length === 1 ? "" : "s"} (${dirty.slice(0, DIRTY_SHOWN).join(", ")}${dirty.length > DIRTY_SHOWN ? ", …" : ""}): commit them, or remove it with --force to lose them`, "dirty");
          await this.refuseLostCommits(w);
          const submodules = await this.submoduleDirs(w.path);
          await this.refuseLostInSubmodules(w, submodules);
          force = submodules.size > 0;
        }
        const r = await git(w.repo, ["worktree", "remove", ...(force ? ["--force"] : []), "--end-of-options", w.path], CHECKOUT_TIMEOUT_MS);
        if (r.code !== 0) throw new WorktreeError(409, `git worktree remove failed: ${gitError(r)}${r.timedOut ? "; some of its files may be gone already: remove it again with --force" : ""}`, "git");
      } else await this.forget(w.repo, w.path);
      const removed = this.store.markRemoved(id)!;
      this.opts.publish?.("worktree.removed", { id, repo: w.repo, path: w.path, branch: w.branch, ...(w.topicId !== null ? { topic: w.topicId } : {}), ...(w.delegationId !== null ? { delegation: w.delegationId } : {}), forced: opts.force === true });
      return removed;
    });
  }

  /**
   * Refuse a tree whose HEAD holds commits that nothing else does (made on a detached HEAD, or while
   * a rebase waits), or with an operation not finished: git deletes the worktree's HEAD, its reflog
   * and the operation's state with the directory, and "the branch stays" does not cover them.
   */
  private async refuseLostCommits(w: Worktree): Promise<void> {
    // Two lines a commit: `commit <sha>`, then the format's.
    const r = await git(w.path, ["rev-list", "--format=%h %s", "HEAD", "--not", "--branches", "--tags", "--remotes", "--"]);
    if (r.code !== 0) throw new WorktreeError(409, `worktree #${w.id}: its commits could not be checked (${gitError(r)}); remove it with --force only if nothing in it is needed`, "git");
    const lost = r.out.split("\n").filter((_, i) => i % 2 === 1);
    const paused = await this.pausedOperation(w.path);
    const between = paused ? `is in the middle of a ${paused}` : "";
    if (lost.length) {
      const many = lost.length > 1;
      throw new WorktreeError(409, `worktree #${w.id} ${between ? `${between} and ` : ""}has ${lost.length} commit${many ? "s" : ""} on no branch, tag or remote (${namedCommits(lost)}): ${paused ? `finish the ${paused} (git ${paused} --continue), or ` : ""}keep ${many ? "them" : "it"} with \`git branch NEW-NAME\` in ${w.path}, or remove the worktree with --force to lose ${many ? "them" : "it"}`, "unheld-commits");
    }
    if (paused) throw new WorktreeError(409, `worktree #${w.id} ${between}: finish it (git ${paused} --continue) or give it up (git ${paused} --abort) in ${w.path}, or remove the worktree with --force to lose what is left of it`, "in-progress");
  }

  /**
   * The git directories of the worktree's submodules, each with the name to call it by. A linked worktree
   * has its own copies, in its git directory's `modules/` (also of a submodule not checked out any more)
   * or as a `.git` directory in the submodule itself, and they are deleted with it.
   */
  private async submoduleDirs(path: string): Promise<Map<string, string>> {
    const unread = (r: GitResult) => new WorktreeError(409, `the submodules of ${path} could not be read (${gitError(r)}); remove it with --force only if nothing in it is needed`, "git");
    const own = await git(path, ["rev-parse", "--absolute-git-dir"]);
    if (own.code !== 0) throw unread(own);
    const out = new Map<string, string>();
    const walk = async (dir: string, name: string): Promise<void> => {
      for (const e of await readdir(dir, { withFileTypes: true }).catch(() => [])) {
        if (!e.isDirectory()) continue;
        const at = join(dir, e.name);
        const called = name ? `${name}/${e.name}` : e.name;
        // A submodule's name may have slashes: a directory without a HEAD is only on the way to one.
        if (await exists(join(at, "HEAD"))) {
          out.set(at, called);
          await walk(join(at, "modules"), called);
        } else await walk(at, called);
      }
    };
    await walk(join(own.out, "modules"), "");
    const index = await git(path, ["ls-files", "--stage", "-z"]);
    if (index.code !== 0) throw unread(index);
    for (const entry of index.out.split("\0")) {
      const sub = entry.startsWith("160000 ") ? entry.slice(entry.indexOf("\t") + 1) : "";
      if (sub && (await lstat(join(path, sub, ".git")).then((s) => s.isDirectory(), () => false))) out.set(join(path, sub, ".git"), sub);
    }
    return out;
  }

  /** Refuse a tree with a submodule that holds commits (a stash is one) no remote branch or tag of it does: its branches go with the tree. */
  private async refuseLostInSubmodules(w: Worktree, dirs: Map<string, string>): Promise<void> {
    for (const [dir, name] of dirs) {
      const r = await git(w.path, ["--git-dir", dir, "rev-list", "--format=%h %s", "--all", "--not", "--remotes", "--tags", "--"]);
      if (r.code !== 0) throw new WorktreeError(409, `worktree #${w.id}: the commits of its submodule ${name} could not be checked (${gitError(r)}); remove it with --force only if nothing in it is needed`, "git");
      const lost = r.out.split("\n").filter((_, i) => i % 2 === 1);
      if (!lost.length) continue;
      const many = lost.length > 1;
      throw new WorktreeError(409, `the submodule ${name} of worktree #${w.id} has ${lost.length} commit${many ? "s" : ""} that ${many ? "are" : "is"} on none of its remote branches or tags (${namedCommits(lost)}): push ${many ? "them" : "it"} from ${w.path}, or remove the worktree with --force to lose ${many ? "them" : "it"}`, "unheld-commits");
    }
  }

  /** The rebase, merge, cherry-pick or revert that waits in the worktree at `path`, by git's name for it. */
  private async pausedOperation(path: string): Promise<(typeof PAUSED)[number][1] | undefined> {
    const dir = await git(path, ["rev-parse", "--absolute-git-dir"]);
    if (dir.code !== 0) return undefined;
    for (const [file, name] of PAUSED) if (await exists(join(dir.out, file))) return name;
    return undefined;
  }

  /**
   * Make a worktree whose directory is gone again, at its path, on its branch (which removing it
   * kept): for a Develop session whose worktree was removed (docs/develop.md#usage-and-status). Refused
   * when the path is taken or the branch is gone.
   */
  async restore(id: number): Promise<Worktree> {
    const w = this.store.get(id);
    if (!w) throw new WorktreeError(404, `unknown worktree ${id}`);
    return this.serial(w.repo, async () => {
      if (await exists(w.path)) throw new WorktreeError(409, `${w.path} is there already`, "path-taken");
      if (!(await this.branchExists(w.repo, w.branch))) throw new WorktreeError(409, `the branch ${w.branch} is gone from ${w.repo}`, "no-branch");
      await this.forget(w.repo, w.path);
      const r = await git(w.repo, ["worktree", "add", "--end-of-options", w.path, w.branch], CHECKOUT_TIMEOUT_MS);
      if (r.code !== 0) throw new WorktreeError(500, await this.addError(w.repo, w.path, r), "git");
      return this.store.markRestored(id)!;
    });
  }

  /** How the worktree stands: there or not, its tip, dirty files, ahead and behind its base ref, merged. */
  async status(w: Pick<Worktree, "repo" | "path" | "branch" | "baseRef" | "baseSha">): Promise<WorktreeStatus> {
    const [present, headR] = await Promise.all([exists(w.path), git(w.repo, ["rev-parse", "--verify", "--quiet", `refs/heads/${w.branch}^{commit}`])]);
    const head = headR.code === 0 && headR.out ? headR.out : null;
    const dirty = present ? ((await this.dirtyFiles(w.path))?.length ?? 0) : 0;
    let ahead: number | null = null;
    let behind: number | null = null;
    let merged = false;
    if (head) {
      const counts = await git(w.repo, ["rev-list", "--left-right", "--count", `${w.baseRef}...${head}`, "--"]);
      const m = counts.code === 0 ? /^(\d+)\s+(\d+)$/.exec(counts.out) : null;
      if (m) {
        behind = Number(m[1]);
        ahead = Number(m[2]);
      }
      merged = head !== w.baseSha && ahead === 0;
    }
    return { exists: present, head, dirty, ahead, behind, merged };
  }

  /** The worktrees not removed that can go: their topic is archived, their branch is merged, or their directory is gone. Nothing is removed. */
  async sweep(): Promise<WorktreeView[]> {
    const out: WorktreeView[] = [];
    for (const w of this.store.list()) {
      const view = await this.view(w);
      const reasons: SweepReason[] = [];
      if (w.topicId !== null && this.opts.topicArchived?.(w.topicId) === true) reasons.push("topic-archived");
      // A squash merge leaves no commit of the branch on the base: the pull request's state tells it, as long as it holds the branch's last commit.
      if (view.status?.merged || prTookAll(view)) reasons.push("merged");
      if (view.status && !view.status.exists) reasons.push("missing");
      if (reasons.length) out.push({ ...view, sweep: reasons });
    }
    return out;
  }

  // ---------------------------------------------------------------- git

  /** The main checkout of the repository `raw` names: an app's name, or an absolute path in the repository or in one of its worktrees. */
  async mainCheckout(raw: string): Promise<string> {
    const s = raw.trim();
    if (!s) throw new WorktreeError(400, "name the repository: an app's name (its app-src/<app>/) or an absolute path", "bad-repo");
    if (s.startsWith("-")) throw new WorktreeError(400, `${s} is not a repository`, "bad-repo");
    let dir: string;
    if (isAbsolute(s)) dir = resolve(s);
    else if (APP_RE.test(s)) dir = join(this.opts.home, "app-src", s);
    else throw new WorktreeError(400, `${s} is neither an app's name nor an absolute path`, "bad-repo");
    if (!(await exists(dir))) throw new WorktreeError(404, APP_RE.test(s) && !isAbsolute(s) ? `${dir} is missing: clone the app's repo: there first` : `${dir} does not exist`, "no-repo");
    const bare = await git(dir, ["rev-parse", "--is-bare-repository"]);
    if (bare.code !== 0) throw new WorktreeError(400, `${dir} is not in a git repository`, "not-git");
    if (bare.out === "true") throw new WorktreeError(400, `${dir} is a bare repository: name its checkout`, "bare");
    const common = await git(dir, ["rev-parse", "--git-common-dir"]);
    if (common.code !== 0) throw new WorktreeError(400, `${dir}: ${gitError(common)}`, "not-git");
    const gitDir = resolve(dir, common.out);
    if (basename(gitDir) !== ".git") throw new WorktreeError(400, `${dir} keeps its repository at ${gitDir}, not in a .git directory of a checkout`, "layout");
    return dirname(gitDir);
  }

  /**
   * The base: `--base` as given (its remote fetched first when it is `<remote>/<branch>`), else the
   * remote's default branch after a fetch (`origin`, else the first remote), else the local `main`,
   * `master` or the main checkout's branch. A fetch that fails leaves the last fetched ref, with a warning.
   */
  private async resolveBase(repo: string, base?: string): Promise<{ ref: string; sha: string; fetched: boolean | null; warning?: string }> {
    if (base?.startsWith("-")) throw new WorktreeError(400, `${base} is not a ref`, "bad-base");
    const remotes = (await git(repo, ["remote"])).out.split("\n").map((l) => l.trim()).filter(Boolean);
    let ref = base;
    let fetched: boolean | null = null;
    let warning: string | undefined;
    const fetch = async (remote: string, branch?: string) => {
      const r = await git(repo, ["fetch", "--quiet", "--no-tags", "--no-write-fetch-head", "--no-auto-maintenance", "--end-of-options", remote, ...(branch ? [`+refs/heads/${branch}:refs/remotes/${remote}/${branch}`] : [])], FETCH_TIMEOUT_MS);
      fetched = r.code === 0;
      if (!fetched) warning = `git fetch ${remote} failed (${gitError(r)}); the branch starts from what was fetched last`;
    };
    if (ref) {
      const remote = remotes.find((x) => ref!.startsWith(`${x}/`) && ref!.length > x.length + 1);
      if (remote) await fetch(remote, ref.slice(remote.length + 1));
    } else {
      const remote = remotes.includes("origin") ? "origin" : remotes[0];
      if (remote) {
        await fetch(remote);
        const head = await git(repo, ["symbolic-ref", "--quiet", "--short", `refs/remotes/${remote}/HEAD`]);
        const candidates = [head.code === 0 ? head.out : "", `${remote}/main`, `${remote}/master`].filter(Boolean);
        for (const c of candidates) if (await this.resolves(repo, c)) { ref = c; break; }
      }
      if (!ref) {
        const current = await git(repo, ["symbolic-ref", "--quiet", "--short", "HEAD"]);
        for (const c of ["main", "master", current.code === 0 ? current.out : ""].filter(Boolean)) if (await this.resolves(repo, c)) { ref = c; break; }
      }
      if (!ref) throw new WorktreeError(400, `${repo} has no default branch to start from (no commit yet?): give --base`, "no-base");
    }
    const sha = await git(repo, ["rev-parse", "--verify", "--quiet", "--end-of-options", `${ref}^{commit}`]);
    if (sha.code !== 0 || !sha.out) throw new WorktreeError(400, `${ref} is not a commit in ${repo}`, "bad-base");
    return { ref: ref!, sha: sha.out, fetched, ...(warning ? { warning } : {}) };
  }

  private async resolves(repo: string, ref: string): Promise<boolean> {
    return (await git(repo, ["rev-parse", "--verify", "--quiet", "--end-of-options", `${ref}^{commit}`])).code === 0;
  }

  private async branchExists(repo: string, branch: string): Promise<boolean> {
    return (await git(repo, ["show-ref", "--verify", "--quiet", `refs/heads/${branch}`])).code === 0;
  }

  /** `base`, else `base-2`, `base-3`, … : the first whose directory and branch are both free. */
  private async freeName(repo: string, base: string): Promise<string> {
    for (let i = 1; i <= 50; i++) {
      const name = i === 1 ? base : `${base}-${i}`;
      if (!(await exists(`${repo}-${name}`)) && !(await this.branchExists(repo, name))) return name;
    }
    throw new WorktreeError(409, `no free name after ${base}-50: give --name`, "path-taken");
  }

  /** Whether git lists `path` as a worktree of `repo` other than the main checkout. */
  private async listed(repo: string, path: string): Promise<boolean> {
    const r = await git(repo, ["worktree", "list", "--porcelain", "-z"]);
    if (r.code !== 0) return false;
    const want = await realpath(path).catch(() => resolve(path));
    const paths = r.out.split("\0").filter((l) => l.startsWith("worktree ")).map((l) => l.slice("worktree ".length));
    for (const p of paths.slice(1)) if ((await realpath(p).catch(() => p)) === want) return true;
    return false;
  }

  /** Changed and untracked files, as `git status --porcelain` names them; undefined when git could not tell. A submodule counts whatever the repository's settings ignore in it. */
  private async dirtyFiles(path: string): Promise<string[] | undefined> {
    const r: GitResult = await git(path, ["status", "--porcelain=v1", "-z", "--untracked-files=normal", "--ignore-submodules=none"]);
    if (r.code !== 0) return undefined;
    const out: string[] = [];
    const parts = r.out.split("\0");
    for (let i = 0; i < parts.length; i++) {
      const p = parts[i]!;
      if (p.length < 4) continue;
      out.push(p.slice(3));
      // A rename or copy carries its old name as the next entry.
      if (p[0] === "R" || p[0] === "C") i++;
    }
    return out;
  }

  /** Why `git worktree add` failed. Its exit code is the post-checkout hook's once the tree is there, and then git itself has nothing to complain of. */
  private async addError(repo: string, path: string, r: GitResult): Promise<string> {
    const hook = !r.timedOut && !/^(fatal|error): /m.test(r.err) && (await this.listed(repo, path));
    if (!hook) return `git worktree add failed: ${gitError(r)}`;
    // A hook says what went wrong last, after what it did.
    const said = r.err.split("\n").map((l) => l.trim()).filter((l) => l && !/^Preparing worktree/.test(l)).pop();
    return `git worktree add failed: the repository's post-checkout hook ended with ${r.code}${said ? `: ${said.slice(0, 300)}` : ""}`;
  }

  /**
   * Drop the registration of the worktree at `path`, with its directory if there is one; nothing when
   * git has none. Not `git worktree prune`: that forgets every worktree of the repository whose
   * directory cannot be seen now, also one on a disk that is away, with its index and HEAD.
   */
  private async forget(repo: string, path: string): Promise<void> {
    await git(repo, ["worktree", "remove", "--force", "--end-of-options", path], CHECKOUT_TIMEOUT_MS);
  }

  /** Undo a half-made worktree: the directory and the branch this call made. */
  private async rollback(repo: string, path: string, branch: string): Promise<void> {
    // Twice: git keeps a worktree it was still making locked, when it was killed at the time limit.
    await git(repo, ["worktree", "remove", "--force", "--force", "--end-of-options", path], CHECKOUT_TIMEOUT_MS);
    await git(repo, ["branch", "-D", "--", branch]);
  }

  private serial<T>(repo: string, fn: () => Promise<T>): Promise<T> {
    const prev = this.queues.get(repo) ?? Promise.resolve();
    const next = prev.then(fn, fn);
    const settled = next.catch(() => {});
    this.queues.set(repo, settled);
    void settled.then(() => {
      if (this.queues.get(repo) === settled) this.queues.delete(repo);
    });
    return next;
  }
}

/** The pull request is merged with everything on the branch: no commit came after (OrdersWorktrees.tsx offers Remove by the same rule). */
const prTookAll = ({ pr, status }: WorktreeView): boolean => pr?.state === "merged" && !!pr.held && (!status?.head || status.head === pr.held);

/** The first of the commits a refusal is about, each `<short sha> <subject>`. */
const namedCommits = (lost: string[]): string => lost.slice(0, COMMITS_SHOWN).map((l) => l.trim().slice(0, 80)).join("; ") + (lost.length > COMMITS_SHOWN ? "; …" : "");

/** The name when none is given: the topic's, else the delegation's, else the time. */
function defaultName(b: WorktreeBinding, now: number): string {
  if (b.topicId !== null) return `topic-${b.topicId}`;
  if (b.delegationId !== null) return `delegation-${b.delegationId}`;
  // The instant in base 36: short, unique enough with the free-name suffix, and no time zone to get wrong.
  return `work-${Math.floor(now / 1000).toString(36)}`;
}

async function exists(path: string): Promise<boolean> {
  return lstat(path).then(() => true, () => false);
}
