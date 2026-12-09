import { cleanEnv } from "../deploy/deploy.ts";

/**
 * Git as the worktree service runs it: one process per call, never a shell, no prompt for a
 * password (a fetch that would ask fails instead), without the repository variables a hook may have
 * set, and with a time limit.
 */

export type GitResult = { code: number; out: string; err: string };

/** A fetch that would hang on a dead network gives up after this. */
export const FETCH_TIMEOUT_MS = 60_000;
const DEFAULT_TIMEOUT_MS = 30_000;

export async function git(cwd: string, args: string[], timeoutMs = DEFAULT_TIMEOUT_MS, extraEnv: Record<string, string> = {}): Promise<GitResult> {
  let proc;
  try {
    // `extraEnv` is for a caller that needs one variable of git's own on top (the Develop page's snapshot: GIT_INDEX_FILE).
    proc = Bun.spawn(["git", ...args], { cwd, stdin: "ignore", stdout: "pipe", stderr: "pipe", env: { ...cleanEnv(), GIT_TERMINAL_PROMPT: "0", GIT_ASKPASS: "", SSH_ASKPASS: "", GCM_INTERACTIVE: "never", GIT_SSH_COMMAND: process.env.GIT_SSH_COMMAND ?? "ssh -o BatchMode=yes", LC_ALL: "C", ...extraEnv } });
  } catch (e) {
    return { code: 127, out: "", err: `git could not start: ${(e as Error).message}` };
  }
  const timer = setTimeout(() => proc.kill(), timeoutMs);
  try {
    const [out, err, code] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited]);
    // Only the end is trimmed: `status --porcelain` starts a line with a space for an unstaged change.
    return { code, out: out.trimEnd(), err: err.trim() };
  } finally {
    clearTimeout(timer);
  }
}

/** The first line of git's complaint, for an error the caller shows. */
export const gitError = (r: GitResult): string => (r.err || r.out).split("\n").find((l) => l.trim())?.replace(/^(fatal|error): /, "") ?? `git exited with ${r.code}`;
