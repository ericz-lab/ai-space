/**
 * What every driven flow (`--drive=<flow>` in a hidden `--screenshot` run, src/main/drive/flows.ts)
 * shares: the main process's parts it reaches (`DriveDeps`, handed over by src/main/index.ts, so
 * what a flow reads of the running client is named here rather than taken from that file's scope),
 * and a person's input in a page (CDP clicks and keys).
 */
import { type BrowserWindow, webContents, type WebContents, type WebFrameMain } from "electron";
import type { Flags } from "../../shared/flags.ts";
import type { Key, Lang, Vars } from "../../shared/i18n.ts";
import type { Platform } from "../../shared/platform.ts";
import type { Settings } from "../../shared/settings.ts";
import { isSettingsUrl } from "../../shared/scheme.ts";
import { SHELL_TAB } from "../../shared/shell-page.ts";
import type { Ctx } from "../ctx.ts";
import type { Space, Spaces } from "../spaces.ts";
import type { StateHub } from "../state.ts";
import type { Views } from "../views.ts";

/** What a flow found: whether it passed, and the line it prints. */
export type Found = { ok: boolean; detail: string };

/** The main process as a driven flow sees it (src/main/index.ts builds it). */
export type DriveDeps = {
  /** The window (made before any flow runs). */
  win(): BrowserWindow | null;
  /** The Space on show. */
  selected(): string | undefined;
  /** The client's settings now. */
  settings(): Settings;
  /** The language saved when the client started (the `language` flow: a panel that loads never changes it). */
  savedLanguage(): Settings["language"];
  ctx: Ctx;
  flags: Flags;
  platform: Platform;
  hub: StateHub;
  views: Views;
  spaces: Spaces;
  /** What went to the system browser (a test run opens none). */
  sentToBrowser: readonly string[];
  lang(): Lang;
  t(key: Key, vars?: Vars): string;
  go(route: string): void;
  openUrl(url: string, connId?: string): void;
  runCommand(id: string, arg?: unknown): void;
  /** `--open=<key>`, as at launch. */
  openKey(key: string): void;
  /** An `aispace://` link, as from outside. */
  onLink(link: string): void;
  /** A fragment link to a Space's panel document, in place. */
  panelHash(connId: string, hash: string): void;
  /** The panel's page: the shell's, or for a Server from before it the frame in the window. */
  panelFrame(): WebFrameMain | undefined;
  /** Called once the window's page says it is drawn (`shot.ready`). */
  onShotReady(fn: () => void): void;
};

export const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** A page's answer, or "timed out" when the page does not answer in time (a page stuck in a loop). */
export const within = <T,>(p: Promise<T>, ms: number): Promise<T | string> => Promise.race([p.catch((e: Error) => `error ${e.message}`), new Promise<string>((r) => setTimeout(() => r("timed out"), ms))]);

/** Every page's WebContents of the app: a built-in opened makes none. */
export const contentsCount = () => webContents.getAllWebContents().length;

/** A click with real mouse input (CDP) at the middle of what `sel` finds in that page, or at a point; false when it is not there. */
export async function cdpClick(w: WebContents, at: string | [number, number]): Promise<boolean> {
  const r = typeof at === "string" ? ((await within(w.executeJavaScript(`(() => { const r = document.querySelector(${JSON.stringify(at)})?.getBoundingClientRect(); return r ? [r.left + r.width / 2, r.top + r.height / 2] : null; })()`), 3000)) as [number, number] | null | string) : at;
  if (!Array.isArray(r)) return false;
  const attached = w.debugger.isAttached();
  if (!attached) w.debugger.attach("1.3");
  for (const type of ["mouseMoved", "mousePressed", "mouseReleased"]) await w.debugger.sendCommand("Input.dispatchMouseEvent", { type, x: Math.round(r[0]), y: Math.round(r[1]), button: "left", clickCount: 1 });
  if (!attached) w.debugger.detach();
  return true;
}

/** A person's key with modifiers (CDP input) in a page: `Meta+Comma`, `Enter`. */
export async function cdpKey(wc: WebContents, key: string, code: string, keyCode: number, modifiers = 0): Promise<void> {
  if (!wc.debugger.isAttached()) wc.debugger.attach("1.3");
  for (const type of ["rawKeyDown", "keyUp"]) await wc.debugger.sendCommand("Input.dispatchKeyEvent", { type, key, code, windowsVirtualKeyCode: keyCode, modifiers });
}

