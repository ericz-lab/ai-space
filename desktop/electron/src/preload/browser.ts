/**
 * The browser window's bar's bridge as `window.browserBar` (src/shared/browser.ts): what to draw comes
 * in, what the person pressed goes out; and the same for its sheet "Import from Chrome" as `window.browserImport`. Runs sandboxed; bundled to dist/browser-preload.cjs.
 */
import { contextBridge, ipcRenderer } from "electron";
import { BROWSER, type BrowserAct, type BrowserView, IMPORT, type ImportAct, type ImportView } from "../shared/browser.ts";

let view: BrowserView | undefined;
let draw: ((v: BrowserView) => void) | null = null;
ipcRenderer.on(BROWSER.view, (_e, v: BrowserView) => {
  view = v;
  draw?.(v);
});

contextBridge.exposeInMainWorld("browserBar", {
  onView: (fn: (v: BrowserView) => void) => {
    draw = fn;
    if (view) fn(view);
  },
  act: (a: BrowserAct) => ipcRenderer.send(BROWSER.act, a),
});

let sheet: ImportView | undefined;
let drawSheet: ((v: ImportView) => void) | null = null;
ipcRenderer.on(IMPORT.view, (_e, v: ImportView) => {
  sheet = v;
  drawSheet?.(v);
});

contextBridge.exposeInMainWorld("browserImport", {
  onView: (fn: (v: ImportView) => void) => {
    drawSheet = fn;
    if (sheet) fn(sheet);
  },
  act: (a: ImportAct) => ipcRenderer.send(IMPORT.act, a),
});
