/**
 * The main process's side of the bridge (src/shared/ipc.ts). Every call is checked to come from the
 * window's own page (`aispace-ui://shell/`, the main frame), never from a Space's panel frame or
 * an app; or, for the channels of the client's own settings only, from the Settings tab's page
 * (`page`: src/shared/client-settings.ts `settingsTabMayCall`, its sender that tab's main frame).
 * Then its handler checks its arguments, since the page is treated as untrusted input. A handler
 * that throws answers `{ ok: false, error }`.
 */
import { ipcMain, type IpcMainInvokeEvent } from "electron";
import type { Channel, Invokes } from "../shared/ipc.ts";
import { isShellUrl } from "../shared/scheme.ts";

export type Handler<C extends Channel> = (e: IpcMainInvokeEvent, ...args: Parameters<Invokes[C]>) => ReturnType<Invokes[C]> | Promise<Awaited<ReturnType<Invokes[C]>>>;

export class Ipc {
  private readonly names = new Set<string>();

  /** `page`: whether a call from another page than the window's own may be answered (the Settings tab's). */
  constructor(private readonly page?: (e: IpcMainInvokeEvent, channel: string) => boolean) {}

  /** The page that sent it is the shell's own, in the window's main frame. */
  static trusted(e: IpcMainInvokeEvent): boolean {
    const frame = e.senderFrame;
    return !!frame && frame.parent === null && isShellUrl(frame.url);
  }

  handle<C extends Channel>(channel: C, fn: Handler<C>): void {
    if (this.names.has(channel)) throw new Error(`ipc: ${channel} is handled twice`);
    this.names.add(channel);
    ipcMain.handle(channel, async (e, ...args) => {
      if (!Ipc.trusted(e) && !this.page?.(e, channel)) return { ok: false, error: "not allowed" };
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
