/**
 * The bridge of the Settings tab (src/shared/client-settings.ts): the panel's Settings page on
 * the client's origin for a Space (`aispace-ui://space-<id>/?page=settings`), where the client's
 * own sections are drawn among the Space's (src/renderer/panel/settings-host.tsx). It is given to
 * that tab's view alone (src/main/views.ts), never to an app's tab, another built-in's or the
 * panel's frame, and only on that page: `window.space` with `invoke` for the channels the client's
 * sections use (`SETTINGS_TAB_CHANNELS`) and `on("state")`. The main process checks every call
 * again (src/main/ipc.ts): the sender must be that tab's main frame on that page. Runs sandboxed;
 * bundled to dist/page-preload.cjs.
 */
import { contextBridge, ipcRenderer } from "electron";
import { SETTINGS_TAB_CHANNELS } from "../shared/client-settings.ts";
import type { Bridge } from "../shared/ipc.ts";

const settingsPage = location.protocol === "aispace-ui:" && /^space-[a-z0-9-]{1,64}$/.test(location.host) && (location.pathname === "/" || location.pathname === "/index.html") && new URLSearchParams(location.search).get("page") === "settings";

const bridge: Bridge = {
  invoke: ((channel: string, ...args: unknown[]) => {
    if (!SETTINGS_TAB_CHANNELS.has(channel)) return Promise.reject(new Error(`not a channel of this page: ${String(channel)}`));
    return ipcRenderer.invoke(channel, ...args);
  }) as Bridge["invoke"],
  on: ((event: string, fn: (payload: unknown) => void) => {
    if (event !== "state") return () => {};
    const h = (_e: unknown, payload: unknown) => fn(payload);
    ipcRenderer.on(event, h);
    return () => {
      ipcRenderer.removeListener(event, h);
    };
  }) as Bridge["on"],
};

if (settingsPage) contextBridge.exposeInMainWorld("space", bridge);
