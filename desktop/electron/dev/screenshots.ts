/**
 * `bun desktop/electron/dev/screenshots.ts [<out dir>] [--lang=zh|en] [--only=<regex>] [--packaged=<exe>]`: build, then
 * save a PNG of each page and state against the fake Space (dev/fake-space.ts): the first launch,
 * the panel's home screen, its second screen and the library (left of home), the bar in
 * full screen (`--full-screen-layout`: a hidden run cannot go full screen, so the bar is drawn as in
 * it, without the traffic lights) and at a zoom of 125 %, an app's tab (and the bar in an app's colour), each built-in's tab, the access layer's sign-in, the Space's own
 * sign-in, an unreachable Space, the client's settings (each section in the Settings tab, in English
 * and Chinese, and as the window's own page with no Space); in light and dark, and with the Windows and Linux bars.
 * Quick Chat's window is drawn on its own (`--quick-chat-shot`): empty, with a draft, a streaming
 * reply, an approval card, a reply, and the agent list. Quick Order's box likewise
 * (`--quick-order-shot`, the stand-in screen as its picture, sent on through the editor): with the
 * picture and words, without a picture (Screen Recording not allowed), sending, kept, failed, on
 * a Space without Orders, and with 2 and 4 places to send to (Orders or an app picked); and its screenshot editor with sample marks on a mock app; in light,
 * dark and Chinese. The permission helper's panel (macOS) likewise (`--permission-helper-shot`):
 * for each permission, on each side of a made-up System Settings, allowed, and allowed but for a
 * restart.
 *
 * Every run is hidden (no window shown, no focus taken, no Dock icon: src/main/index.ts) and keeps
 * all its files in a throwaway `--user-data` folder; the first launch asks only an unused port
 * (`--local-ports`), never this computer's own Space, and saves downloads into that folder too
 * (`--downloads`), never this computer's Downloads. The default out dir is dist/shots.
 */
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { buildElectron } from "../build.ts";
import { CLIENT_SECTIONS } from "../src/shared/client-settings.ts";
import { type FakeMode, startFakeSpace } from "./fake-space.ts";
import { captureTargets } from "./fake-voice.ts";
import { stubPayload } from "./stub-payload.ts";

const HERE = resolve(import.meta.dir, "..");
const argv = process.argv.slice(2);
const arg = (n: string) => argv.find((a) => a.startsWith(`--${n}=`))?.slice(n.length + 3);
const out = resolve(argv.find((a) => !a.startsWith("--")) ?? join(HERE, "dist", "shots"));
const lang = arg("lang") ?? "en";
const only = arg("only") ? new RegExp(arg("only")!) : null;
// `--packaged=<the app's executable>` draws with a packaged build (package.ts --dir) instead of building.
const packaged = arg("packaged");
// AI_SPACE_MINIFY=0 keeps the bundles readable (with AI_SPACE_CONSOLE=1, page errors name their line).
if (!packaged) await buildElectron({ minify: process.env.AI_SPACE_MINIFY !== "0" });
// The build empties dist/ first (the default out dir is inside it), so the folder is made after it.
await mkdir(out, { recursive: true });

const electron = packaged ?? String(require(join(HERE, "node_modules", "electron", "index.js")));
/** Quick Order's box in each of its states, and its screenshot editor with sample marks (src/main/features/quick-order.ts `shot`). */
const QUICK_ORDER_STATES = ["idle", "denied", "sending", "kept", "failed", "no-orders", "editor"];
/** And with a choice of whom it goes to: how many, and the state (`-other`: the second one picked). */
const QUICK_ORDER_CHOICES: [number, string][] = [[2, "idle"], [2, "idle-other"], [2, "empty-other"], [2, "kept-other"], [4, "idle"], [4, "failed-other"], [4, "sending-other"]];
/** The permission helper's panel in each of its states (src/main/features/permission-helper.ts `shot`). */
const PERMISSION_HELPER_STATES = ["accessibility", "screen", "left", "below", "allowed", "restart"];
/** A port nothing listens on: the first launch finds no Space there. */
const NO_SPACE = "1";

