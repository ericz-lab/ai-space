/**
 * The developer flags (also in a packaged build; they only change what this process shows or where
 * it keeps its files):
 *
 *   --user-data=<dir>      every file of the client and of Electron there (src/shared/paths.ts)
 *   --route=<route>        open on a page: /, /panel, /app/<tab id>, /chat/<agent>, /settings/<section>
 *   --page=<id>            the panel's page: library, home, or a screen by its number (1 is home)
 *   --open=<key>           once the catalogue is in, open this entry (`app:<id>`, `builtin:<name>`)
 *   --theme=light|dark     force the appearance
 *   --lang=zh|en           force the language
 *   --platform=win32|linux draw the window as on that system (its title bar), for screenshots
 *   --phone                draw and behave as on a Linux phone (docs/electron-desktop.md#on-a-linux-phone), with
 *                          --size=419x936 for its screen; a real one is recognised without it
 *   --size=<w>x<h>         the window's size
 *   --zoom=<f>             the window page's zoom (0.5–3), to draw the bar at another zoom
 *   --full-screen-layout   draw the bar as in full screen (no traffic lights on macOS) without
 *                          entering it: a hidden screenshot run cannot go full screen
 *   --screenshot=<file>    draw hidden, save a PNG of the window there, quit
 *   --shot-wait=<ms>       how long a screenshot waits after the page says it has drawn (default 800)
 *   --drive=<name>         with --screenshot: drive the window through a flow first and print what
 *                          happened (`[drive] ok|fail …`): shell and shell-* (its
 *                          sign-ins, the Space away, a place or an app's tab for a picture), older (a
 *                          Server from before the shell), terminal, voice (with --fake-media),
 *                          direct-local, theme, language (without --lang), builtins, inbox, timing,
 *                          popups, leave, downloads (and downloads-<running|failed|toast|saved> for their
 *                          pictures), settings-alone, maximize, preview, bar-tint and flicker (both
 *                          record the window: dev/bar-tint.ts, dev/flicker.ts)
 *   --selftest             a run checks the window's life, the tray, the menus, links and a
 *                          second launch, prints `[selftest] ok|fail …` and quits (dev/lifecycle.ts)
 *   --fake-media           a made-up microphone (Chromium's fake device), granted without asking the
 *                          system: the voice flow records without a person or a permission prompt;
 *                          `--fake-media=denied`: the made-up system refuses it
 *   --local-ports=<p,…>    the ports the first launch asks on this computer instead of the workspace's
 *   --payload=<dir>        the Server payload (an archive and its payload.json) to install from, instead
 *                          of the one in the package's resources/space/ (a development run has none:
 *                          desktop/electron/build/space/<os>-<arch>/ after a package, or a stub's folder)
 *   --downloads=<dir>      save downloads there instead of the folder Settings names (a test run
 *                          never writes into the real Downloads folder)
 *   --update-from=<url>    look for a newer client there instead of at the releases (laid out as the
 *                          mirror is: latest/manifest.json, v<version>/<file>; https, or http on this computer)
 *   --update-every=<ms>    how often it looks, the first time included (default: soon after the start,
 *                          then every four hours)
 *   --update-probe         only prove that this client can start here, print a line and quit: the
 *                          version before runs it so before it offers it (src/main/update/probe.ts)
 *   --devtools             allow the developer tools (View menu)
 *   --hidden               start in the tray, no window (launch at login passes it)
 *   --quick-chat           open Quick Chat (also given to the running client: a second start passes it on)
 *   --quick-chat-shot=<s>  with --screenshot: the picture is of Quick Chat, driven to a state first
 *                          (empty, typed, streaming, approval, picker)
 *   --quick-order          take a screenshot and open Quick Order's box (also given to the running
 *                          client: a second start passes it on)
 *   --quick-order-shot=<s> with --screenshot: the picture is of Quick Order's box in a state (idle,
 *                          denied, sending, kept, failed, no-orders; the stand-in screen, never the real one),
 *                          or of its screenshot editor with sample marks (editor)
 *   --permission-helper-shot=<s>  with --screenshot: the picture is of the permission helper's panel
 *                          (macOS) in a state (accessibility, screen, left, below, allowed, restart),
 *                          beside a made-up System Settings; drive: it follows that window and leaves with it
 *
 * Not developer flags: `--dictate` toggles voice input and `--note` a spoken note (features/voice.ts);
 * `--livedesk` is Live Desk's shortcut (features/livedesk.ts: start, interrupt, twice to end);
 * `--livedesk-recordable` lets screen recordings show its overlay for this run, whatever Settings say
 * (a demo video, the dev client).
 * Asked alone, at the first launch or a second one, they, `--quick-chat` and `--quick-order` leave the main window as
 * it is (`windowless`).
 */
import type { Platform } from "./platform.ts";

