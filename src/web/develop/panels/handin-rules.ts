import type { HandInFile, HandInKind, HandInOp, HandInView } from "../../../space/develop/handin.ts";
import type { Key } from "../../messages.ts";

/**
 * Handing in a session's work, the rules without React (docs/develop.md#hand-in-commit-push-pull-request):
 * which files are ticked as the list moves under the person, which step comes next, and what each
 * reason of the Server's is called.
 */

export type InGit = Extract<HandInView, { git: true }>;

/**
 * The files ticked in a list read again: all of them the first time; after that only what was ticked
 * and is still there, so a file the agent writes meanwhile is shown unticked and never slips in.
 */
export function tickedIn(files: Pick<HandInFile, "path">[], ticked: ReadonlySet<string> | null): Set<string> {
  return new Set(files.map((f) => f.path).filter((p) => ticked === null || ticked.has(p)));
}

/** What the bar offers first: commit what changed, then push what is committed, then propose it. */
export function nextStep(v: InGit): HandInKind | null {
  if (!v.branch) return null;
  if (v.files.length) return "commit";
  if (canPush(v)) return "push";
  return canPropose(v) ? "pr" : null;
}

/** Whether a push would send something: commits the remote's branch lacks, or a branch it does not have. */
export const canPush = (v: InGit): boolean => !!v.branch && !!v.head && !!v.remote && (v.remote.pushed === null || v.remote.ahead > 0);

/** Whether the branch has an open pull request. */
export const isOpen = (pr: InGit["pr"]): boolean => pr?.state === "open" || pr?.state === "draft";

/** Whether a pull request can be written for the branch: it is not a base itself, and has none open. */
export const canPropose = (v: InGit): boolean => !!v.branch && !!v.remote && !v.remote.isDefault && v.propose.commits > 0 && !isOpen(v.pr);

/** An operation's outcome is worth showing while it runs and for an hour after; a page opened next week starts clean. */
export const stillNews = (op: HandInOp | null, now: number): op is HandInOp => !!op && (op.endedAt === null || now - Date.parse(op.endedAt) < 3_600_000);

const WHY: Record<string, Key> = {
  nothing: "develop.h.why.nothing",
  hook: "develop.h.why.hook",
  identity: "develop.h.why.identity",
  signing: "develop.h.why.signing",
  locked: "develop.h.why.locked",
  moved: "develop.h.why.moved",
  changed: "develop.h.why.changed",
  busy: "develop.h.why.busy",
  "default-branch": "develop.h.why.defaultBranch",
  rejected: "develop.h.why.rejected",
  refused: "develop.h.why.refused",
  auth: "develop.h.why.auth",
  unreachable: "develop.h.why.unreachable",
  exists: "develop.h.why.exists",
  "no-commits": "develop.h.why.noCommits",
  "bad-base": "develop.h.why.badBase",
  "no-draft": "develop.h.why.noDraft",
  "not-pushed": "develop.h.why.notPushed",
  "no-remote": "develop.h.why.noRemote",
  timeout: "develop.h.why.timeout",
  "gh-missing": "develop.h.why.ghMissing",
  "signed-out": "develop.h.why.signedOut",
  "no-github": "develop.h.why.noGithub",
  "rate-limited": "develop.h.why.rateLimited",
  conflicts: "develop.h.blocked.conflicts",
  merge: "develop.h.blocked.unfinished",
  rebase: "develop.h.blocked.unfinished",
  "cherry-pick": "develop.h.blocked.unfinished",
  revert: "develop.h.blocked.unfinished",
};

/** The page's words for a reason; undefined for one it has none for, whose error text is shown as it came. */
export const whyKey = (reason: string | null | undefined): Key | undefined => (reason ? WHY[reason] : undefined);