type Shot = {
  mode?: FakeMode | "none" | "down";
  /** The run's language, else `--lang`'s; "settings": none forced, the saved one counts. */
  lang?: "en" | "zh" | "settings";
  /** The appearance forced for the run; "settings" forces none (Preferences › Appearance decides). */
  theme?: "light" | "dark" | "settings";
  platform?: "win32" | "linux";
  route?: string;
  page?: string;
  open?: string;
  wait?: number;
  /** A flow driven before the picture (src/main/drive/flows.ts `drive`). */
  drive?: string;
  /** A second saved Space (for the Space switcher). */
  two?: boolean;
  /** The Space runs on this computer, with an app on its own loopback port (fake-space.ts `local`). */
  local?: boolean;
  /** The fake Space has the package app Decks on an origin of its own (fake-space.ts `appOrigin`). */
  appOrigin?: boolean;
  /** The Space has the new shell (dev/fake-shell.ts). */
  shell?: boolean;
  /** The fake Space has the app Files, each way to download a file (dev/fake-files.ts). */
  files?: boolean;
  /** The window's size; 1280x800 when not given. */
  size?: string;
  /** More flags for the run. */
  extra?: string[];
  /** Saved client settings (config/desktop-settings.json). */
  settings?: Record<string, unknown>;
  /** A picture of Quick Chat in this state instead of the window (src/main/features/quick-chat.ts `shot`). */
  quickChat?: string;
  /** A picture of Quick Order's box in this state instead of the window (src/main/features/quick-order.ts `shot`). */
  quickOrder?: string;
  /** A picture of the permission helper's panel in this state instead of the window (src/main/features/permission-helper.ts `shot`). */
  permissionHelper?: string;
  /** How many places Quick Order can send to (dev/fake-voice.ts `captureTargets`); 1 when not given. */
  targets?: number;
  /**
   * This computer's Space, from a stub payload (dev/stub-payload.ts): what its `space service info`
   * says, the payload's version, and whether the fake Space answers as the local one.
   */
  localSpace?: { info: Record<string, unknown>; version?: string; answering?: boolean };
  /** Every answer of the fake Space waits this long (ms), as a Space farther away than loopback. */
  latency?: number;
};

async function shot(name: string, s: Shot): Promise<void> {
  if (only && !only.test(name)) return;
  const mode = s.mode ?? "ready";
  const fake = mode === "none" || mode === "down" ? null : startFakeSpace({ mode, local: !!s.local, appOrigin: !!s.appOrigin, files: !!s.files, shell: !!s.shell, ...(s.latency ? { latency: s.latency } : {}) });
  if (fake && s.targets) fake.voice.targets = captureTargets(s.targets);
  const userData = await mkdtemp(join(tmpdir(), "ai-space-shot-"));
  try {
    if (mode !== "none") {
      const url = fake?.url ?? "http://127.0.0.1:1";
      const conns = [{ id: "5F0E8C2A-1B7D-4E2A-9C61-0D6A3B9E7F10", name: mode === "down" ? "Home Server" : "Studio", url, isDefault: true }];
      if (s.two) conns.push({ id: "A1B2C3D4-0000-4000-8000-000000000002", name: "Office", url: "https://office.example.invalid", isDefault: false });
      await Bun.write(join(userData, "config", "connections.json"), JSON.stringify(conns, null, 2));
    }
    if (s.settings) await Bun.write(join(userData, "config", "desktop-settings.json"), JSON.stringify(s.settings));
    const localEnv: Record<string, string> = {};
    const localFlags: string[] = [];
    if (s.localSpace) {
      const info = join(userData, "local-info.json");
      await Bun.write(info, JSON.stringify({ ok: true, workspace: "/Users/you/.ai-space", port: 8700, logs: "", ...s.localSpace.info }));
      localFlags.push(`--payload=${await stubPayload(userData, s.localSpace.version ? { version: s.localSpace.version } : {})}`);
      if (s.localSpace.answering && fake) localFlags.push(`--local-ports=${new URL(fake.url).port}`);
      localEnv.AI_SPACE_SHOT_INFO = info;
      // The payload is unpacked under the run's own folder, removed with it.
      await mkdir(join(userData, "tmp"), { recursive: true });
      localEnv.TMPDIR = join(userData, "tmp");
    }
    const p = Bun.spawn(
      [
        electron,
        ...(packaged ? [] : [HERE]),
        `--screenshot=${join(out, `${name}.png`)}`,
        `--user-data=${userData}`,
        // Downloads go into the run's own folder, never this computer's Downloads.
        `--downloads=${join(userData, "Downloads")}`,
        ...(s.theme === "settings" ? [] : [`--theme=${s.theme ?? "light"}`]),
        ...(s.lang === "settings" ? [] : [`--lang=${s.lang ?? lang}`]),
        `--size=${s.size ?? "1280x800"}`,
        ...(localFlags.some((f) => f.startsWith("--local-ports=")) ? [] : [`--local-ports=${NO_SPACE}`]),
        ...localFlags,
        `--shot-wait=${s.quickChat || s.quickOrder || s.permissionHelper ? 60_000 : (s.wait ?? 1200)}`,
        ...(s.quickChat ? [`--quick-chat-shot=${s.quickChat}`] : []),
        ...(s.quickOrder ? [`--quick-order-shot=${s.quickOrder}`] : []),
        ...(s.permissionHelper ? [`--permission-helper-shot=${s.permissionHelper}`] : []),
        ...(s.route ? [`--route=${s.route}`] : []),
        ...(s.page ? [`--page=${s.page}`] : []),
        ...(s.open ? [`--open=${s.open}`] : []),
        ...(s.platform ? [`--platform=${s.platform}`] : []),
        ...(s.drive ? [`--drive=${s.drive}`] : []),
        ...(s.extra ?? []),
      ],
      { stdout: "inherit", stderr: process.env.AI_SPACE_CONSOLE === "1" ? "inherit" : "pipe", env: { ...process.env, AI_SPACE_LOGIN_DRY: "1", ...localEnv } },
    );
    const code = await p.exited;
    if (code !== 0) console.error(`[shot] ${name} exited ${code}`, p.stderr instanceof ReadableStream ? (await new Response(p.stderr).text()).slice(-2000) : "");
  } finally {
    fake?.stop();
    await rm(userData, { recursive: true, force: true });
  }
}

