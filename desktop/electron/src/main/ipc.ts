/**
 * The main process's side of the bridge (src/shared/ipc.ts). Every call is checked to come from the
 * window's own page (`aispace-ui://shell/`, the main frame), never from a Space's panel frame or
 * an app (a panel's Settings page calls the client's settings channels through the window's page,
 * src/renderer/shell/frame-bridge.ts). Then its handler checks its arguments, since the page is treated as untrusted input. A handler
 * that throws answers `{ ok: false, error }`.
 */
import { type BrowserWindow, ipcMain, type IpcMainInvokeEvent } from "electron";
import type { Channel, Events, Invokes } from "../shared/ipc.ts";
import { isShellUrl } from "../shared/scheme.ts";

export type Handler<C extends Channel> = (e: IpcMainInvokeEvent, ...args: Parameters<Invokes[C]>) => ReturnType<Invokes[C]> | Promise<Awaited<ReturnType<Invokes[C]>>>;

export class Ipc {
  private readonly names = new Set<string>();

  /** The page that sent it is the shell's own, in the window's main frame. */
  static trusted(e: IpcMainInvokeEvent): boolean {
    const frame = e.senderFrame;
    return !!frame && frame.parent === null && isShellUrl(frame.url);
  }

  handle<C extends Channel>(channel: C, fn: Handler<C>): void {
    if (this.names.has(channel)) throw new Error(`ipc: ${channel} is handled twice`);
    this.names.add(channel);
    ipcMain.handle(channel, async (e, ...args) => {
      if (!Ipc.trusted(e)) return { ok: false, error: "not allowed" };
      try {
        return await fn(e, ...(args as Parameters<Invokes[C]>));
      } catch (err) {
        return { ok: false, error: err instanceof Error ? err.message : String(err) };
      }
    });
  }

  channels(): string[] {
    return [...this.names];
  }
}

export { isString } from "../shared/ipc.ts";

/** A push to the window's page (`Events`, passed on by the preload): its name and payload checked against the bridge's types. */
export function push<E extends keyof Events>(win: BrowserWindow | null, event: E, payload: Events[E]): void {
  if (win && !win.isDestroyed()) win.webContents.send(event, payload);
}
