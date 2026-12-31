/**
 * The browser window's bar's bridge as `window.browserBar` (src/shared/browser.ts): what to draw comes
 * in, what the person pressed goes out. Runs sandboxed; bundled to dist/browser-preload.cjs.
 */
import { contextBridge, ipcRenderer } from "electron";
import { BROWSER, type BrowserAct, type BrowserView } from "../shared/browser.ts";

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