export type Flags = {
  userData?: string;
  route?: string;
  page?: string;
  open?: string;
  theme?: "light" | "dark";
  lang?: "zh" | "en";
  platform?: Platform;
  phone: boolean;
  size?: { width: number; height: number };
  zoom?: number;
  fullScreenLayout: boolean;
  screenshot?: string;
  shotWait: number;
  drive?: string;
  localPorts?: number[];
  payload?: string;
  downloads?: string;
  updateFrom?: string;
  updateEvery?: number;
  updateProbe: boolean;
  devtools: boolean;
  hidden: boolean;
  fakeMedia: boolean;
  /** `--fake-media=denied`: the made-up system keeps it. */
  fakeMicDenied: boolean;
  selftest: boolean;
  dictate: boolean;
  note: boolean;
  liveDesk: boolean;
  liveDeskRecordable: boolean;
  quickChat: boolean;
  quickChatShot?: string;
  quickOrder: boolean;
  quickOrderShot?: string;
  permissionHelperShot?: string;
};

export function parseFlags(argv: readonly string[]): Flags {
  const value = (name: string) => {
    const a = argv.find((x) => x.startsWith(`--${name}=`));
    return a === undefined ? undefined : a.slice(name.length + 3);
  };
  const has = (name: string) => argv.includes(`--${name}`);
  const theme = value("theme");
  const lang = value("lang");
  const platform = value("platform");
  const size = /^(\d{3,5})x(\d{3,5})$/.exec(value("size") ?? "");
  const ports = (value("local-ports") ?? "")
    .split(",")
    .map((p) => Number(p.trim()))
    .filter((p) => Number.isInteger(p) && p > 0 && p < 65536);
  const wait = Number(value("shot-wait"));
  const zoom = Number(value("zoom"));
  return {
    ...(value("user-data") ? { userData: value("user-data") } : {}),
    ...(value("route") ? { route: value("route") } : {}),
    ...(value("page") ? { page: value("page") } : {}),
    ...(value("open") ? { open: value("open") } : {}),
    ...(theme === "light" || theme === "dark" ? { theme } : {}),
    ...(lang === "zh" || lang === "en" ? { lang } : {}),
    ...(platform === "win32" || platform === "linux" || platform === "darwin" ? { platform } : has("phone") ? { platform: "linux" } : {}),
    phone: has("phone"),
    ...(size ? { size: { width: Number(size[1]), height: Number(size[2]) } } : {}),
    ...(Number.isFinite(zoom) && zoom >= 0.5 && zoom <= 3 ? { zoom } : {}),
    fullScreenLayout: has("full-screen-layout"),
    ...(value("screenshot") ? { screenshot: value("screenshot") } : {}),
    shotWait: Number.isFinite(wait) && wait >= 0 ? wait : 800,
    ...(value("drive") ? { drive: value("drive") } : {}),
    ...(value("local-ports") !== undefined ? { localPorts: ports } : {}),
    ...(value("payload") ? { payload: value("payload") } : {}),
    ...(value("downloads") ? { downloads: value("downloads") } : {}),
    ...(value("update-from") ? { updateFrom: value("update-from") } : {}),
    ...(Number(value("update-every")) >= 100 ? { updateEvery: Number(value("update-every")) } : {}),
    updateProbe: has("update-probe"),
    devtools: has("devtools"),
    hidden: has("hidden"),
    fakeMedia: has("fake-media") || value("fake-media") === "denied",
    fakeMicDenied: value("fake-media") === "denied",
    selftest: has("selftest"),
    dictate: has("dictate"),
    note: has("note"),
    liveDesk: has("livedesk"),
    liveDeskRecordable: has("livedesk-recordable"),
    quickChat: has("quick-chat"),
    ...(/^[a-z-]{1,32}$/.test(value("quick-chat-shot") ?? "") ? { quickChatShot: value("quick-chat-shot") } : {}),
    quickOrder: has("quick-order"),
    ...(/^[a-z-]{1,32}$/.test(value("quick-order-shot") ?? "") ? { quickOrderShot: value("quick-order-shot") } : {}),
    ...(/^[a-z-]{1,32}$/.test(value("permission-helper-shot") ?? "") ? { permissionHelperShot: value("permission-helper-shot") } : {}),
  };
}

/**
 * A launch that asks only for what has a window of its own or none, `--dictate` (voice input),
 * `--note` (a spoken note), `--livedesk` (Live Desk), `--quick-chat` or `--quick-order`, with no `aispace://` link, `--route` or `--open` beside it: it shows no main
 * window (at the first launch the window is made hidden), so dictated words go into the app in
 * front and Quick Chat and Quick Order open alone.
 */
export function windowless(argv: readonly string[]): boolean {
  const f = parseFlags(argv);
  return (f.dictate || f.note || f.liveDesk || f.quickChat || f.quickOrder) && !f.route && !f.open && !argv.some((a) => /^aispace:/i.test(a));
}
