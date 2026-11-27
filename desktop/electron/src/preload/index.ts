/**
 * The bridge (shared/ipc.ts) as `window.space`: a fixed set of calls, no `ipcRenderer` and no
 * Node handed to the page. Runs sandboxed; bundled to dist/preload.cjs.
 */
import { contextBridge, ipcRenderer } from "electron";
import type { AppViewState } from "../shared/app-view.ts";
import type { TryView } from "../shared/capsule.ts";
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
  onInfoChanged: (fn) => listen(IPC.infoChanged, () => fn()),
  orders: {
    list: () => ipcRenderer.invoke(IPC.list),
    detail: (id) => ipcRenderer.invoke(IPC.detail, id),
    answer: (key, decision, answers) => ipcRenderer.invoke(IPC.answer, key, decision, answers),
    resend: (id) => ipcRenderer.invoke(IPC.resend, id),
    remove: (id) => ipcRenderer.invoke(IPC.remove, id),
    image: (id) => ipcRenderer.invoke(IPC.image, id),
    stop: (target) => ipcRenderer.invoke(IPC.stop, target),
    follow: (msg) => ipcRenderer.invoke(IPC.follow, msg),
  },
  team: {
    get: () => ipcRenderer.invoke(IPC.team),
    set: (patch) => ipcRenderer.invoke(IPC.teamSet, patch),
  },
  onChanged: (fn) => listen(IPC.changed, () => fn()),
  onNavigate: (fn) => listen(IPC.navigate, (hash) => typeof hash === "string" && fn(hash)),
  reportRoute: (r) => ipcRenderer.send(IPC.route, r),
  openExternal: (url) => ipcRenderer.send(IPC.openExternal, url),
  windowControl: (action) => ipcRenderer.send(IPC.windowControl, action),
  capsule: {
    open: (opts) => ipcRenderer.send(IPC.capsuleOpen, opts ?? {}),
    try: () => ipcRenderer.send(IPC.capsuleTry),
    listen: () => ipcRenderer.send(IPC.capsuleListen),
    onTry: (fn) => listen(IPC.tryView, (v) => fn(v as TryView)),
  },
  settings: {
    get: () => ipcRenderer.invoke(IPC.settingsGet),
    set: (patch) => ipcRenderer.invoke(IPC.settingsSet, patch),
    key: (acc) => ipcRenderer.invoke(IPC.settingsKey, acc),
    space: (input) => ipcRenderer.invoke(IPC.settingsSpace, input),
    reset: () => ipcRenderer.invoke(IPC.settingsReset),
    status: () => ipcRenderer.invoke(IPC.status),
    devices: () => ipcRenderer.invoke(IPC.devices),
    open: (place) => ipcRenderer.send(IPC.openPlace, place),
    recording: (on) => ipcRenderer.send(IPC.recording, on),
  },
  tasks: {
    list: () => ipcRenderer.invoke(IPC.tasks),
    setEnabled: (id, enabled) => ipcRenderer.invoke(IPC.taskEnabled, id, enabled),
  },
  apps: {
    list: () => ipcRenderer.invoke(IPC.apps),
    open: (id) => ipcRenderer.send(IPC.appOpen, id),
  },
  appView: {
    open: (id) => ipcRenderer.invoke(IPC.appViewOpen, id),
    bounds: (rect) => ipcRenderer.send(IPC.appViewBounds, rect),
    command: (c) => ipcRenderer.send(IPC.appViewCommand, c),
    close: () => ipcRenderer.send(IPC.appViewClose),
    onState: (fn) => listen(IPC.appViewState, (s) => fn(s as AppViewState)),
  },
  rendered: () => ipcRenderer.send(IPC.rendered),
};

contextBridge.exposeInMainWorld("space", bridge);
