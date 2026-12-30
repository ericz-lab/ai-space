import { chmod, lstat, mkdtemp, readdir, realpath, rm, rmdir, unlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, relative, resolve, sep } from "node:path";
import { personWords } from "../runtimes/tool-text.ts";
import { readRange } from "../worktrees/diff.ts";
import { git, gitError } from "../worktrees/git.ts";
import { type FilesNow, RAW_FILES, SNAPSHOT_REFS, branchOf, commitTree, headOf, leftOutIn, nestedRepos, snapshotTrailers, treeNow } from "./snapshots.ts";

/**
 * Putting a Develop session's files back as a snapshot has them (docs/develop.md#checkpoints-and-rewind).
 * The one rule: nothing is lost that cannot be brought back from the page. So before a single file
 * changes, the files as they are now are kept as a snapshot of their own, an **undo point**:
 *
 *   refs/space/develop/<session>/undo/<k>   k = 1, 2, … per session
 *     commit  tree   = the files just before the restore (tracked with their changes, untracked; not ignored)
 *             parent = HEAD then
 *             subject "space develop: session <s>, undo <k>", trailers Space-At-Ms, Space-Branch, Space-Trigger
 *
 * A restore then makes the files under the session's directory equal to the snapshot's tree: files
 * that differ are written as the tree has them (content and mode), files the tree lacks are removed,
 * files it has and the directory lacks are written back. What it never touches: ignored files, the
 * index (the person's staging), HEAD, branches, commits, the stash, anything outside the session's
 * directory, and an untracked file too large for a snapshot (snapshots.ts), whichever side it was left
 * out of: it stays as it is, and the plan names it. It is refused, with the reason, when the repository is in the middle of a merge, rebase,
 * cherry-pick or revert, when the index holds conflicts, when HEAD is on another branch than when the
 * snapshot was taken or the snapshot's commit is no longer under HEAD, when a submodule would change,
 * in a sparse checkout, and when an ignored file stands where a restored file must go.
 */

/** How many points a session keeps: the oldest undo points go first, then the oldest turns; the newest of each is never dropped. */
export const KEEP = { undo: 20, turns: 200 } as const;

export type PointKind = "turn" | "undo";

/** A turn snapshot or an undo point, as the routes answer it. */
export type RestorePoint = {
  kind: PointKind;
  n: number;
  /** `turn:3`, `undo:2`: how a route names it. */
  id: string;
  ref: string;
  commit: string;
  tree: string;
  /** HEAD when it was taken; null on a repository without a commit. */
  head: string | null;
  /** The branch HEAD named (`refs/heads/main`), null when detached, undefined when not recorded (a snapshot from before rewind existed). */
  branch?: string | null;
  runId: string | null;
  at: string;
  atMs: number;
  /** What made an undo point: `rewind to before turn 3`, `undo`, `restore turn:2`. */
  trigger: string | null;
  /** The untracked files too large to be in it, by their paths from the top. */
  leftOut: string[];
};

export class RewindError extends Error {
  constructor(
    readonly status: number,
    message: string,
    readonly reason: string,
  ) {
    super(message);
  }
}

const LONG_MS = 120_000;

const trailer = (body: string, key: string): string | undefined => new RegExp(`^${key}: (.*)$`, "m").exec(body)?.[1]?.trim();

/** Every turn snapshot and undo point of session `session` in `top`'s repository, oldest first within each kind. */
export async function listPoints(top: string, session: number): Promise<RestorePoint[]> {
  const base = `${SNAPSHOT_REFS}/${session}/`;
  const r = await git(top, ["for-each-ref", "--format=%(refname)%00%(objectname)%00%(tree)%00%(parent)%00%(creatordate:unix)%00%(contents:subject)%00%(contents:body)%00%01", base]);
  if (r.code !== 0 || !r.out) return [];
  const out: RestorePoint[] = [];
  for (const rec of r.out.split("\x01")) {
    const [ref = "", commit = "", tree = "", parent = "", unix = "", subject = "", body = ""] = rec.replace(/^\n/, "").split("\0");
    const rest = ref.slice(base.length);
    const m = /^(?:(undo)\/)?([1-9]\d*)$/.exec(rest);
    if (!m || !tree) continue;
    const kind: PointKind = m[1] ? "undo" : "turn";
    const n = Number(m[2]);
    const ms = Number(trailer(body, "Space-At-Ms"));
    const atMs = Number.isSafeInteger(ms) && ms > 0 ? ms : Number(unix) * 1000;
    const branchRaw = trailer(body, "Space-Branch");
    out.push({
      kind,
      n,
      id: `${kind}:${n}`,
      ref,
      commit,
      tree,
      head: parent.split(" ")[0] || null,
      ...(branchRaw !== undefined ? { branch: branchRaw === "(detached)" ? null : branchRaw } : {}),
      runId: / run (\S+)$/.exec(subject)?.[1] ?? null,
      at: new Date(atMs).toISOString(),
      atMs,
      trigger: trailer(body, "Space-Trigger") ?? null,
      leftOut: leftOutIn(body),
    });
  }
  return out.sort((a, b) => (a.kind === b.kind ? a.n - b.n : a.kind === "turn" ? -1 : 1));
}

