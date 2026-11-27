/**
 * The main process's side of the main window's bridge (shared/ipc.ts). Every handler checks that the
 * call comes from the bundled page, and checks its arguments, before anything reaches the Space or
 * the settings. What needs the rest of the app (settings, the key, the capsule) is the `Controller`
 * index.ts hands in.
 */
import { BrowserWindow, ipcMain, type IpcMainEvent, type IpcMainInvokeEvent, shell } from "electron";
import type { AppCommand, Rect } from "../shared/app-view.ts";
import type { AppTile } from "../shared/apps.ts";
import { IPC, type KeyResult, type MicDevice, type Place, type SettingsView, type SpaceInput, type StatusView } from "../shared/ipc.ts";
import { safeExternalUrl } from "../shared/platform.ts";
import type { ClientInfo, Result } from "../shared/types.ts";
import type { SpaceSession } from "./session.ts";
import { sendOrder } from "./send.ts";
import { asAnswers, asFollowUp, asRect, asSpaceInput, asStopTarget, isAppCommand, isAppId, isDecision, isId, isKey, isPlace, isTaskId, isWindowControl } from "./validate.ts";

export type Controller = {
  info(): Promise<ClientInfo>;
  languages(): string[];
  settings(): Promise<SettingsView>;
  setSettings(patch: unknown): Promise<Result<SettingsView>>;
  setKey(accelerator: string): Promise<KeyResult>;
  setSpace(input: SpaceInput): Promise<Result<SettingsView>>;
  resetSettings(win: BrowserWindow | null): Promise<Result<boolean>>;
  status(): Promise<StatusView>;
  devices(): Promise<MicDevice[] | null>;
  openPlace(place: Place): void;
  recording(on: boolean): void;
  route(thing: { id: number; title: string } | null): void;
  capsuleOpen(text?: string): void;
  capsuleTry(): void;
  /** The composer's microphone: the capsule listens into the thing shown, or finishes listening. */
  capsuleListen(): void;
  openApp(id: string): void;
  /** Show the app in the window's app view. */
  appViewOpen(id: string, win: BrowserWindow | null): Promise<Result<AppTile>>;
  appViewBounds(rect: Rect | null): void;
  appViewCommand(c: AppCommand): void;
  appViewClose(): void;
  lang(): "zh" | "en";
  onRendered?: () => void;
};

export type IpcOptions = {
  session: SpaceSession;
  /** The page's own file URL; calls from anything else are refused. */
  rendererUrl: string;
  ctl: Controller;
};

const bad: Result<never> = { ok: false, problem: { kind: "error", message: "bad request" } };

