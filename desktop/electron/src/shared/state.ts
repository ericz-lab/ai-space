/**
 * What the main process tells the window: one state object, sent whole whenever it changes
 * (src/main/state.ts coalesces the changes of one tick). The window draws from it and asks for
 * changes over the bridge; it keeps no copy of its own. A feature adds its own part under
 * `features.<name>` with `ctx.state.feature(name, value)`.
 */
import type { Connection } from "../core/connections.ts";
import type { SpaceState } from "../core/check.ts";
import type { InstallStage, LocalKind } from "../core/first-launch.ts";
import type { LoadProblem } from "./app-view.ts";
import type { PanelLook } from "./panel-look.ts";
import type { LiveView } from "./live.ts";
import type { Lang } from "./i18n.ts";
import type { Platform } from "./platform.ts";
import type { Settings } from "./settings.ts";

export type { Connection, SpaceState };

/** `shell`: the Space's own page is the new shell; `classic`: an older Server, whose panel is the client's bundled copy. */
export type Front = "shell" | "classic";

/**
 * A Space's state as the window shows it, with when its last copy was read while it cannot be
 * reached. A sign-in is the access layer's (`via: "access"`, a redirect away: the window shows the
 * Space's own page in a view to sign in there) or the Space's own (`via: "space"`, a 401 or 403 from
 * the Space: the panel shows its own sign-in card in the frame).
 */
export type SpaceStatus = SpaceState & { lastKnownAt?: number; via?: "access" | "space" };

/** A page shown in a tab of the window: an app, or one of the panel's own pages. */
export type TabView = {
  /** `app:<id>` for an app of the catalogue, `page:<url>` for another page of the Space, `builtin:<name>` for a built-in's page of the panel, `chat:<agent>` for its chat page (src/shared/open.ts `pageTab`). */
  id: string;
  title: string;
  icon?: string;
  url: string;
  loading: boolean;
  canGoBack: boolean;
  canGoForward: boolean;
  problem: LoadProblem | null;
  /** A built-in's page, shown by the panel's own document (src/web/host-pages.ts), not a view of its own. */
  page?: boolean;
  /** An app tab's colour (`#rrggbb`), its page's `theme-color` or else its background: the bar takes it while the tab is in front (src/shared/tint.ts). */
  tint?: string;
  /** How the bar goes to `tint` when its page fades its own background (src/shared/tint.ts `TintFade`); none: at once, as the page. */
  tintFade?: { ms: number; ease: string };
};

export type FirstLaunchView =
  | { phase: "looking" }
  /** `local`: who has this computer's Space (core's `classifyLocal`); `bundled`: this copy carries a Server it can install; `detail`: the unit's directory; `silent`: the client's own Server runs and does not answer. */
  | { phase: "choose"; found: boolean; local?: LocalKind; silent?: boolean; bundled?: boolean; detail?: string }
  /** `starting`: the managed Server was stopped and is started first. */
  | { phase: "connecting"; starting?: boolean }
  | { phase: "installing"; progress: number; starting: boolean; stage?: InstallStage }
  /**
   * `payload`: no usable Server in this copy; `failed`: the installer's exit code; `silent`: installed, not answering;
   * `start`: the managed Server did not start; `hangs`: it runs, but did not answer in time.
   */
  | { phase: "failed"; reason: "payload" | "failed" | "silent" | "start" | "hangs"; code?: number; tail: string[] };

/**
 * The window as the bar draws around it: full screen (macOS hides the traffic lights, so the bar
 * leaves no room for them), maximized (Windows and Linux show Restore), and the page's zoom (the
 * bar keeps its size in screen points, level with the traffic lights).
 */
export type WindowView = { fullScreen: boolean; maximized: boolean; zoom: number };

export type ClientState = {
  brand: string;
  version: string;
  platform: Platform;
  /** This computer is a phone (docs/electron-desktop.md#on-a-linux-phone): no bar, and a sheet with what it had. */
  phone: boolean;
  /** That sheet is open. */
  sheet: boolean;
  lang: Lang;
  dark: boolean;
  settings: Settings;
  /** Launch at login only remembers the choice (a development build). */
  loginDry: boolean;
  connections: Connection[];
  selected?: string;
  /**
   * What the window shows: `/` the Space's panel, `/app/<tab id>` a tab, `/signin` the Space's own
   * sign-in page, `/settings/<section>` the client's own settings while no Space can show its
   * Settings page (src/shared/client-settings.ts), `/welcome` the first launch; features add theirs
   * (src/renderer/routes.tsx).
   */
  route: string;
  status: Record<string, SpaceStatus>;
  live: Record<string, LiveView>;
  /** The selected Space's tabs. */
  tabs: TabView[];
  /** Which front end each Space has (src/main/monitor.ts); none while nothing has said. */
  fronts: Record<string, Front | undefined>;
  /** With the new shell: its page of the selected Space (docs/electron-desktop.md#a-space-with-the-new-shell). */
  shell?: TabView | undefined;
  /** That page draws the window's top itself, so there is no bar (docs/electron-desktop.md#one-head). */
  shellHead: boolean;
  /** Each such page's look, for the window to wear (a panel frame reports its own, panel-reports.ts). */
  looks: Record<string, PanelLook>;
  firstLaunch: FirstLaunchView;
  /** Bumped to make the selected Space's panel load again (after a sign-in, Reload). */
  panelEpoch: Record<string, number>;
  /**
   * A tab's view is in front, over the panel: the panel's frame is hidden then (not removed, so
   * nothing in it starts over), and shown again before the view leaves (src/main/views.ts).
   */
  covered: boolean;
  /**
   * The tab whose view is on screen: the one in front, or the one leaving while the panel under it
   * draws (`covered` false then). The bar keeps its colour until the view has gone, so the bar and
   * the page under it change in the same frame (src/shared/tint.ts `barTint`).
   */
  onScreen: string | null;
  window: WindowView;
  features: Record<string, unknown>;
};
