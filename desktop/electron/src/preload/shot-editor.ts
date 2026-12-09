/**
 * Quick Order's screenshot editor's bridge as `window.shotEditor` (src/shared/shot-editor.ts
 * `ShotEditorBridge`): the picture and what to draw around it come in, the flattened PNG and the
 * person's choice go out, on the editor's own channels and nothing else. A view or picture that came
 * before the page listened is handed over when it does. Runs sandboxed; bundled to
 * dist/shot-editor-preload.cjs.
 */
import { contextBridge, ipcRenderer } from "electron";
import { type EditorPicture, SE, type ShotEditorBridge, type ShotEditorView } from "../shared/shot-editor.ts";

let view: ShotEditorView | undefined;
let picture: EditorPicture | null | undefined;
let onView: ((v: ShotEditorView) => void) | null = null;
let onPicture: ((p: EditorPicture | null) => void) | null = null;
ipcRenderer.on(SE.view, (_e, v: ShotEditorView) => {
  view = v;
  onView?.(v);
});
ipcRenderer.on(SE.picture, (_e, p: EditorPicture | null) => {
  picture = p;
  onPicture?.(p);
});

/** Only bytes cross: a typed array copied as such, anything else as nothing (the main process checks it is a PNG). */
const bytes = (v: unknown) => (v instanceof Uint8Array ? v : new Uint8Array(0));

const bridge: ShotEditorBridge = {
  onView: (fn) => {
    onView = fn;
    if (view !== undefined) fn(view);
  },
  onPicture: (fn) => {
    onPicture = fn;
    if (picture !== undefined) fn(picture);
  },
  send: (png) => ipcRenderer.send(SE.send, bytes(png)),
  copy: (png) => ipcRenderer.send(SE.copy, bytes(png)),
  save: (png) => ipcRenderer.send(SE.save, bytes(png)),
  cancel: () => ipcRenderer.send(SE.cancel),
};
contextBridge.exposeInMainWorld("shotEditor", bridge);
