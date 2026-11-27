/**
 * The bridge (shared/ipc.ts) as `window.space`: a fixed set of calls, no `ipcRenderer` and no
 * Node handed to the page. Runs sandboxed; bundled to dist/preload.cjs.
 */
import { contextBridge, ipcRenderer } from "electron";
import { IPC, type SpaceBridge } from "../shared/ipc.ts";

const listen = (channel: string, fn: (...args: unknown[]) => void) => {
  const h = (_e: unknown, ...args: unknown[]) => fn(...args);
  ipcRenderer.on(channel, h);
  return () => {
    ipcRenderer.removeListener(channel, h);
  };
};

const bridge: SpaceBridge = {
  info: () => ipcRenderer.invoke(IPC.info),
  orders: {
    list: (opts) => ipcRenderer.invoke(IPC.list, opts),
    detail: (id) => ipcRenderer.invoke(IPC.detail, id),
    answer: (key, decision, answers) => ipcRenderer.invoke(IPC.answer, key, decision, answers),
    resend: (id) => ipcRenderer.invoke(IPC.resend, id),
    remove: (id, title) => ipcRenderer.invoke(IPC.remove, id, title),
    image: (id) => ipcRenderer.invoke(IPC.image, id),
  },
  onChanged: (fn) => listen(IPC.changed, () => fn()),
  onNavigate: (fn) => listen(IPC.navigate, (hash) => typeof hash === "string" && fn(hash)),
  openExternal: (url) => ipcRenderer.send(IPC.openExternal, url),
  windowControl: (action) => ipcRenderer.send(IPC.windowControl, action),
  capsule: { open: (opts) => ipcRenderer.send(IPC.capsuleOpen, opts ?? {}) },
  rendered: () => ipcRenderer.send(IPC.rendered),
};

contextBridge.exposeInMainWorld("space", bridge);
