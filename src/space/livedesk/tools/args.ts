/**
 * Reading a tool call's arguments (docs/livedesk.md#tools). They come from the model, so each is
 * checked; a wrong one becomes an error result the model can correct, never a thrown crash.
 */

/** An argument of the wrong shape; the tool returns its message to the model. */
export class ArgError extends Error {}

export function str(args: Record<string, unknown>, key: string, max = 20_000): string {
  const v = args[key];
  if (typeof v !== "string" || v.trim() === "") throw new ArgError(`"${key}" must be a non-empty string`);
  if (v.length > max) throw new ArgError(`"${key}" is longer than ${max} characters`);
  return v;
}

export function optStr(args: Record<string, unknown>, key: string, max = 20_000): string | undefined {
  const v = args[key];
  if (v === undefined || v === null || v === "") return undefined;
  return str(args, key, max);
}

/** A number on the 0 to 1000 grid of the screen, as a fraction; models sometimes send numbers as strings. */
export function optGrid(args: Record<string, unknown>, key: string): number | undefined {
  const v = args[key];
  if (v === undefined || v === null || v === "") return undefined;
  const n = typeof v === "number" ? v : typeof v === "string" ? Number(v) : Number.NaN;
  if (!Number.isFinite(n) || n < 0 || n > 1000) throw new ArgError(`"${key}" must be a number from 0 to 1000`);
  return n / 1000;
}

/** The error result every tool returns for bad arguments. */
export function argResult(e: unknown): { ok: false; error: string } {
  if (e instanceof ArgError) return { ok: false, error: e.message };
  throw e;
}

/** Waits `ms`, or throws when `signal` aborts first; `onAbort` builds the error (the tools' `Cancelled`). */
export function sleep(ms: number, signal: AbortSignal, onAbort: () => Error): Promise<void> {
  if (signal.aborted) return Promise.reject(onAbort());
  return new Promise((resolve, reject) => {
    const done = () => {
      signal.removeEventListener("abort", stop);
      resolve();
    };
    const t = setTimeout(done, ms);
    const stop = () => {
      clearTimeout(t);
      reject(onAbort());
    };
    signal.addEventListener("abort", stop, { once: true });
  });
}
