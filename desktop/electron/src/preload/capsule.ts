/**
 * The capsule page's bridge (shared/ipc.ts `CapsuleBridge`) as `window.capsule`. Runs sandboxed;
 * bundled to dist/capsule-preload.cjs. The page sends audio frames and what the person did; it
 * never sees a credential or an address.
 */
import { contextBridge, ipcRenderer } from "electron";
import type { CapsuleView } from "../shared/capsule.ts";
import { CAPSULE_IPC, type CapsuleBridge } from "../shared/ipc.ts";

const listen = (channel: string, fn: (...args: unknown[]) => void) => {
  const h = (_e: unknown, ...args: unknown[]) => fn(...args);
  ipcRenderer.on(channel, h);
  return () => {
    ipcRenderer.removeListener(channel, h);
  };
};

const bridge: CapsuleBridge = {
  onView: (fn) => listen(CAPSULE_IPC.view, (v) => fn(v as CapsuleView)),
  ready: () => ipcRenderer.send(CAPSULE_IPC.ready),
  frame: (data) => ipcRenderer.send(CAPSULE_IPC.frame, data),
  level: (v) => ipcRenderer.send(CAPSULE_IPC.level, v),
  submit: (text) => ipcRenderer.send(CAPSULE_IPC.submit, text),
  cancel: () => ipcRenderer.send(CAPSULE_IPC.cancel),
  typing: () => ipcRenderer.send(CAPSULE_IPC.typing),
  micError: (kind) => ipcRenderer.send(CAPSULE_IPC.micError, kind),
  copy: (text) => ipcRenderer.send(CAPSULE_IPC.copy, text),
  size: (w, h) => ipcRenderer.send(CAPSULE_IPC.size, w, h),
  onListDevices: (fn) => listen(CAPSULE_IPC.listDevices, (id) => typeof id === "number" && fn(id)),
  devices: (id, list) => ipcRenderer.send(CAPSULE_IPC.devices, id, list),
  rendered: () => ipcRenderer.send(CAPSULE_IPC.rendered),
};

contextBridge.exposeInMainWorld("capsule", bridge);