for (const theme of ["light", "dark"] as const) {
  await shot(`first-launch-${theme}`, { mode: "none", theme });
  if (process.platform !== "win32") {
    const PREFIX = "/Users/you/.local/share/ai-space";
    const managed = (version: string, running = true) => ({ installed: true, running, root: `${PREFIX}/current`, source: "release", prefix: PREFIX, release: { version, commit: "shot" }, logs: "/Users/you/.ai-space/logs/space.log" });
    await shot(`first-launch-installing-${theme}`, { mode: "none", theme, drive: "first-launch-install", localSpace: { info: { installed: false, running: false } } });
    await shot(`settings-local-space-running-${theme}`, { theme, route: "/settings/local-space", wait: 2000, localSpace: { info: managed("0.3.9"), answering: true } });
    await shot(`settings-local-space-stopped-${theme}`, { theme, route: "/settings/local-space", wait: 2000, localSpace: { info: managed("0.3.9", false) } });
    await shot(`settings-local-space-update-${theme}`, { theme, route: "/settings/local-space", wait: 2000, localSpace: { info: managed("0.3.8"), version: "0.3.9", answering: true } });
    await shot(`settings-local-space-source-${theme}`, { theme, route: "/settings/local-space", wait: 2000, localSpace: { info: { installed: true, running: true, root: "/Users/you/.ai-space/core", source: "checkout", logs: "/Users/you/.ai-space/logs/space.log" }, answering: true } });
    await shot(`settings-local-space-none-${theme}`, { theme, route: "/settings/local-space", wait: 2000, localSpace: { info: { installed: false, running: false } } });
  }
  await shot(`home-${theme}`, { theme, two: true });
  await shot(`library-${theme}`, { theme, page: "library", wait: 2500 });
  await shot(`screen-2-${theme}`, { theme, page: "2", wait: 2500 });
  await shot(`home-full-screen-${theme}`, { theme, extra: ["--full-screen-layout"] });
  await shot(`app-tab-${theme}`, { theme, open: "app:notes", wait: 2500 });
  // The bar in an app's colour: a warm theme-color (Ledger), a dark one (Habits).
  await shot(`app-tab-warm-${theme}`, { theme, open: "app:ledger", wait: 2500 });
  await shot(`app-tab-dark-tint-${theme}`, { theme, open: "app:habits", wait: 2500 });
  // An app that turns itself dark 1.5 s after load, with no navigation (Todo): the bar has followed it.
  await shot(`app-tab-self-theme-${theme}`, { theme, open: "app:ai-todo", wait: 4500 });
  // Each built-in as its tab: the panel's page in page mode on the client's origin (`--open=builtin:<name>`).
  for (const b of ["settings", "inbox", "shortcuts", "terminal", "store", "orders"]) await shot(`builtin-${b}-${theme}`, { theme, open: `builtin:${b}`, wait: 3000 });
  await shot(`signin-access-${theme}`, { theme, mode: "access" });
  await shot(`signin-builtin-${theme}`, { theme, mode: "builtin" });
  // The client's own settings: each section in the Settings tab (its group under the Space's own), in both languages.
  for (const l of ["en", "zh"] as const) {
    for (const id of ["connections", "local-space", "quick-chat", "quick-order", "voice", "floating-ball", "downloads", "notifications", "general", "desk-pet"])
      await shot(`settings-${id}-${theme}-${l}`, { theme, lang: l, route: `/settings/${id}`, wait: 2500, two: id === "connections" || id === "notifications" });
    // With no Space to show them (none saved; one out of reach): the window's own Settings page.
    await shot(`settings-alone-none-${theme}-${l}`, { theme, lang: l, mode: "none", route: "/settings/connections", wait: 1500 });
    await shot(`settings-alone-down-${theme}-${l}`, { theme, lang: l, mode: "down", route: "/settings/local-space", wait: 2500 });
  }
  await shot(`settings-voice-on-${theme}`, { theme, route: "/settings/voice", wait: 2500, settings: { features: { voice: { dictation: true, notes: true } } } });
}
await shot("home-zoom-125", { extra: ["--zoom=1.25"] });
await shot("home-full-screen-zoom-125", { extra: ["--zoom=1.25", "--full-screen-layout"] });
await shot("app-tab-warm-full-screen", { open: "app:ledger", wait: 2500, extra: ["--full-screen-layout"] });
await shot("unreachable", { mode: "down" });
await shot("signin-page", { mode: "access", route: "/signin", wait: 2500 });
for (const platform of ["win32", "linux"] as const) {
  await shot(`home-${platform}`, { platform });
  await shot(`home-${platform}-dark`, { platform, theme: "dark" });
  await shot(`library-${platform}`, { platform, page: "library", wait: 2500 });
  await shot(`home-${platform}-maximized`, { platform, drive: "maximize" });
  await shot(`app-tab-${platform}`, { platform, open: "app:notes", wait: 2500 });
  await shot(`app-tab-warm-${platform}`, { platform, open: "app:ledger", wait: 2500 });
  await shot(`app-tab-dark-tint-${platform}`, { platform, open: "app:habits", wait: 2500 });
  await shot(`first-launch-${platform}`, { platform, mode: "none" });
  await shot(`settings-voice-${platform}`, { platform, route: "/settings/voice", wait: 2500, settings: { features: { voice: { dictation: true, notes: true } } } });
}
// A Wayland session's Settings › Desktop Client › Voice (`--lang=zh` for Chinese): the portal's shortcuts bound, and no portal (the --note command).
for (const portal of ["bound", "unavailable"] as const)
  await shot(`settings-voice-wayland-${portal}`, { platform: "linux", route: "/settings/voice", wait: 2500, extra: ["--key-session=wayland", `--portal-shot=${portal}`], settings: { features: { voice: { dictation: true, notes: true } } } });
