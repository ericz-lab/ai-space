import { killWindowsTree } from "../runtimes/process.ts";
import { type Job, jobOf } from "./windows.ts";

/**
 * A program and everything it starts, as one: a process group on POSIX (the program is spawned `detached`), a job
 * object on Windows. It outlives the program itself: `server &` is still in it when its shell has ended.
 */

const WINDOWS = process.platform === "win32";
/** Windows: the jobs of groups, by the id of their first process. */
const jobs = new Map<number, Job>();

/** For `Bun.spawn`: what makes the new process the first of a group. Call `begin` with its id at once. */
export const OWN_GROUP = { detached: !WINDOWS, windowsHide: true } as const;

export function beginGroup(pid: number): void {
  const job = WINDOWS ? jobOf(pid) : null;
  if (job) jobs.set(pid, job);
}

/** Sends the signal to all of the group, or with 0 only asks; says whether anything of it runs. Windows knows one signal: the end. */
export function signalGroup(pid: number, signal: NodeJS.Signals | 0): boolean {
  if (!WINDOWS) {
    try {
      process.kill(-pid, signal);
      return true;
    } catch {
      // ESRCH: nothing left. EPERM on macOS: only processes that have ended and wait for their parent.
      return false;
    }
  }
  const job = jobs.get(pid);
  if (!job) {
    try {
      process.kill(pid, 0);
    } catch {
      return false;
    }
    if (signal) killWindowsTree(pid);
    return true;
  }
  const running = job.running();
  if (running && signal) job.end();
  if (!running) {
    job.close();
    jobs.delete(pid);
  }
  return running;
}
