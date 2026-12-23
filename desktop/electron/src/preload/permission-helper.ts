/**
 * The permission helper's panel's bridge as `window.permissionHelper` (src/shared/permission-helper.ts
 * `PermissionHelperBridge`): what to draw comes in, the person's actions go out, on the panel's own
 * channels and nothing else; the drag names no file. A view that came before the page listened is
 * handed over when it does. Runs sandboxed; bundled to dist/permission-helper-preload.cjs.
 */
import { contextBridge, ipcRenderer } from "electron";
import { type PermissionHelperBridge, type PermissionHelperView, PH } from "../shared/permission-helper.ts";

let view: PermissionHelperView | undefined;
let onView: ((v: PermissionHelperView) => void) | null = null;
ipcRenderer.on(PH.view, (_e, v: PermissionHelperView) => {
  view = v;
  onView?.(v);
});

const bridge: PermissionHelperBridge = {
  onView: (fn) => {
    onView = fn;
    if (view !== undefined) fn(view);
  },
  resize: (height) => ipcRenderer.send(PH.resize, Number(height)),
  drag: () => ipcRenderer.send(PH.drag),
  over: (on) => ipcRenderer.send(PH.over, on === true),
  close: () => ipcRenderer.send(PH.close),
  restart: () => ipcRenderer.send(PH.restart),
};
contextBridge.exposeInMainWorld("permissionHelper", bridge);