/** A point by its id (`turn:3`, `undo:2`); 404 when the session has none such. */
export async function pointOf(top: string, session: number, id: string): Promise<RestorePoint> {
  const p = (await listPoints(top, session)).find((x) => x.id === id);
  if (!p) throw new RewindError(404, `this session has no restore point ${id}`, "no-point");
  return p;
}

// ------------------------------------------------------------------ is it safe

/** Why the repository's state makes a restore unsafe now, or null. */
export async function repoRefusal(top: string): Promise<{ reason: string; message: string } | null> {
  const names = ["MERGE_HEAD", "rebase-merge", "rebase-apply", "CHERRY_PICK_HEAD", "REVERT_HEAD"] as const;
  const r = await git(top, ["rev-parse", ...names.flatMap((n) => ["--git-path", n])]);
  if (r.code !== 0) return { reason: "git", message: `git could not read the repository: ${gitError(r)}` };
  const paths = r.out.split("\n");
  const what: Record<(typeof names)[number], string> = { MERGE_HEAD: "a merge", "rebase-merge": "a rebase", "rebase-apply": "a rebase (or git am)", CHERRY_PICK_HEAD: "a cherry-pick", REVERT_HEAD: "a revert" };
  for (const [i, name] of names.entries()) {
    if (await lstat(resolve(top, paths[i] ?? "")).then(() => true, () => false)) return { reason: "in-progress", message: `${what[name]} is in progress in this repository: finish or abort it first` };
  }
  const u = await git(top, ["--no-optional-locks", "ls-files", "--unmerged", "-z"]);
  if (u.out) return { reason: "conflicts", message: "the index holds merge conflicts: resolve them first" };
  const sparse = await git(top, ["config", "--bool", "core.sparseCheckout"]);
  if (sparse.out === "true") return { reason: "sparse", message: "this is a sparse checkout: files outside it cannot be put back safely" };
  return null;
}

