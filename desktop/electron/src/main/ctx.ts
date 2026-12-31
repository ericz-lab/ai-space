/**
 * What a feature gets (desktop/electron/README.md#adding-a-feature). A feature is one file under
 * src/main/features/ exporting a `Feature`, listed once in src/main/features/index.ts; its
 * `register(ctx)` runs once the app is ready, before the window opens. Everything a feature needs
 * of the client is here, so a feature touches no other main-process file.
 */
import type { BrowserWindow } from "electron";
import type { Credential } from "../core/pairing.ts";
import type { Back } from "../core/update.ts";
import type { LiveView } from "../shared/live.ts";
import type { Flags } from "../shared/flags.ts";
import type { Key, Lang, Vars } from "../shared/i18n.ts";
import type { ClientSection } from "../shared/client-settings.ts";
import type { Channel, Result } from "../shared/ipc.ts";
import type { OpenAction } from "../shared/open.ts";
import type { Dirs } from "../shared/paths.ts";
import type { Platform } from "../shared/platform.ts";
import type { Settings, SettingsPatch } from "../shared/settings.ts";
import type { ShellSay } from "../shared/shell-page.ts";
import type { ClientState } from "../shared/state.ts";
import type { Connections } from "./connections.ts";
import type { Handler } from "./ipc.ts";
import type { Leave } from "./leave.ts";
import type { LoginItem } from "./login.ts";
import type { Space } from "./spaces.ts";
import type { Views } from "./views.ts";

export type Feature = { name: string; register(ctx: Ctx): void | Promise<void> };

/** A command a menu item, the tray or a shortcut runs; another feature may hand it an argument (`commands.run(id, arg)`). */
export type Command = (arg?: unknown) => void | Promise<void>;

/**
 * A command in a Space's panel frame (src/main/panel-commands.ts): a window by its fragment (with
 * `front` it leaves the library for the screens first, so the window opens over the Panel), a key,
 * or a page: the library, home (the first screen), the screen shown last (`screens`), the previous
 * or next screen, a new one, or the n-th (`{screen: n}`, 1 is home).
 */
export type PanelCommand = { hash: string; front?: boolean } | { key: string; mod?: boolean } | { page: "library" | "home" | "screens" | "previous" | "next" | "new-screen" } | { screen: number };

export type Ctx = {
  brand: string;
  version: string;
  platform: Platform;
  /** This computer is a phone (src/main/linux/phone.ts). */
  phone: boolean;
  flags: Flags;
  dirs: Dirs;
  log(line: string): void;

  i18n: { lang(): Lang; t(key: Key, vars?: Vars): string };

  /** The client's preferences; a feature keeps its own values under its name. */
  settings: {
    get(): Settings;
    set(patch: SettingsPatch): Promise<Result<Settings>>;
    onChange(fn: (s: Settings, prev: Settings) => void): () => void;
    feature<T>(name: string): T | undefined;
    setFeature(name: string, value: unknown): Promise<void>;
  };
  loginItem: LoginItem;

  /** The saved Spaces (connections.json). */
  connections: Connections;

  /**
   * Each saved Space: its Electron session (cookies of its sign-in), `client` for the main process's
   * own calls to it (`get`, `send`; redirects and 401/403 mean "sign in"), `fetch` for anything
   * else through the same session, `monitor` for its state, apps and live counts.
   */
  spaces: {
    selected(): Space | undefined;
    get(connId: string): Space | undefined;
    all(): Space[];
    select(connId: string): void;
    /** Looks at the Space again (state, apps, live counts); all of them without an id. */
    refresh(connId?: string): Promise<void>;
    signOut(connId: string): Promise<void>;
    /** Its session emptied (sign-in, credential, storage, cache) and nothing else done: for a Space no longer saved, or about to be another one. */
    empty(connId: string): Promise<void>;
    /** The credential of a pairing, into the session of that Space alone (saved or about to be); false when it was not kept. */
    keepCredential(connId: string, url: string, c: Credential): Promise<boolean>;
    /** What that Space's page, the new shell, last said of its look and choices. */
    shellSay(connId: string): ShellSay | undefined;
    live(connId: string): LiveView;
    onChange(fn: (connId: string) => void): () => void;
  };

  windows: {
    main(): BrowserWindow | null;
    /** Shows the main window (made again if it was closed), on a route when given. */
    show(route?: string): void;
  };

  nav: {
    route(): string;
    go(route: string): void;
    /** What an open action does, done: a tab, the browser, a route, the panel. */
    perform(a: OpenAction, connId?: string): void;
    /** A link arriving from outside the pages (a notification, another program): its app (in the shell, or its tab), else the browser. */
    openUrl(url: string, connId?: string): void;
    /** The panel of the selected Space, shown, with a command run in it (a window by its fragment, a key, a page). */
    panel(cmd?: PanelCommand): void;
    /**
     * The client's own settings at a section (the last one shown when none is named): the Settings
     * tab of the Space on show, or the window's own Settings page with no Space to host them
     * (src/shared/client-settings.ts). A route `/settings/<id>` (or the older `/preferences/<id>`)
     * given to `go` or `windows.show` does the same.
     */
    settings(section?: ClientSection | null): void;
    /** At the start, before the window opens: the page the version before was left on for its update. */
    back(to: Back): void;
    /** The client's section on show (in the Settings tab in front, or the window's page), or null. */
    clientSection(): ClientSection | null;
  };

  /** The tabs of each Space (apps and the Space's other pages in WebContentsViews). */
  tabs: Views;

  ipc: { handle<C extends Channel>(channel: C, fn: Handler<C>): void };

  /** The window's state; a feature's own part under `features.<name>`. */
  state: { get(): ClientState; set(patch: Partial<ClientState>): void; feature(name: string, value: unknown): void; onChange(fn: (s: ClientState) => void): () => void };

  /** `aispace://` links (those that came before the app was ready are handed over first). One taker. */
  links: { onLink(fn: (link: string) => void): void };

  /** The computer woke, or is on another network: connections of before are likely dead. */
  network: { onBack(fn: () => void): void };

  /** What a restart of the client would cut off (a dictation, a Live Desk session): each feature says when it is under way. */
  busy: { add(under: () => boolean): void; now(): boolean };

  /** "Leave without saving?", for a page of a feature's own. */
  leave: Leave<BrowserWindow>;
  /** Quits once no page objects, or the person leaves those that do; `ready` runs right before, and false from it keeps the client running. */
  quit(ready?: () => boolean): Promise<void>;

  /** Commands by id, for the menu, the tray and the shortcuts. */
  commands: { register(id: string, fn: Command): void; run(id: string, arg?: unknown): void };
  /** A feature's own menu item, in one of the menus ("file", "space", "view", "window", "help"). */
  menu: { add(menu: string, item: { id: string; label: () => string; shortcut?: string }, run: Command): void; rebuild(): void };
};