for (const theme of ["light", "dark"] as const) {
  for (const state of ["empty", "draft", "streaming", "approval", "replied", "picker"]) await shot(`quick-chat-${state}-${theme}`, { theme, quickChat: state, two: state === "picker" });
  for (const l of ["en", "zh"] as const) {
    const end = `${theme}${l === "zh" ? "-zh" : ""}`;
    for (const state of QUICK_ORDER_STATES) await shot(`quick-order-${state}-${end}`, { theme, lang: l, quickOrder: state });
    for (const [targets, state] of QUICK_ORDER_CHOICES) await shot(`quick-order-${targets}-targets-${state}-${end}`, { theme, lang: l, quickOrder: state, targets });
    if (process.platform === "darwin") for (const state of PERMISSION_HELPER_STATES) await shot(`permission-helper-${state}-${end}`, { theme, lang: l, permissionHelper: state });
  }
}
// The permission helper beside a made-up System Settings that moves and quits: it prints where it stands, and saves no picture.
if (process.platform === "darwin") await shot("drive-permission-helper", { permissionHelper: "drive" });
// Flows, driven as a person would, each ending in a picture of where it got to.
// The new shell as the panel (src/main/drive/shell.ts): every way in and out, the sign-ins, and its places.
await shot("drive-shell", { shell: true, drive: "shell", appOrigin: true, theme: "settings", lang: "settings", settings: { language: "en", appearance: "system" } });
await shot("drive-shell-signin-builtin", { shell: true, mode: "builtin", drive: "shell-signin-builtin" });
await shot("drive-shell-signin-access", { shell: true, mode: "access", drive: "shell-signin-access" });
await shot("drive-shell-offline", { shell: true, drive: "shell-offline" });
await shot("drive-shell-mic", { shell: true, drive: "shell-mic", extra: ["--fake-media=denied"] });
for (const state of ["away", "unreachable"]) await shot(`shell-${state}`, { shell: true, drive: `shell-${state}` });
for (const theme of ["light", "dark"] as const) for (const place of ["home", "decks", "tabs", "client-settings"]) await shot(`shell-${place}-${theme}`, { shell: true, appOrigin: true, theme, drive: `shell-${place}` });
for (const place of ["home", "settings", "client-settings", "inbox"]) await shot(`shell-${place}-zh`, { shell: true, lang: "zh", drive: `shell-${place}` });
// Each section of the client's settings in the shell's Settings page, and the narrowest window.
for (const theme of ["light", "dark"] as const)
  for (const l of ["en", "zh"] as const)
    for (const id of CLIENT_SECTIONS) await shot(`shell-client-${id}-${theme}-${l}`, { shell: true, theme, lang: l, drive: `shell-client-${id}`, two: id === "connections" });
