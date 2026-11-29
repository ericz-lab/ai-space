/**
 * The Quick Chat window's bridge as `window.quickChat` (src/shared/quick-chat.ts `QuickChatBridge`),
 * on its own page only: `aispace-ui://space-<id>/_desktop/quick-chat.html`, the main frame. Nothing
 * else of Electron or Node reaches the page. It also tells the main process when the page opens
 * its file picker, so the window does not hide when the picker takes the focus. Runs sandboxed;
 * bundled to dist/quick-chat-preload.cjs.
 */
import { contextBridge, ipcRenderer } from "electron";
import { QC, QUICK_CHAT_PAGE, type QuickChatBridge, type QuickChatCommand } from "../shared/quick-chat.ts";

const own = location.protocol === "aispace-ui:" && /^space-[a-z0-9-]+$/.test(location.host) && location.pathname === QUICK_CHAT_PAGE && window.top === window;

if (own) {
  const bridge: QuickChatBridge = {
    info: () => ipcRenderer.invoke(QC.info),
    ready: () => ipcRenderer.send(QC.ready),
    resize: (height) => ipcRenderer.send(QC.resize, Number(height)),
    hide: () => ipcRenderer.send(QC.hide),
    agent: (id) => ipcRenderer.send(QC.agent, String(id)),
    space: (id) => ipcRenderer.send(QC.space, String(id)),
    showMain: () => ipcRenderer.send(QC.showMain),
    onCommand: (fn) => {
      const h = (_e: unknown, c: QuickChatCommand) => fn(c);
      ipcRenderer.on(QC.command, h);
      return () => {
        ipcRenderer.removeListener(QC.command, h);
      };
    },
  };
  contextBridge.exposeInMainWorld("quickChat", bridge);
  // The page's file picker (the chat's Add Images) takes the focus away: not a click elsewhere.
  window.addEventListener("click", (e) => {
    const t = e.target as HTMLElement | null;
    if (t && t.tagName === "INPUT" && (t as HTMLInputElement).type === "file") ipcRenderer.send(QC.picking);
  }, true);
}