export function registerIpc(o: IpcOptions): void {
  const { ctl } = o;
  const trusted = (e: IpcMainInvokeEvent | IpcMainEvent) => (e.senderFrame?.url ?? "").split("#")[0] === o.rendererUrl;
  const handle = (channel: string, fn: (e: IpcMainInvokeEvent, ...args: unknown[]) => unknown) =>
    ipcMain.handle(channel, (e, ...args) => (trusted(e) ? fn(e, ...args) : bad));
  const on = (channel: string, fn: (e: IpcMainEvent, ...args: unknown[]) => void) =>
    ipcMain.on(channel, (e, ...args) => {
      if (trusted(e)) fn(e, ...args);
    });

  handle(IPC.info, () => ctl.info());

  handle(IPC.list, async () => {
    const s = await o.session.get();
    return s.orders.list({ said: true, apps: () => s.catalog.appTitles(ctl.lang()) });
  });
  handle(IPC.detail, async (_e, id) => {
    if (!isId(id)) return bad;
    const s = await o.session.get();
    const lang = ctl.lang();
    return s.orders.detail(id, { lang, apps: () => s.catalog.appTitles(lang), members: () => s.team.titles(lang) });
  });
  handle(IPC.stop, async (_e, target) => {
    const tg = asStopTarget(target);
    return tg ? (await o.session.get()).orders.stop(tg) : bad;
  });
  handle(IPC.follow, async (_e, msg) => {
    const m = asFollowUp(msg);
    if (!m) return bad;
    const r = await sendOrder((await o.session.get()).client, { text: m.text, id: m.id, via: "type", topic: m.topicId, ...(m.image ? { image: { mediaType: m.image.mime, data: m.image.data } } : {}) });
    return r.ok ? { ok: true, data: true } : r;
  });
  handle(IPC.team, async () => (await o.session.get()).team.get());
  handle(IPC.teamSet, async (_e, patch) => (await o.session.get()).team.set(patch));
  handle(IPC.answer, async (_e, key, decision, answers) => {
    const a = asAnswers(answers);
    if (!isKey(key) || !isDecision(decision) || a === false) return bad;
    return (await o.session.get()).orders.answer(key, decision, a);
  });
  handle(IPC.resend, async (_e, id) => (isId(id) ? (await o.session.get()).orders.resend(id) : bad));
  handle(IPC.image, async (_e, id) => (isId(id) ? (await o.session.get()).orders.image(id) : bad));

  // The page asks the person inline before it calls this (thread-*.html: no native dialog).
  handle(IPC.remove, async (_e, id) => (isId(id) ? (await o.session.get()).orders.remove(id) : bad));

  handle(IPC.settingsGet, () => ctl.settings());
  handle(IPC.settingsSet, (_e, patch) => ctl.setSettings(patch));
  handle(IPC.settingsKey, (_e, acc) => (typeof acc === "string" && acc.length <= 64 ? ctl.setKey(acc) : { ok: false, reason: "invalid" }));
  handle(IPC.settingsSpace, (_e, input) => {
    const i = asSpaceInput(input);
    return i ? ctl.setSpace(i) : bad;
  });
  handle(IPC.settingsReset, (e) => ctl.resetSettings(BrowserWindow.fromWebContents(e.sender)));
  handle(IPC.status, () => ctl.status());
  handle(IPC.devices, () => ctl.devices());
  on(IPC.openPlace, (_e, place) => {
    if (isPlace(place)) ctl.openPlace(place);
  });
  on(IPC.recording, (_e, v) => ctl.recording(v === true));

  handle(IPC.tasks, async () => (await o.session.get()).catalog.tasks());
  handle(IPC.taskEnabled, async (_e, id, enabled) => (isTaskId(id) && typeof enabled === "boolean" ? (await o.session.get()).catalog.setTaskEnabled(id, enabled) : bad));
  handle(IPC.apps, async () => (await o.session.get()).catalog.apps(ctl.lang()));
  on(IPC.appOpen, (_e, id) => {
    if (isAppId(id)) ctl.openApp(id);
  });

  handle(IPC.appViewOpen, (e, id) => (isAppId(id) ? ctl.appViewOpen(id, BrowserWindow.fromWebContents(e.sender)) : bad));
  on(IPC.appViewBounds, (_e, rect) => ctl.appViewBounds(asRect(rect)));
  on(IPC.appViewCommand, (_e, c) => {
    if (isAppCommand(c)) ctl.appViewCommand(c);
  });
  on(IPC.appViewClose, () => ctl.appViewClose());

  on(IPC.route, (_e, r) => {
    const thing = r && typeof r === "object" ? (r as { thing?: unknown }).thing : undefined;
    if (thing && typeof thing === "object" && isId((thing as { id?: unknown }).id) && typeof (thing as { title?: unknown }).title === "string") {
      ctl.route({ id: (thing as { id: number }).id, title: (thing as { title: string }).title.slice(0, 200) });
    } else ctl.route(null);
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
    ctl.capsuleOpen(text);
  });
  on(IPC.capsuleTry, () => ctl.capsuleTry());
  on(IPC.capsuleListen, () => ctl.capsuleListen());
  on(IPC.rendered, () => ctl.onRendered?.());
}
