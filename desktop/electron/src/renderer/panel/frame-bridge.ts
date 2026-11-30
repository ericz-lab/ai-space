/**
 * The bridge of the client's own settings sections in the panel's Settings page
 * (settings-host.tsx, docs/electron-desktop.md#settings). The panel's frame has no preload, so this
 * `window.space` is a message channel to the window's page (src/renderer/shell/frame-bridge.ts),
 * which answers only the channels those sections use (src/shared/client-settings.ts
 * `SETTINGS_TAB_CHANNELS`) and only to a panel frame of its own, and pushes the client's state to a
 * frame that asks for it. Runs before the panel's modules (entry.ts), in the frame only.
 */
import type { Bridge } from "../../shared/ipc.ts";
import { SHELL_ORIGIN } from "../../shared/scheme.ts";

function frameBridge(): Bridge {
  let n = 0;
  const waiting = new Map<number, { ok: (v: unknown) => void; fail: (e: Error) => void }>();
  const listeners = new Set<(s: unknown) => void>();
  let watching = false;
  window.addEventListener("message", (e: MessageEvent) => {
    if (e.source !== window.parent || e.origin !== SHELL_ORIGIN || !e.data || typeof e.data !== "object") return;
    const d = e.data as { type?: unknown; id?: unknown; value?: unknown; error?: unknown; state?: unknown };
    if (d.type === "aispace-bridge-state") for (const l of listeners) l(d.state);
    if (d.type !== "aispace-bridge-reply" || typeof d.id !== "number") return;
    const w = waiting.get(d.id);
    waiting.delete(d.id);
    if (typeof d.error === "string") w?.fail(new Error(d.error));
    else w?.ok(d.value);
  });
  return {
    invoke: ((channel: string, ...args: unknown[]) =>
      new Promise((ok, fail) => {
        const id = ++n;
        waiting.set(id, { ok: ok as (v: unknown) => void, fail });
        window.parent.postMessage({ type: "aispace-bridge", id, channel, args }, SHELL_ORIGIN);
      })) as Bridge["invoke"],
    on: ((event: string, fn: (payload: unknown) => void) => {
      if (event !== "state") return () => {};
      listeners.add(fn);
      if (!watching) {
        watching = true;
        window.parent.postMessage({ type: "aispace-bridge-watch" }, SHELL_ORIGIN);
      }
      return () => listeners.delete(fn);
    }) as Bridge["on"],
  };
}

if (typeof window !== "undefined" && window.parent !== window && !window.space) window.space = frameBridge();