for (const state of ["add", "remove"]) await shot(`shell-client-${state}-zh`, { shell: true, lang: "zh", drive: `shell-client-${state}`, two: true });
for (const id of ["connections", "voice"]) await shot(`shell-client-${id}-narrow`, { shell: true, lang: "zh", drive: `shell-client-${id}`, size: "820x620" });
await shot("shell-narrow", { shell: true, drive: "shell-home", size: "820x620" });
for (const platform of ["win32", "linux"] as const) await shot(`shell-tabs-${platform}`, { shell: true, platform, drive: "shell-tabs" });
await shot("drive-signin-builtin", { mode: "builtin", drive: "signin-builtin" });
await shot("drive-signin-access", { mode: "access", drive: "signin-access" });
await shot("drive-signin-both", { mode: "both", drive: "signin-both" });
await shot("drive-signin-late", { mode: "access", drive: "signin-late" });
await shot("drive-panel-commands", { drive: "panel-commands" });
await shot("drive-terminal", { drive: "terminal" });
await shot("drive-voice", { drive: "voice", extra: ["--fake-media"] });
// Every built-in from every way in, in both languages (tiles and checks go by ids, not by names).
for (const l of ["en", "zh"] as const) await shot(`drive-builtins-${l}`, { mode: "builtin", drive: "builtins", lang: l });
// The client's settings: every way in, each section, a switch and a choice end to end, deep links, the bridge's reach.
for (const l of ["en", "zh"] as const) await shot(`drive-settings-${l}`, { drive: "settings", lang: l, wait: 300 });
// And with no Space to show them: none saved, out of reach, signed out.
for (const mode of ["none", "down", "access"] as const) await shot(`drive-settings-alone-${mode}`, { mode, drive: "settings-alone", wait: 300 });
await shot("drive-inbox", { drive: "inbox" });
// Click on a built-in's tile → its page's first frame, first open and again, with every answer 300 ms late.
await shot("drive-timing", { drive: "timing", latency: 300 });
await shot("drive-popups", { drive: "popups", appOrigin: true });
await shot("drive-downloads", { drive: "downloads", files: true, appOrigin: true });
for (const theme of ["light", "dark"] as const) {
  for (const state of ["running", "failed", "toast", "saved"]) await shot(`downloads-${state}-${theme}`, { theme, files: true, drive: `downloads-${state}`, wait: 300 });
  await shot(`settings-downloads-open-list-${theme}`, { theme, route: "/settings/downloads", wait: 2500, settings: { features: { downloads: { openList: true, ask: true } } } });
}
await shot("drive-screens", { drive: "screens" });
// The language, from a client saved in Chinese and from one on the system's.
await shot("drive-language-zh", { drive: "language", lang: "settings", settings: { language: "zh" } });
await shot("drive-language-system", { drive: "language", lang: "settings" });
await shot("drive-theme", { drive: "theme", theme: "settings", settings: { appearance: "light" } });
await shot("drive-direct-local", { drive: "direct-local", local: true, extra: ["--fake-media"] });
console.log(`[shots] ${out}`);
