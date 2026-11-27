/**
 * The main process's side of the bridge (shared/ipc.ts). Every handler checks that the call comes
 * from the bundled page, and checks its arguments, before anything reaches the Space.
 */
import { app, BrowserWindow, dialog, ipcMain, type IpcMainEvent, type IpcMainInvokeEvent, shell } from "electron";
import { BRAND } from "../brand.ts";
import { pickLang, t } from "../shared/i18n.ts";
import { IPC } from "../shared/ipc.ts";
import { safeExternalUrl } from "../shared/platform.ts";
import type { ClientInfo, Result } from "../shared/types.ts";
import { openCapsule } from "./capsule.ts";
import type { SpaceSession } from "./session.ts";
import { asAnswers, asListOpts, isDecision, isId, isKey, isWindowControl } from "./validate.ts";

export type IpcOptions = {
  session: SpaceSession;
  /** The page's own file URL; calls from anything else are refused. */
  rendererUrl: string;
  /** Preferred languages (the OS's, or the dev flag's). */
  languages: () => string[];
  theme?: "light" | "dark";
  /** Draw the page as another system's would (screenshots of the drawn title bar on a Mac). */
  platform?: "darwin" | "win32" | "linux";
  onRendered?: () => void;
};

const bad: Result<never> = { ok: false, problem: { kind: "error", message: "bad request" } };

export function registerIpc(o: IpcOptions): void {
  const trusted = (e: IpcMainInvokeEvent | IpcMainEvent) => (e.senderFrame?.url ?? "").split("#")[0] === o.rendererUrl;
  const handle = (channel: string, fn: (e: IpcMainInvokeEvent, ...args: unknown[]) => unknown) =>
    ipcMain.handle(channel, (e, ...args) => (trusted(e) ? fn(e, ...args) : bad));
  const on = (channel: string, fn: (e: IpcMainEvent, ...args: unknown[]) => void) =>
    ipcMain.on(channel, (e, ...args) => {
      if (trusted(e)) fn(e, ...args);
    });

  handle(IPC.info, async (): Promise<ClientInfo> => {
    const { connection } = await o.session.get();
    return {
      platform: o.platform ?? (process.platform === "darwin" || process.platform === "win32" ? process.platform : "linux"),
      languages: o.languages(),
      brand: BRAND.name,
      version: app.getVersion(),
      baseUrl: connection.baseUrl,
      local: connection.local,
      ...(o.theme ? { theme: o.theme } : {}),
    };
  });

  handle(IPC.list, async (_e, opts) => (await o.session.get()).orders.list(asListOpts(opts)));
  handle(IPC.detail, async (_e, id) => (isId(id) ? (await o.session.get()).orders.detail(id) : bad));
  handle(IPC.answer, async (_e, key, decision, answers) => {
    const a = asAnswers(answers);
    if (!isKey(key) || !isDecision(decision) || a === false) return bad;
    return (await o.session.get()).orders.answer(key, decision, a);
  });
  handle(IPC.resend, async (_e, id) => (isId(id) ? (await o.session.get()).orders.resend(id) : bad));
  handle(IPC.image, async (_e, id) => (isId(id) ? (await o.session.get()).orders.image(id) : bad));

  // Deleting asks first, here in the main process: the page cannot delete without the person's yes.
  handle(IPC.remove, async (e, id, title) => {
    if (!isId(id)) return bad;
    const lang = pickLang(o.languages());
    const win = BrowserWindow.fromWebContents(e.sender);
    const name = typeof title === "string" ? title.slice(0, 120) : `#${id}`;
    const opts = {
      type: "warning" as const,
      title: BRAND.name,
      message: t(lang, "confirm.delete", { title: name }),
      buttons: [t(lang, "action.delete"), t(lang, "action.cancel")],
      defaultId: 1,
      cancelId: 1,
      noLink: true,
    };
    const { response } = win ? await dialog.showMessageBox(win, opts) : await dialog.showMessageBox(opts);
    if (response !== 0) return { ok: true, data: false };
    const r = await (await o.session.get()).orders.remove(id);
    return r.ok ? { ok: true, data: true } : r;
  });

  on(IPC.openExternal, (_e, url) => {
    const safe = safeExternalUrl(url);
    if (safe) void shell.openExternal(safe);
  });
  on(IPC.windowControl, (e, action) => {
    const win = BrowserWindow.fromWebContents(e.sender);
    if (!win || !isWindowControl(action)) return;
    if (action === "minimize") win.minimize();
    else if (action === "maximize") win.isMaximized() ? win.unmaximize() : win.maximize();
    else win.close();
  });
  on(IPC.capsuleOpen, (_e, req) => {
    const text = req && typeof req === "object" && typeof (req as { text?: unknown }).text === "string" ? (req as { text: string }).text.slice(0, 2000) : undefined;
    openCapsule(text ? { text } : {});
  });
  on(IPC.rendered, () => o.onRendered?.());
}
