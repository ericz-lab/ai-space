/**
 * The bridge of the desktop ornaments' pages (src/renderer/overlay/: the floating ball and the desk
 * pet), as `window.overlay`: `invoke` and `send` pass only `ball.*` and `pet.*` calls, `on` only
 * those pushes; the main process answers them on that window's own `webContents.ipc`
 * (src/main/overlay-window.ts). No `ipcRenderer`, no Node handed to the page; not the window's
 * bridge (src/preload/index.ts), which these pages never get. Runs sandboxed; bundled to
 * dist/overlay-preload.cjs.
 */
import { contextBridge, ipcRenderer } from "electron";
import { isOverlayChannel, type OverlayBridge } from "../shared/overlay.ts";

const bridge: OverlayBridge = {
  invoke: (channel, ...args) => (isOverlayChannel(channel) ? ipcRenderer.invoke(channel, ...args) : Promise.reject(new Error(`not a channel: ${String(channel)}`))),
  send: (channel, ...args) => {
    if (isOverlayChannel(channel)) ipcRenderer.send(channel, ...args);
  },
  on: (event, fn) => {
    if (!isOverlayChannel(event)) return () => {};
    const h = (_e: unknown, payload: unknown) => fn(payload);
    ipcRenderer.on(event, h);
    return () => {
      ipcRenderer.removeListener(event, h);
    };
  },
};

if (location.protocol === "aispace-ui:" && location.host === "shell" && /^\/(ball|pet)\.html$/.test(location.pathname)) contextBridge.exposeInMainWorld("overlay", bridge);
