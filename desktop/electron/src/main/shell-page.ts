/**
 * The client and a page of the new shell in one of its views (src/main/views.ts), kept in step
 * without a bridge (src/shared/shell-page.ts): the client's light/dark mode and language go into the
 * page as it loads and when they change, the page's pet is hidden while the client has one of its
 * own, and what the page says of itself (its look, a mode or language picked there) comes back.
 */
import { type WebContents, WebContentsView } from "electron";
import type { ClientMic } from "../../../../src/web/mic.ts";
import { spaceOrigin } from "../shared/scheme.ts";
import { CARRIED_SCRIPT, carryScript, isPanelAddress, keptChoices, micScript, NO_PET_CSS, readSay, type ShellSay, type ShellWindow, takeScript, watchScript, windowScript } from "../shared/shell-page.ts";
import { framesScript, type ShellFrames } from "../shared/app-frames.ts";
import { type ShellUpdate, updateScript } from "../shared/update.ts";

export type ShellWants = { mode: "system" | "light" | "dark"; lang: "zh" | "en" | null; noPet: boolean };

export type FollowOptions = {
  space: string;
  connId: string;
  wants: () => ShellWants;
  /** The window's top, when this page is to draw it. */
  window: () => ShellWindow | null;
  /** Whether the system lets this client have the microphone. */
  mic: () => ClientMic;
  /** The client's next version, when one waits for a restart. */
  update: () => ShellUpdate | null;
  /** The apps on other sites this client signs in inside the page. */
  frames: () => ShellFrames;
  /** What the page says, first as it loads and then at each change; `picked`: what the person changed there since. */
  said: (say: ShellSay, picked: { mode?: ShellSay["mode"]; lang?: "zh" | "en"; voiceLang?: string }) => void;
};

/** The least time between two looks at a page that changes without pause. */
const EVERY_MS = 100;

export type Followed = { take(): void; top(): void; mic(): void; told(): void; frames(): void };

/**
 * What the person chose in this Space's bundled panel (its theme, its pet, how Develop is laid out):
 * kept by that page's own origin, which only a page there can read, so a file of the client's is
 * opened there for it, unseen.
 */
async function bundledChoices(connId: string): Promise<[string, string][]> {
  const view = new WebContentsView({ webPreferences: { sandbox: true, contextIsolation: true, nodeIntegration: false } });
  try {
    await view.webContents.loadURL(`${spaceOrigin(connId)}/_desktop/quick-chat.css`);
    return keptChoices(await view.webContents.executeJavaScript("Object.entries(localStorage)"));
  } catch {
    return [];
  } finally {
    // Gone already when the client quits meanwhile.
    (view.webContents as WebContents | undefined)?.close();
  }
}

export function followShell(wc: WebContents, o: FollowOptions): Followed {
  let doc = 0;
  /** What the client gave the page since the page last spoke. */
  let gave: ShellWants[] = [];
  let css: Promise<string> | null = null;
  const here = () => !wc.isDestroyed() && isPanelAddress(wc.getURL(), o.space);
  const pet = async (off: boolean) => {
    if (off === !!css) return;
    if (off) {
      css = wc.insertCSS(NO_PET_CSS);
      await css.catch(() => {});
      return;
    }
    const key = await css?.catch(() => "");
    css = null;
    if (key && !wc.isDestroyed()) await wc.removeInsertedCSS(key).catch(() => {});
  };
  const take = () => {
    if (!here()) return;
    const w = o.wants();
    gave.push(w);
    void wc.executeJavaScript(takeScript({ mode: w.mode, lang: w.lang })).catch(() => {});
    void pet(w.noPet);
  };
  const top = () => {
    if (here()) void wc.executeJavaScript(windowScript(o.window())).catch(() => {});
  };
  const mic = () => {
    if (here()) void wc.executeJavaScript(micScript(o.mic())).catch(() => {});
  };
  const told = () => {
    if (here()) void wc.executeJavaScript(updateScript(o.update())).catch(() => {});
  };
  const frames = () => {
    if (here()) void wc.executeJavaScript(framesScript(o.frames())).catch(() => {});
  };
  /** The first time the shell stands in for the bundled panel: what was chosen there comes along. */
  const carry = async () => {
    if ((await wc.executeJavaScript(CARRIED_SCRIPT).catch(() => true)) !== false) return;
    const kept = await bundledChoices(o.connId);
    if (!here()) return;
    await wc.executeJavaScript(carryScript(kept)).catch(() => {});
    take();
  };
  const listen = async (at: number) => {
    let last: unknown = null;
    let was: ShellSay | null = null;
    for (;;) {
      last = await wc.executeJavaScript(watchScript(last)).catch(() => null);
      if (at !== doc || last === null || wc.isDestroyed()) return;
      const say = readSay(last);
      if (!say) return;
      // A change to what the client itself gave meanwhile is not the person's in the page.
      const ours = gave;
      gave = [];
      const mode = was && say.mode !== was.mode && !ours.some((w) => w.mode === say.mode);
      const lang = was && say.lang && say.lang !== was.lang && !ours.some((w) => w.lang === say.lang);
      o.said(say, { ...(mode ? { mode: say.mode } : {}), ...(lang && say.lang ? { lang: say.lang } : {}), ...(was && say.voiceLang !== was.voiceLang ? { voiceLang: say.voiceLang } : {}) });
      was = say;
      await new Promise((r) => setTimeout(r, EVERY_MS));
    }
  };
  wc.on("did-navigate", () => {
    doc++;
    css = null;
    take();
    // Before the page first draws: an app it opens on would be a card for a moment, and a phone's page a computer's.
    frames();
    if (o.window()?.phone) top();
    if (here()) void carry();
  });
  wc.on("dom-ready", () => {
    if (!here()) return;
    top();
    mic();
    told();
    frames();
    void listen(doc);
  });
  return { take, top, mic, told, frames };
}
