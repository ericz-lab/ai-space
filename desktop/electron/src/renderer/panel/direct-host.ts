/**
 * The panel host's direct check (docs/electron-desktop.md#apps-of-this-computer): `window.__panelHost.direct.confirm(targets)`,
 * which the panel (src/web/direct.ts) uses instead of its own probe, whatever its setting says. The targets (one probe url per
 * Space) go to the main process over the frame bridge (frame-bridge.ts, channel `direct.confirm`; the window's page adds this
 * frame's Space), which asks each one itself (src/main/direct.ts) and answers the ids of the Spaces that are this computer.
 * No Chromium prompt for the local network: the page never fetches the loopback name. Runs before the panel's modules (entry.ts).
 */
import type { Bridge } from "../../shared/ipc.ts";

export type DirectHost = { confirm(targets: { space: string; url: string }[]): Promise<string[]> };

/** The main process's answer, kept to what it can be: a list of short strings. */
export function confirmedIds(raw: unknown): string[] {
  return Array.isArray(raw) ? raw.filter((s): s is string => typeof s === "string" && s.length <= 128).slice(0, 16) : [];
}

export function directHost(bridge: Pick<Bridge, "invoke">): DirectHost {
  const invoke = bridge.invoke as (channel: string, ...args: unknown[]) => Promise<unknown>;
  return {
    async confirm(targets) {
      const list = Array.isArray(targets) ? targets.slice(0, 16).map((t) => ({ space: String(t?.space ?? ""), url: String(t?.url ?? "") })) : [];
      return list.length ? confirmedIds(await invoke("direct.confirm", list).catch(() => [])) : [];
    },
  };
}

if (typeof window !== "undefined" && window.space) {
  window.__panelHost = { ...window.__panelHost, direct: directHost(window.space) };
}
