import type { TUI } from "@earendil-works/pi-tui";

/** A signal's exit code as a shell reports it. */
const SIGNALS = { SIGINT: 130, SIGTERM: 143, SIGHUP: 129 } as const;

/**
 * The terminal is given back (raw mode, cursor, bracketed paste) whatever ends the screen: a signal
 * calls `left` with its exit code, an error nobody caught calls `failed`; both after the terminal is
 * itself again. Returns what to call when the screen ends by itself. A `process.exit()` in between is
 * covered by the library's own exit handler.
 */
export function holdTerminal(tui: TUI, left: (code: number) => void, failed: (error: unknown) => void): () => void {
  let held = true;
  const release = () => {
    if (!held) return;
    held = false;
    for (const [signal, handler] of signals) process.off(signal, handler);
    process.off("uncaughtException", onError);
    process.off("unhandledRejection", onError);
    try {
      tui.stop();
    } catch {
      // The terminal is gone (SIGHUP): there is nothing left to restore.
    }
  };
  const onError = (error: unknown) => {
    release();
    failed(error);
  };
  const signals = (Object.keys(SIGNALS) as (keyof typeof SIGNALS)[]).map((signal) => [signal, () => {
    release();
    left(SIGNALS[signal]);
  }] as const);
  for (const [signal, handler] of signals) process.on(signal, handler);
  process.on("uncaughtException", onError);
  process.on("unhandledRejection", onError);
  return release;
}
