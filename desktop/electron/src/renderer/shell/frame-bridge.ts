/**
 * The window page's side of the panel frames' bridge (src/renderer/panel/frame-bridge.ts): the
 * client's own settings sections drawn in a panel's Settings page call through here. A message
 * counts only from a panel frame of this page on that Space's own origin, and only on a channel of
 * `SETTINGS_TAB_CHANNELS` (what those sections use; nothing that steers the window, its tabs or
 * its bar). The section shown is told with its Space. A frame that asks is sent the client's state
 * on every change.
 */
import { SETTINGS_TAB_CHANNELS } from "../../shared/client-settings.ts";
import { connOfUrl, spaceOrigin } from "../../shared/scheme.ts";
import type { ClientState } from "../../shared/state.ts";
import { space } from "./bridge.ts";

const watchers = new Map<Window, string>();

function frameOf(source: MessageEventSource | null, id: string): HTMLIFrameElement | undefined {
  const frame = [...document.querySelectorAll<HTMLIFrameElement>(".dk-frame iframe")].find((f) => f.contentWindow === source);
  return frame && connOfUrl(frame.src) === id ? frame : undefined;
}

if (typeof window !== "undefined" && space) {
  window.addEventListener("message", (e: MessageEvent) => {
    const id = connOfUrl(`${e.origin}/`);
    const d = e.data as { type?: unknown; id?: unknown; channel?: unknown; args?: unknown } | null;
    if (!id || !d || typeof d !== "object" || (d.type !== "aispace-bridge" && d.type !== "aispace-bridge-watch")) return;
    const frame = frameOf(e.source, id);
    const to = frame?.contentWindow;
    if (!to) return;
    if (d.type === "aispace-bridge-watch") {
      watchers.set(to, id);
      void space.invoke("state.get").then((s) => to.postMessage({ type: "aispace-bridge-state", state: s }, spaceOrigin(id)));
      return;
    }
    const reply = (m: { value?: unknown; error?: string }) => to.postMessage({ type: "aispace-bridge-reply", id: d.id, ...m }, spaceOrigin(id));
    if (typeof d.channel !== "string" || !SETTINGS_TAB_CHANNELS.has(d.channel) || !Array.isArray(d.args) || d.args.length > 4) return reply({ error: "not allowed" });
    // The section on show belongs to that frame's Space.
    const args = d.channel === "clientSettings.shown" ? [d.args[0] ?? null, id] : d.args;
    (space.invoke as (c: string, ...a: unknown[]) => Promise<unknown>)(d.channel, ...args).then(
      (value) => reply({ value }),
      (err: unknown) => reply({ error: err instanceof Error ? err.message : String(err) }),
    );
  });
  space.on("state", (s: ClientState) => {
    for (const [w, id] of watchers) {
      try {
        w.postMessage({ type: "aispace-bridge-state", state: s }, spaceOrigin(id));
      } catch {
        watchers.delete(w);
      }
    }
  });
}
