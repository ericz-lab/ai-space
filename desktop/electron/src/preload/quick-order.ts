/**
 * Quick Order's box's bridge as `window.quickOrder` (src/shared/quick-order.ts `QuickOrderBridge`):
 * what to draw comes in, the person's actions go out, on the box's own channels and nothing else.
 * A view that came before the page listened is handed over when it does. Runs sandboxed; bundled to
 * dist/quick-order-preload.cjs.
 */
import { contextBridge, ipcRenderer } from "electron";
import type { QuickOrderBridge, QuickOrderView } from "../shared/quick-order.ts";
import { QO } from "../shared/quick-order-channels.ts";

let view: QuickOrderView | undefined;
let onView: ((v: QuickOrderView) => void) | null = null;
ipcRenderer.on(QO.view, (_e, v: QuickOrderView) => {
  view = v;
  onView?.(v);
});

const bridge: QuickOrderBridge = {
  onView: (fn) => {
    onView = fn;
    if (view !== undefined) fn(view);
  },
  resize: (height) => ipcRenderer.send(QO.resize, Number(height)),
  send: (text) => ipcRenderer.send(QO.send, String(text)),
  pick: (target) => ipcRenderer.send(QO.pick, String(target)),
  removePicture: () => ipcRenderer.send(QO.remove),
  edit: () => ipcRenderer.send(QO.edit),
  close: () => ipcRenderer.send(QO.close),
  open: () => ipcRenderer.send(QO.open),
  screenSettings: () => ipcRenderer.send(QO.screen),
  showMain: () => ipcRenderer.send(QO.showMain),
};
contextBridge.exposeInMainWorld("quickOrder", bridge);
