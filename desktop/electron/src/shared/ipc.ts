/**
 * The bridge between the window and the main process, typed in one place.
 *
 * `Invokes` lists every call the window can make (channel → its function type) and `Events` every
 * message the main process pushes. A feature declares its own channels in its own file, by merging
 * into these interfaces:
 *
 *   declare module "../ipc.ts" {
 *     interface Invokes { "inbox.mark": (thread: string, read: boolean) => Result<true> }
 *   }
 *
 * and handles them with `ctx.ipc.handle("inbox.mark", …)` (src/main/ipc.ts, which checks that the
 * call comes from the window's own page). The preload (src/preload/index.ts) passes any channel
 * whose name has the `<feature>.<call>` shape and nothing else: no `ipcRenderer`, no Node.
 */
import type { Rect } from "./app-view.ts";
import type { Connection } from "../core/connections.ts";
import type { Settings, SettingsPatch } from "./settings.ts";
import type { SectionItem, SettingsShow } from "./settings-view.ts";
import type { ClientState } from "./state.ts";

export type Result<T> = { ok: true; data: T } | { ok: false; error: string };

export type TabCommand = "back" | "forward" | "reload" | "browser" | "close";
export type WindowControl = "minimize" | "maximize" | "close";
export type PanelPageTo = "screens";
export type SpaceInput = { name: string; url: string };

export interface Invokes {
  "state.get": () => ClientState;
  "nav.go": (route: string) => void;
  /** The Space switcher's menu, drawn by the system under the point. */
  "space.menu": (x: number, y: number) => void;
  /** The phone's sheet (docs/electron-desktop.md#on-a-linux-phone), opened or closed. */
  "sheet.show": (open: boolean) => void;
  "space.select": (id: string) => void;
  "space.reload": () => void;
  /** Asks the Space again how it is, without loading its page again. */
  "space.look": () => void;
  "space.signIn": () => void;
  "space.signOut": (id: string) => Result<true>;
  /** The remote form's check: the address normalized, and the Space's own name when it gives one. */
  "connections.check": (url: string) => Result<{ url: string; name?: string }>;
  "connections.add": (input: SpaceInput) => Result<Connection>;
  "connections.update": (id: string, input: SpaceInput) => Result<Connection>;
  "connections.remove": (id: string) => Result<true>;
  "connections.setDefault": (id: string) => Result<true>;
  "settings.set": (patch: SettingsPatch) => Result<Settings>;
  /** The client's section a panel's Settings page shows now (null: none), src/renderer/panel/settings-host.tsx; the window's page adds that panel's Space. */
  "clientSettings.shown": (section: string | null, conn?: string) => void;
  /** The client's sections with their names and icons, as the window's page draws them: the new shell lists them (src/main/settings-view.ts). */
  "clientSettings.items": (items: SectionItem[]) => void;
  /** The settings view asks what to show, then says once it has drawn it. */
  "clientSettings.open": () => SettingsShow | null;
  "clientSettings.drawn": (turn: number) => void;
  /** Tab went past an end of the settings view: the keyboard goes back to the page around it. */
  "clientSettings.leave": (edge: "start" | "end") => void;
  /** A panel's `__panelHost.direct.confirm(targets)` (src/main/direct.ts): the ids of the Spaces whose direct site is this computer; the window's page adds that panel's Space first. */
  "direct.confirm": (conn: string, targets: unknown) => string[];
  /** Get Started: connects to this computer's Space, starts it, or installs the one the client carries. */
  "firstLaunch.connectLocal": () => void;
  /** Check Again: the same, but never installs. */
  "firstLaunch.again": () => void;
  /** The form for a Space on another computer opened or closed: this computer's is not opened over it. */
  "firstLaunch.elsewhere": (open: boolean) => void;
  "tabs.select": (id: string) => void;
  "tabs.command": (id: string, command: TabCommand) => void;
  /** Where the shown tab's page goes in the window (CSS px); null hides it. */
  "view.bounds": (rect: Rect | null) => void;
  /** The tab in front as a picture (src/main/views.ts `freeze`); its view stays in front until "view.frozen". */
  "view.freeze": () => string | null;
  /** The window's page drew the picture: the tab's view leaves the window until "view.thaw". */
  "view.frozen": () => void;
  /** The tab's view back in front of its picture; resolves once it is there. */
  "view.thaw": () => void;
  "window.control": (action: WindowControl) => void;
  /** A page of the selected Space's panel: the library, the screen shown last, a new screen, or the n-th (1 is home). */
  "panel.page": (to: PanelPageTo) => void;
  /** The light/dark mode the person picked in the panel's own Settings: the client's from now on. */
  "panel.mode": (mode: string) => void;
  "panel.lang": (lang: string) => void;
  /** The built-in pages open in a Space's panel and the one in front (src/web/host-pages.ts): the bar's tabs of them. */
  /** `doc`: the panel's document (its `performance.timeOrigin`); another one is the panel loaded again. */
  "pages.report": (conn: string, pages: { id: string; title: string; href: string }[], front: string | null, doc?: number) => void;
  "shell.openExternal": (url: string) => void;
  /** The page has drawn what a screenshot waits for. */
  "shot.ready": () => void;
}

export interface Events {
  state: ClientState;
  /** The settings view: another section to show, and the keyboard coming in at an end of it. */
  "clientSettings.show": SettingsShow;
  "clientSettings.enter": "start" | "end";
}

/**
 * Every push of `Events` by name, here and from the features' own declarations: the preload
 * (src/preload/index.ts) passes these and no other. A push added to `Events` and not listed here, or
 * listed and not in `Events`, does not compile.
 */
const EVENTS_LISTED: Record<keyof Events, true> = { state: true, preview: true, "clientSettings.show": true, "clientSettings.enter": true };
export const EVENTS: ReadonlySet<string> = new Set(Object.keys(EVENTS_LISTED));

export type Channel = keyof Invokes;

/** A channel's name: `<feature>.<call>`, letters, digits and dashes. */
export const isChannelName = (s: unknown): s is string => typeof s === "string" && s.length <= 64 && /^[a-z][a-zA-Z0-9-]*\.[a-zA-Z][a-zA-Z0-9.-]*$/.test(s);

/** An argument from the page that must be a string of a sane length (the page is untrusted input). */
export const isString = (v: unknown, max = 4096): v is string => typeof v === "string" && v.length <= max;

/** What the preload hands the window as `window.space`. */
export type Bridge = {
  invoke<C extends Channel>(channel: C, ...args: Parameters<Invokes[C]>): Promise<Awaited<ReturnType<Invokes[C]>>>;
  on<E extends keyof Events>(event: E, fn: (payload: Events[E]) => void): () => void;
};

export type { Rect, Settings };