/** A person's click on what `find` (an expression of the page) names, brought into view first. */
export async function personClick(wc: WebContents | undefined, find: string): Promise<boolean> {
  const r = await within((wc?.executeJavaScript(`(() => { const e = ${find}; if (!e) return null; e.scrollIntoView({ block: 'center' }); const b = e.getBoundingClientRect(); return [b.x + Math.min(b.width / 2, 30), b.y + Math.min(b.height / 2, 20)]; })()`) ?? Promise.resolve(null)) as Promise<[number, number] | null>, 4000);
  return !!wc && Array.isArray(r) && cdpClick(wc, r);
}

/** "Open in a new tab" in the head of the app in front. */
export const OWN_TAB = ".sh-kept:not([hidden]) .sh-head-actions a[target=_blank]";

/** The new shell of a Space as a driven flow uses it: its page, where it is, its frames, and a tab of its own for an app. */
export function shellOf(d: DriveDeps, sp: Space) {
  const conn = sp.conn.id;
  /** Its view's page, wherever that stands (an access layer's sign-in, the classic panel). */
  const page = () => d.views.tab(conn, SHELL_TAB)?.view.webContents;
  const js = <T>(code: string) => within((page()?.executeJavaScript(code) ?? Promise.resolve(undefined)) as Promise<T>, 4000);
  const hash = () => page()?.getURL().split("#")[1] ?? "";
  const until = async (ok: () => boolean | Promise<boolean>, ms = 6000) => {
    for (const end = Date.now() + ms; Date.now() < end; await sleep(50)) if (await ok()) return true;
    return false;
  };
  /** The shell in front, at that place. */
  const at = (h: string | RegExp, ms?: number) => until(() => d.hub.get().route === "/" && (typeof h === "string" ? hash() === h : h.test(hash())), ms);
  /** An app inside the shell: its frame, once its page is there. */
  const app = async (ref: string, has = "body *"): Promise<WebFrameMain | null> => {
    d.openKey(`app:${ref}`);
    if (!(await at(`/app/${ref}`))) return null;
    let frame: WebFrameMain | null = null;
    // The apps opened before stay in the page, hidden: their frames have no width.
    await until(async () => {
      for (const f of page()?.mainFrame.frames ?? []) {
        const shown = await within(f.executeJavaScript(`innerWidth > 0 && !!document.querySelector(${JSON.stringify(has)})`).catch(() => false), 1000);
        if (shown === true) frame = f;
      }
      return frame !== null;
    });
    return frame;
  };
  /** That app's own tab once it is in front and loaded. */
  const tabOf = async (ref: string): Promise<WebContents | undefined> => {
    const id = `app:${ref}`;
    await until(() => d.hub.get().route === `/app/${encodeURIComponent(id)}` && d.views.tab(conn, id)?.view.webContents.isLoading() === false);
    return d.views.tab(conn, id)?.view.webContents;
  };
  /** That app in a tab of its own beside the shell, as the button in its head opens it. */
  const ownTab = async (ref: string, has?: string): Promise<WebContents | undefined> => {
    if (!(await app(ref, has))) return undefined;
    await cdpClick(page()!, OWN_TAB);
    return tabOf(ref);
  };
  /** A person's click in the app's frame. */
  const clickIn = async (frame: WebFrameMain, sel: string) => {
    const r = (await within(frame.executeJavaScript(`(() => { const r = document.querySelector(${JSON.stringify(sel)})?.getBoundingClientRect(); return r ? [r.left + r.width / 2, r.top + r.height / 2] : null; })()`), 3000)) as [number, number] | null;
    const box = (await js("(() => { const r = document.querySelector('.sh-kept:not([hidden]) iframe.sh-frame')?.getBoundingClientRect(); return r ? [r.left, r.top] : null; })()")) as [number, number] | null;
    return Array.isArray(r) && Array.isArray(box) ? cdpClick(page()!, [box[0] + r[0], box[1] + r[1]]) : false;
  };
  /** A person's click on a link of the shell's page that asks for a new tab, as one in a conversation does. */
  const link = async (href: string) => {
    await js(`(() => { const a = document.createElement('a'); a.id = 'drive-open'; a.href = ${JSON.stringify(href)}; a.target = '_blank'; a.rel = 'noopener noreferrer'; a.textContent = 'open'; a.style.cssText = 'position:fixed;left:40%;top:40%;z-index:99999;padding:20px;background:#fff'; document.body.append(a); })()`);
    const clicked = await cdpClick(page()!, "#drive-open");
    await js("document.getElementById('drive-open')?.remove()");
    return clicked;
  };
  /** The view of the client's own settings over the shell's Settings page. */
  const settingsView = () => webContents.getAllWebContents().find((x) => isSettingsUrl(x.getURL()));
  return { page, js, hash, until, at, app, ownTab, tabOf, clickIn, link, settingsView };
}