/** Why HEAD now rules out going back to `p`, or null; and how many commits were made since it. */
export async function historyCheck(top: string, p: Pick<RestorePoint, "head" | "branch">): Promise<{ refusal: { reason: string; message: string } | null; commitsAfter: number }> {
  const [head, branch] = await Promise.all([headOf(top), branchOf(top)]);
  const short = (b: string | null) => (b ? b.replace(/^refs\/heads\//, "") : "a detached HEAD");
  if (p.branch !== undefined && p.branch !== branch) return { refusal: { reason: "branch-changed", message: `HEAD is on ${short(branch)}, not on ${short(p.branch)} as when this snapshot was taken: switch back to it first` }, commitsAfter: 0 };
  if (p.head) {
    if (!head) return { refusal: { reason: "history-moved", message: "the repository has no commit now, but had one when this snapshot was taken" }, commitsAfter: 0 };
    const anc = await git(top, ["merge-base", "--is-ancestor", p.head, head]);
    if (anc.code !== 0) return { refusal: { reason: "history-moved", message: "HEAD was moved back or rewritten since this snapshot (its commit is no longer under HEAD): nothing is guessed" }, commitsAfter: 0 };
  }
  if (!head) return { refusal: null, commitsAfter: 0 };
  const c = await git(top, ["rev-list", "--count", p.head ? `${p.head}..${head}` : head, "--"]);
  return { refusal: null, commitsAfter: Number(c.out) || 0 };
}

// ------------------------------------------------------------------ the plan

export type FileAction = "change" | "remove" | "restore";
export type PlannedFile = { path: string; action: FileAction; mode: string | null; oldMode: string | null; additions: number | null; deletions: number | null; binary: boolean };

export type Plan = {
  /** The repository's top and the session's directory under it (`` at the top, `/`-separated). */
  top: string;
  prefix: string;
  /** The files now as a tree, and the tree they are made equal to. */
  now: string;
  target: string;
  files: PlannedFile[];
  counts: Record<FileAction, number>;
  /** Paths the plan writes or removes that have changes staged in the index: they stay staged. */
  staged: string[];
  /** Untracked files too large for a snapshot, then or now: they stay as they are; `gone`: one that was there then and is not now. */
  leftOut: { path: string; gone: boolean }[];
  commitsAfter: number;
  /** Why it cannot be done; null when it can. */
  refusal: { reason: string; message: string } | null;
};

/** What a restore needs of the point it goes back to. */
type Target = Pick<RestorePoint, "tree" | "head" | "branch" | "leftOut">;

/** The session's directory as a pathspec under `top` (literal: no glob magic), or the whole tree. */
const spec = (prefix: string) => (prefix ? ["--", prefix] : ["--", "."]);

async function prefixOf(top: string, cwd: string): Promise<string> {
  const rel = relative(await realOr(top), await realOr(cwd));
  return rel.split(sep).join("/");
}
const realOr = (p: string): Promise<string> => realpath(p).catch(() => p);

type RawEntry = { oldMode: string; mode: string; status: string; path: string };

const GITLINK = "160000";

/**
 * `git diff-tree -r --no-renames -z` between two trees, under the prefix. A nested repository that is
 * there now and in one tree only is no difference: snapshots of before they were left out name its commit.
 */
async function rawDiff(top: string, from: string, to: string, prefix: string): Promise<RawEntry[]> {
  const r = await git(top, ["--literal-pathspecs", "-c", "core.quotePath=false", "diff-tree", "-r", "-z", "--no-renames", "--no-commit-id", from, to, ...spec(prefix)], LONG_MS);
  if (r.code !== 0) throw new RewindError(500, `git diff-tree failed: ${gitError(r)}`, "git");
  const t = r.out.split("\0");
  const out: RawEntry[] = [];
  for (let i = 0; i + 1 < t.length; i += 2) {
    const meta = (t[i] ?? "").replace(/^\n/, "");
    const m = /^:(\d{6}) (\d{6}) \S+ \S+ ([A-Z])/.exec(meta);
    if (!m) continue;
    out.push({ oldMode: m[1]!, mode: m[2]!, status: m[3]!, path: t[i + 1]! });
  }
  const link = (e: RawEntry) => (e.status === "A" && e.mode === GITLINK) || (e.status === "D" && e.oldMode === GITLINK);
  if (!out.some(link)) return out;
  const nested = new Set(await nestedRepos(top));
  return out.filter((e) => !link(e) || !nested.has(e.path));
}

/**
 * What restoring `target` would do to the session's files now, from the tree of the files now (taken
 * the same way a snapshot is) and the same diff the Changes panel reads (for the +/- counts).
 */
export async function plan(top: string, cwd: string, target: Target): Promise<Plan> {
  return planFrom(top, cwd, await treeNow(top), target);
}

async function planFrom(top: string, cwd: string, { tree: now, leftOut }: FilesNow, target: Target): Promise<Plan> {
  const prefix = await prefixOf(top, cwd);
  const large = new Set([...target.leftOut, ...leftOut]);
  // One in a single tree only (it grew over the limit, or shrank) is no file added or removed since.
  const raw = (await rawDiff(top, now, target.tree, prefix)).filter((e) => !large.has(e.path));
  const counts: Record<FileAction, number> = { change: 0, remove: 0, restore: 0 };
  const numbers = new Map<string, { additions: number | null; deletions: number | null; binary: boolean }>();
  if (raw.length) {
    const d = await readRange(top, [now, target.tree], { untracked: false, ...(prefix ? { only: [prefix] } : {}) }).catch(() => null);
    for (const f of d?.files ?? []) {
      numbers.set(f.path, { additions: f.additions, deletions: f.deletions, binary: f.binary });
      if (f.oldPath) numbers.set(f.oldPath, { additions: null, deletions: null, binary: f.binary });
    }
  }
  const files: PlannedFile[] = raw.map((e) => {
    const action: FileAction = e.status === "A" ? "restore" : e.status === "D" ? "remove" : "change";
    counts[action]++;
    const n = numbers.get(e.path);
    return { path: e.path, action, mode: e.status === "D" ? null : e.mode, oldMode: e.status === "A" ? null : e.oldMode, additions: n?.additions ?? null, deletions: n?.deletions ?? null, binary: n?.binary ?? false };
  });
  const [repo, history, staged] = await Promise.all([repoRefusal(top), historyCheck(top, target), stagedPaths(top, prefix)]);
  let refusal = repo ?? history.refusal;
  if (!refusal && raw.some((e) => e.mode === GITLINK || e.oldMode === GITLINK)) refusal = { reason: "submodule", message: "a submodule would change: put it back by hand (git submodule update)" };
  if (!refusal) refusal = await inTheWay(top, files);
  const touched = new Set(files.map((f) => f.path));
  const left = [...large].filter((p) => !prefix || p.startsWith(`${prefix}/`)).sort();
  const gone = await Promise.all(left.map(async (p) => !(await exists(join(top, ...p.split("/"))))));
  return { top, prefix, now, leftOut: left.map((path, i) => ({ path, gone: gone[i]! })), target: target.tree, files, counts, staged: staged.filter((p) => touched.has(p)), commitsAfter: history.commitsAfter, refusal };
}

/** Paths with changes staged in the person's index (against HEAD, or everything staged without a commit). */
async function stagedPaths(top: string, prefix: string): Promise<string[]> {
  const r = await git(top, ["--no-optional-locks", "--literal-pathspecs", "-c", "core.quotePath=false", "diff", "--cached", "--name-only", "--no-renames", "-z", ...spec(prefix)]);
  return r.code === 0 ? r.out.split("\0").filter(Boolean) : [];
}

const exists = (p: string) => lstat(p).then((s) => s, () => null);

/**
 * An ignored file (which no snapshot holds, so a restore must never delete it) standing where a file
 * of the target must go: a file where a folder must be, or a folder still holding ignored files where
 * a file must be.
 */
async function inTheWay(top: string, files: PlannedFile[]): Promise<{ reason: string; message: string } | null> {
  const removed = new Set(files.filter((f) => f.action === "remove").map((f) => f.path));
  for (const f of files) {
    if (f.action === "remove") continue;
    const parts = f.path.split("/");
    for (let i = 1; i < parts.length; i++) {
      const anc = parts.slice(0, i).join("/");
      const st = await exists(join(top, ...anc.split("/")));
      if (st && !st.isDirectory() && !removed.has(anc)) return { reason: "ignored-in-the-way", message: `${anc} is an ignored file where the snapshot has a folder: move it away first` };
      if (!st) break;
    }
    if (f.action !== "restore") continue;
    const st = await exists(join(top, ...parts));
    if (!st) continue;
    if (!st.isDirectory()) return { reason: "ignored-in-the-way", message: `${f.path} is an ignored file where the snapshot has a file: move it away first` };
    if (await holdsOther(top, f.path, removed)) return { reason: "ignored-in-the-way", message: `${f.path}/ holds ignored files where the snapshot has a file: move them away first` };
  }
  return null;
}

/** Whether a folder holds anything the restore does not remove (an ignored file, a link to a folder, an empty folder). */
async function holdsOther(top: string, rel: string, removed: Set<string>, nested = false): Promise<boolean> {
  const entries = await readdir(join(top, ...rel.split("/")), { withFileTypes: true });
  // An empty folder inside would stay (only folders emptied by the removal go).
  if (nested && !entries.length) return true;
  for (const e of entries) {
    const r = `${rel}/${e.name}`;
    if (e.isDirectory()) {
      if (await holdsOther(top, r, removed, true)) return true;
    } else if (!removed.has(r)) return true;
  }
  return false;
}

// ------------------------------------------------------------------ the undo point

/** Keep the files now as the session's next undo point; what triggered it goes in a trailer. */
export async function recordUndo(top: string, session: number, files: FilesNow, trigger: string, now = Date.now): Promise<RestorePoint> {
  const [head, branch, points] = await Promise.all([headOf(top), branchOf(top), listPoints(top, session)]);
  const k = Math.max(0, ...points.filter((p) => p.kind === "undo").map((p) => p.n)) + 1;
  const at = now();
  const ref = `${SNAPSHOT_REFS}/${session}/undo/${k}`;
  const { tree, leftOut } = files;
  const c = await commitTree(top, { tree, head, at, subject: `space develop: session ${session}, undo ${k}`, body: snapshotTrailers({ at, branch, leftOut }, { "Space-Trigger": trigger }) });
  if (c.code !== 0 || !c.out) throw new RewindError(500, `the undo point could not be written (nothing was changed): ${gitError(c)}`, "git");
  const u = await git(top, ["update-ref", "-m", "space develop undo point", ref, c.out, ""]);
  if (u.code !== 0) throw new RewindError(500, `the undo point could not be kept (nothing was changed): ${gitError(u)}`, "git");
  return { kind: "undo", n: k, id: `undo:${k}`, ref, commit: c.out, tree, head, branch, runId: null, at: new Date(at).toISOString(), atMs: at, trigger, leftOut };
}

// ------------------------------------------------------------------ the restore

export type Applied = {
  undo: RestorePoint;
  counts: Record<FileAction, number>;
  /** Whether the files under the directory now equal the target's tree; the paths that do not, when not. */
  exact: boolean;
  differ: string[];
};

/**
 * Do a plan: record the undo point, then remove, then write. The plan is made again here (what the
 * preview showed may be stale); `expect`, the preview's tree of the files then, refuses when the files
 * changed since. Throws a `RewindError` with nothing changed when refused.
 */
export async function restore(top: string, cwd: string, session: number, target: Target, trigger: string, opts: { expect?: string; now?: () => number } = {}): Promise<Applied & { plan: Plan }> {
  const now = await treeNow(top);
  const p = await planFrom(top, cwd, now, target);
  if (p.refusal) throw new RewindError(409, p.refusal.message, p.refusal.reason);
  if (opts.expect && opts.expect !== p.now) throw new RewindError(409, "the files changed since the preview: look at it again", "changed");
  const undo = await recordUndo(top, session, now, trigger, opts.now);
  try {
    await removeFiles(top, p.files.filter((f) => f.action === "remove").map((f) => f.path), p.prefix);
    await writeFiles(top, p.target, p.files.filter((f) => f.action !== "remove"));
  } catch (e) {
    throw new RewindError(500, `the restore stopped partway: ${(e as Error).message}. Undo point ${undo.id} holds every file as it was`, "partial");
  }
  const after = await treeNow(top);
  const large = new Set([...p.leftOut.map((f) => f.path), ...after.leftOut]);
  const differ = (await rawDiff(top, after.tree, p.target, p.prefix)).map((e) => e.path).filter((f) => !large.has(f));
  return { plan: p, undo, counts: p.counts, exact: differ.length === 0, differ };
}

/** Remove files (never a folder that still holds anything), then the folders that held only them. */
async function removeFiles(top: string, paths: string[], prefix: string): Promise<void> {
  const dirs = new Set<string>();
  for (const rel of paths) {
    const full = join(top, ...rel.split("/"));
    const st = await exists(full);
    if (!st) continue;
    if (st.isDirectory()) throw new Error(`${rel} became a folder`);
    await unlink(full);
    const parts = rel.split("/");
    for (let i = parts.length - 1; i > 0; i--) dirs.add(parts.slice(0, i).join("/"));
  }
  const root = prefix ? prefix.split("/").length : 0;
  // Deepest first; a folder that still holds something (an ignored file) stays.
  for (const d of [...dirs].sort((a, b) => b.split("/").length - a.split("/").length)) {
    if (d.split("/").length <= root) continue;
    await rmdir(join(top, ...d.split("/"))).catch(() => {});
  }
}

/**
 * Write files as `tree` has them (content, links, the executable bit), through a temporary index: the
 * person's is not opened. Git keeps only the executable bit, so a file that was there keeps its own
 * read and write bits (a 600 file stays 600) with the bit set or cleared; a file written anew gets the
 * umask's, as git's own checkout does.
 */
async function writeFiles(top: string, tree: string, planned: Pick<PlannedFile, "path" | "mode">[]): Promise<void> {
  if (!planned.length) return;
  const paths = planned.map((f) => f.path);
  const kept = new Map<string, number>();
  if (process.platform !== "win32") {
    for (const f of planned) {
      const st = await exists(join(top, ...f.path.split("/")));
      if (st?.isFile() && (f.mode === "100644" || f.mode === "100755")) kept.set(f.path, st.mode & 0o777);
    }
  }
  const dir = await mkdtemp(join(tmpdir(), "space-rewind-"));
  try {
    const env = { GIT_INDEX_FILE: join(dir, "index") };
    const rt = await git(top, [...RAW_FILES, "read-tree", tree], LONG_MS, env);
    if (rt.code !== 0) throw new Error(`git read-tree failed: ${gitError(rt)}`);
    // In chunks, under every system's command-line limit.
    let chunk: string[] = [];
    let size = 0;
    const flush = async () => {
      if (!chunk.length) return;
      const r = await git(top, [...RAW_FILES, "checkout-index", "--force", "--", ...chunk], LONG_MS, env);
      if (r.code !== 0) throw new Error(`git checkout-index failed: ${gitError(r)}`);
      chunk = [];
      size = 0;
    };
    for (const p of paths) {
      if (size + p.length > 6_000) await flush();
      chunk.push(p);
      size += p.length + 1;
    }
    await flush();
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
  for (const f of planned) {
    const old = kept.get(f.path);
    if (old === undefined) continue;
    const rw = old & 0o666;
    await chmod(join(top, ...f.path.split("/")), f.mode === "100755" ? rw | ((rw & 0o444) >> 2) : rw);
  }
}

// ------------------------------------------------------------------ housekeeping

/** Drop the oldest points beyond `KEEP`: undo points first, then turns; the newest of each kind stays. */
export async function prune(top: string, session: number, keep: { undo: number; turns: number } = KEEP): Promise<string[]> {
  const points = await listPoints(top, session);
  const drop: RestorePoint[] = [];
  for (const kind of ["undo", "turn"] as const) {
    const of = points.filter((p) => p.kind === kind).sort((a, b) => a.n - b.n);
    const max = Math.max(1, kind === "undo" ? keep.undo : keep.turns);
    drop.push(...of.slice(0, Math.max(0, of.length - max)));
  }
  for (const p of drop) await git(top, ["update-ref", "-d", p.ref, p.commit]);
  return drop.map((p) => p.id);
}

/** Every ref of the session (its session was deleted): the commits become unreachable and git's own gc collects them. */
export async function dropAll(top: string, session: number): Promise<number> {
  const points = await listPoints(top, session);
  for (const p of points) await git(top, ["update-ref", "-d", p.ref, p.commit]);
  return points.length;
}

// ------------------------------------------------------------------ the turns of a transcript

type Rec = Record<string, unknown>;
const rec = (v: unknown): Rec | undefined => (v && typeof v === "object" && !Array.isArray(v) ? (v as Rec) : undefined);

/** Whether a transcript line is a message the person wrote (the page starts a turn on it), as `develop-turns.ts` reads one. */
export function isPersonLine(raw: unknown): boolean {
  const ev = rec(raw);
  if (!ev || ev.type !== "user" || ev.isSidechain === true || ev.isMeta === true || ev.isCompactSummary === true || ev.isVisibleInTranscriptOnly === true) return false;
  const content = rec(ev.message)?.content;
  const person = (t: string) => !!personWords(t) && !/^\[Request interrupted by user/.test(t.trim());
  if (typeof content === "string") return person(content);
  if (!Array.isArray(content)) return false;
  const blocks = content.map(rec).filter((b): b is Rec => !!b);
  if (blocks.some((b) => b.type === "tool_result")) return false;
  const text = blocks.filter((b) => b.type === "text").map((b) => (typeof b.text === "string" ? b.text : "")).join("");
  return person(text) || (!/^\[Request interrupted by user/.test(text.trim()) && blocks.some((b) => b.type === "image"));
}

/**
 * Which turn snapshot belongs to which line of a transcript: snapshot k was taken just before its
 * turn's run started, so its turn is the first message of the person's written at or after it and
 * before snapshot k+1. Lines copied from another conversation (a fork's history) and turns from before
 * snapshots existed fall before every snapshot of this session and get none; a turn whose message the
 * runtime never wrote leaves its snapshot unplaced rather than taking the next turn's.
 */
export function snapshotsOfLines(lines: unknown[], snaps: (Pick<RestorePoint, "n" | "atMs"> & { /** No later than this (a run's end), when given. */ untilMs?: number })[]): Map<number, number> {
  const out = new Map<number, number>();
  const sorted = [...snaps].sort((a, b) => a.atMs - b.atMs);
  const times = lines.map((l) => {
    const ts = rec(l)?.timestamp;
    const t = typeof ts === "string" ? Date.parse(ts) : Number.NaN;
    return Number.isFinite(t) ? t : null;
  });
  for (const [k, s] of sorted.entries()) {
    const until = Math.min(sorted[k + 1]?.atMs ?? Number.POSITIVE_INFINITY, s.untilMs ?? Number.POSITIVE_INFINITY);
    const i = lines.findIndex((l, j) => times[j] !== null && times[j]! >= s.atMs && times[j]! < until && !out.has(j) && isPersonLine(l));
    if (i >= 0) out.set(i, s.n);
  }
  return out;
}
