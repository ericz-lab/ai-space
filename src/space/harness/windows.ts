import { dlopen, FFIType } from "bun:ffi";

/**
 * What Windows has in place of process groups and start times: a job object holds a process and everything it
 * starts, says whether any of them still runs, and ends them all, also when this process dies. Only called there.
 */

const PROCESS_TERMINATE = 0x1;
const PROCESS_SET_QUOTA = 0x100;
const PROCESS_QUERY_LIMITED = 0x1000;
const LIMITS = 9; // JobObjectExtendedLimitInformation
const ACCOUNTING = 1; // JobObjectBasicAccountingInformation
const KILL_ON_JOB_CLOSE = 0x2000;

const open = () =>
  dlopen("kernel32.dll", {
    OpenProcess: { args: [FFIType.u32, FFIType.i32, FFIType.u32], returns: FFIType.i64 },
    GetProcessTimes: { args: [FFIType.i64, FFIType.ptr, FFIType.ptr, FFIType.ptr, FFIType.ptr], returns: FFIType.i32 },
    CreateJobObjectW: { args: [FFIType.ptr, FFIType.ptr], returns: FFIType.i64 },
    SetInformationJobObject: { args: [FFIType.i64, FFIType.i32, FFIType.ptr, FFIType.u32], returns: FFIType.i32 },
    QueryInformationJobObject: { args: [FFIType.i64, FFIType.i32, FFIType.ptr, FFIType.u32, FFIType.ptr], returns: FFIType.i32 },
    AssignProcessToJobObject: { args: [FFIType.i64, FFIType.i64], returns: FFIType.i32 },
    TerminateJobObject: { args: [FFIType.i64, FFIType.u32], returns: FFIType.i32 },
    CloseHandle: { args: [FFIType.i64], returns: FFIType.i32 },
  }).symbols;
let library: ReturnType<typeof open> | undefined;
const kernel = () => (library ??= open());

/** When the process `pid` started, in the system's own ticks; null when it has ended or is not ours to ask about. */
export function birthOf(pid: number): string | null {
  const k = kernel();
  const handle = BigInt(k.OpenProcess(PROCESS_QUERY_LIMITED, 0, pid));
  if (!handle) return null;
  try {
    const [start, end, inKernel, inUser] = [new BigUint64Array(1), new BigUint64Array(1), new BigUint64Array(1), new BigUint64Array(1)];
    // Somebody's open handle keeps the id of a process that has ended.
    return k.GetProcessTimes(handle, start, end, inKernel, inUser) && end[0] === 0n ? String(start[0]) : null;
  } finally {
    k.CloseHandle(handle);
  }
}

export type Job = { /** Whether anything in it still runs. */ running(): boolean; end(): void; /** Gives the job back; what still runs in it ends. */ close(): void };

/** A job with the process `pid`, just started, and all that it will start. Null when the system refuses one. */
export function jobOf(pid: number): Job | null {
  const k = kernel();
  const job = BigInt(k.CreateJobObjectW(null, null));
  if (!job) return null;
  const limits = new Uint8Array(144);
  new DataView(limits.buffer).setUint32(16, KILL_ON_JOB_CLOSE, true);
  const handle = BigInt(k.OpenProcess(PROCESS_TERMINATE | PROCESS_SET_QUOTA, 0, pid));
  const taken = handle && k.SetInformationJobObject(job, LIMITS, limits, limits.length) && k.AssignProcessToJobObject(job, handle);
  if (handle) k.CloseHandle(handle);
  if (!taken) {
    k.CloseHandle(job);
    return null;
  }
  let closed = false;
  return {
    running() {
      if (closed) return false;
      const sums = new Uint8Array(48);
      return k.QueryInformationJobObject(job, ACCOUNTING, sums, sums.length, null) !== 0 && new DataView(sums.buffer).getUint32(40, true) > 0;
    },
    end: () => void (closed || k.TerminateJobObject(job, 1)),
    close() {
      if (!closed) k.CloseHandle(job);
      closed = true;
    },
  };
}
