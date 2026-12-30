import { cleanEnv } from "../deploy/deploy.ts";
import { spawnCollect } from "../runtimes/process.ts";

/**
 * Git as the worktree service runs it: one process per call, never a shell, no prompt for a
 * password (a fetch that would ask fails instead), without the repository variables a hook may have
 * set, and with a time limit. The answer comes when git itself ends, not when what a hook left running
 * does, and the time limit ends the hook with git (runtimes/process.ts).
 */

/** `timedOut`: git was stopped at its time limit; `err` then begins with a line that says so. */
export type GitResult = { code: number; out: string; err: string; timedOut?: true };

/** A fetch that would hang on a dead network gives up after this. */
export const FETCH_TIMEOUT_MS = 60_000;
const DEFAULT_TIMEOUT_MS = 30_000;
/** How long git has at the limit to take away its lock files and what it had half made. */
const TERM_MS = 5_000;
/** The code of a git stopped at its limit, as `timeout` gives it. */
const TIMED_OUT = 124;

export async function git(cwd: string, args: string[], timeoutMs = DEFAULT_TIMEOUT_MS, extraEnv: Record<string, string> = {}): Promise<GitResult> {
  let r;
  try {
    // `extraEnv` is for a caller that needs one variable of git's own on top (the Develop page's snapshot: GIT_INDEX_FILE).
    r = await spawnCollect(["git", ...args], { cwd, timeoutMs, termMs: TERM_MS, env: { ...cleanEnv(), GIT_TERMINAL_PROMPT: "0", GIT_ASKPASS: "", SSH_ASKPASS: "", GCM_INTERACTIVE: "never", GIT_SSH_COMMAND: process.env.GIT_SSH_COMMAND ?? "ssh -o BatchMode=yes", LC_ALL: "C", ...extraEnv } });
  } catch (e) {
    return { code: 127, out: "", err: `git could not start: ${(e as Error).message}` };
  }
  // Only the end is trimmed: `status --porcelain` starts a line with a space for an unstaged change.
  const out = r.stdout.trimEnd();
  const err = r.stderr.trim();
  if (r.timedOut) return { code: TIMED_OUT, out, err: `it took longer than ${Math.round(timeoutMs / 1000)} s and was stopped\n${err}`.trim(), timedOut: true };
  return { code: r.code ?? 1, out, err };
}

/** The first line of git's complaint, for an error the caller shows. */
export const gitError = (r: GitResult): string => (r.err || r.out).split("\n").find((l) => l.trim())?.replace(/^(fatal|error): /, "") ?? `git exited with ${r.code}`;
