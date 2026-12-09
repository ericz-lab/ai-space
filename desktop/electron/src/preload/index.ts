/**
 * The bridge (src/shared/ipc.ts) as `window.space`, in the window's own page only (the main frame;
 * a Space's panel frame gets no preload): `invoke` passes a call whose channel has the
 * `<feature>.<call>` shape, `on` the main process's pushes. No `ipcRenderer`, no Node handed to the
 * page. Runs sandboxed; bundled to dist/preload.cjs.
 */
import { contextBridge, ipcRenderer } from "electron";
import { type Bridge, isChannelName } from "../shared/ipc.ts";

/** `preview`: the Develop Preview's views (src/main/features/preview.ts), handed on to a panel frame by the window's page. */
const EVENTS = new Set(["state", "preview"]);

const bridge: Bridge = {
  invoke: ((channel: string, ...args: unknown[]) => {
    if (!isChannelName(channel)) return Promise.reject(new Error(`not a channel: ${String(channel)}`));
    return ipcRenderer.invoke(channel, ...args);
  }) as Bridge["invoke"],
  on: ((event: string, fn: (payload: unknown) => void) => {
    if (!EVENTS.has(event)) return () => {};
    const h = (_e: unknown, payload: unknown) => fn(payload);
    ipcRenderer.on(event, h);
    return () => {
      ipcRenderer.removeListener(event, h);
    };
  }) as Bridge["on"],
};

if (location.protocol === "aispace-ui:" && location.host === "shell") contextBridge.exposeInMainWorld("space", bridge);
