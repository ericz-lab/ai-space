/**
 * `bun desktop/electron/dev/screenshots.ts [<out dir>] [--lang=zh|en] [--only=<regex>] [--packaged=<exe>] [--built]`: build, then
 * save a PNG of each page and state against the fake Space (dev/fake-space.ts): the first launch,
 * the Space's shell, in full screen (`--full-screen-layout`: a hidden run cannot go full screen, so
 * the top is drawn as in it, without the traffic lights) and at a zoom of 125 %, an app inside it and in
 * a tab of its own (and the bar in an app's colour), each built-in, the access layer's sign-in, the
 * Space's own sign-in, an unreachable Space, the client's settings (each section in the shell's
 * Settings, in English and Chinese, and as the window's own page with no Space); in light and dark, and
 * with the Windows and Linux bars.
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
import release from "../../../package.json";
import { buildElectron } from "../build.ts";
import { CLIENT_SECTIONS } from "../src/shared/client-settings.ts";
import { ELSEWHERE_FLAGS, startElsewhere } from "./fake-elsewhere.ts";
import { type FakeMode, startFakeSpace } from "./fake-space.ts";
import { captureTargets } from "./fake-voice.ts";
import { stubPayload, stubRelease } from "./stub-payload.ts";

const HERE = resolve(import.meta.dir, "..");
const argv = process.argv.slice(2);
const arg = (n: string) => argv.find((a) => a.startsWith(`--${n}=`))?.slice(n.length + 3);
const out = resolve(argv.find((a) => !a.startsWith("--")) ?? join(HERE, "dist", "shots"));
const lang = arg("lang") ?? "en";
const only = arg("only") ? new RegExp(arg("only")!) : null;
// `--packaged=<the app's executable>` draws with a packaged build (package.ts --dir) instead of building.
const packaged = arg("packaged");
// `--built` draws with the build that is there, so several runs with an `--only` each can go side by side.
// AI_SPACE_MINIFY=0 keeps the bundles readable (with AI_SPACE_CONSOLE=1, page errors name their line).
if (!packaged && !argv.includes("--built")) await buildElectron({ minify: process.env.AI_SPACE_MINIFY !== "0" });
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
  /** The Space lists an app of another machine, on a site of its own behind an access layer (dev/fake-elsewhere.ts). */
  elsewhere?: boolean;
  /** The Space's Server is from before the shell, so the window shows the panel this client carries. */
  older?: boolean;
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
  localSpace?: {
    info: Record<string, unknown>;
    version?: string;
    answering?: boolean;
    /** The payload's install.sh, instead of one that waits. */
    install?: string;
    /** A release installed here (a stub's folder), and what its `service start` does: the fake Space comes up, nothing answers, or it fails. */
    start?: "up" | "never" | "fails";
    /** The saved Space is this one, on a port nothing listens on until it is started (with `mode: "down"`). */
    saved?: boolean;
  };
  /** The fake Space stops this long (ms) after the run begins. */
  stops?: number;
  /** Every answer of the fake Space waits this long (ms), as a Space farther away than loopback. */
  latency?: number;
};

/** The id of the run's saved Space. */
const SAVED = "5F0E8C2A-1B7D-4E2A-9C61-0D6A3B9E7F10";

function freePort(): number {
  const s = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: () => new Response() });
  const p = s.port!;
  s.stop(true);
  return p;
}

async function shot(name: string, s: Shot): Promise<void> {
  if (only && !only.test(name)) return;
  const mode = s.mode ?? "ready";
  const elsewhere = s.elsewhere ? await startElsewhere() : null;
  const here = s.localSpace;
  let fake = (mode === "none" && !here?.answering) || mode === "down" ? null : startFakeSpace({ mode: mode === "none" ? "ready" : mode, local: !!s.local, appOrigin: !!s.appOrigin, files: !!s.files, shell: !s.older, ...(elsewhere ? { more: [elsewhere.app] } : {}), ...(s.latency ? { latency: s.latency } : {}) });
  if (fake && s.targets) fake.voice.targets = captureTargets(s.targets);
  const userData = await mkdtemp(join(tmpdir(), "ai-space-shot-"));
  /** The port of this computer's Space: never 8700, where the person's own may listen. */
  const port = fake ? Number(new URL(fake.url).port) : here?.start || here?.saved ? freePort() : 1;
  const timers: ReturnType<typeof setInterval>[] = [];
  try {
    if (mode !== "none") {
      const url = fake?.url ?? `http://127.0.0.1:${port}`;
      const conns = [{ id: SAVED, name: here?.saved ? "This Mac" : mode === "down" ? "Home Server" : "Studio", url, isDefault: true }];
      if (s.two) conns.push({ id: "A1B2C3D4-0000-4000-8000-000000000002", name: "Office", url: "https://office.example.invalid", isDefault: false });
      await Bun.write(join(userData, "config", "connections.json"), JSON.stringify(conns, null, 2));
    }
    // The saved Space was seen to be this computer's own Server before (src/shared/local-space.ts `seenOwn`).
    const settings = here?.saved && here.start ? { features: { "local-space": { own: [SAVED] } }, ...s.settings } : s.settings;
    if (settings) await Bun.write(join(userData, "config", "desktop-settings.json"), JSON.stringify(settings));
    const localEnv: Record<string, string> = {};
    const localFlags: string[] = [];
    if (here) {
      const info = join(userData, "local-info.json");
      const prefix = join(userData, "prefix");
      if (here.start) await stubRelease(prefix);
      const say = (now: object = {}) => Bun.write(info, JSON.stringify({ ok: true, workspace: "/Users/you/.ai-space", port: here.start || here.saved ? port : 8700, logs: "", ...here.info, ...(here.start ? { prefix, root: join(prefix, "current") } : {}), ...now }));
      await say();
      if (s.stops) timers.push(setTimeout(() => (fake?.stop(), void say({ running: false })), s.stops));
      localFlags.push(`--payload=${await stubPayload(userData, { ...(here.version ? { version: here.version } : {}), ...(here.install ? { install: here.install } : {}) })}`);
      if (here.answering || here.start || here.saved) localFlags.push(`--local-ports=${port}`);
      const began = join(userData, "service-start");
      localEnv.AI_SPACE_SHOT_START = began;
      if (here.start === "fails") localEnv.AI_SPACE_SHOT_START_FAILS = "1";
      if (here.start === "up") timers.push(setInterval(() => void Bun.file(began).exists().then((yes) => void (yes && !fake && ((fake = startFakeSpace({ port })), say({ running: true })))), 200));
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
        ...(elsewhere ? ELSEWHERE_FLAGS : []),
        ...(s.extra ?? []),
      ],
      { stdout: "inherit", stderr: process.env.AI_SPACE_CONSOLE === "1" ? "inherit" : "pipe", env: { ...process.env, AI_SPACE_LOGIN_DRY: "1", ...localEnv } },
    );
    const code = await p.exited;
    if (code !== 0) console.error(`[shot] ${name} exited ${code}`, p.stderr instanceof ReadableStream ? (await new Response(p.stderr).text()).slice(-2000) : "");
  } finally {
    for (const t of timers) clearInterval(t);
    fake?.stop();
    elsewhere?.stop();
    await rm(userData, { recursive: true, force: true });
  }
}

for (const theme of ["light", "dark"] as const) {
  // This copy carries nothing to install (a development run).
  await shot(`first-launch-no-payload-${theme}`, { mode: "none", theme });
  if (process.platform !== "win32") {
    const PREFIX = "/Users/you/.local/share/ai-space";
    const managed = (version: string, running = true) => ({ installed: true, running, root: `${PREFIX}/current`, source: "release", prefix: PREFIX, release: { version, commit: "shot" }, logs: "/Users/you/.ai-space/logs/space.log" });
    const nothing = { installed: false, running: false };
    await shot(`first-launch-${theme}`, { mode: "none", theme, localSpace: { info: nothing } });
    await shot(`first-launch-remote-${theme}`, { mode: "none", theme, drive: "first-launch-remote", localSpace: { info: nothing } });
    await shot(`first-launch-starting-${theme}`, { mode: "none", theme, wait: 2500, localSpace: { info: managed(release.version, false), start: "never" } });
    await shot(`first-launch-start-failed-${theme}`, { mode: "none", theme, wait: 2500, localSpace: { info: managed(release.version, false), start: "fails" } });
    await shot(`first-launch-source-${theme}`, { mode: "none", theme, wait: 2500, localSpace: { info: { installed: true, running: false, root: "/Users/you/.ai-space/core", source: "checkout" } } });
    await shot(`first-launch-unknown-${theme}`, { mode: "none", theme, wait: 2500, localSpace: { info: { installed: true, running: false, root: "/opt/ai-space", source: "unknown" } } });
    await shot(`first-launch-failed-${theme}`, { mode: "none", theme, drive: "first-launch-failed", localSpace: { info: nothing, install: `#!/bin/bash\necho "ai-space ${release.version} (shot) in /Users/you/.local/share/ai-space/releases/${release.version}"\necho "ai-space ${release.version} did not come up; the log is /Users/you/.ai-space/logs/space.log" >&2\nexit 3\n` } });
    await shot(`first-launch-removed-${theme}`, { mode: "none", theme, drive: "first-launch-removed", localSpace: { info: nothing, answering: true } });
    // The saved Space is this computer's own and does not run.
    const own = (start: "up" | "never" | "fails") => ({ info: managed(release.version, false), start, saved: true });
    await shot(`own-down-${theme}`, { mode: "down", theme, localSpace: own("never") });
    await shot(`own-down-details-${theme}`, { mode: "down", theme, drive: "own-down-details", localSpace: own("never") });
    await shot(`own-down-starting-${theme}`, { mode: "down", theme, drive: "own-down-starting", localSpace: own("never") });
    await shot(`own-down-failed-${theme}`, { mode: "down", theme, drive: "own-down-failed", localSpace: own("fails") });
    await shot(`own-down-start-${theme}`, { mode: "down", theme, drive: "own-down-start", localSpace: own("up") });
    await shot(`own-silent-${theme}`, { mode: "down", theme, wait: 2500, localSpace: { ...own("never"), info: managed(release.version) } });
    await shot(`settings-local-space-silent-${theme}`, { theme, route: "/settings/local-space", wait: 2000, localSpace: { info: managed(release.version) } });
    await shot(`own-down-line-${theme}`, { theme, drive: "own-down-line", stops: 9000, localSpace: { info: managed(release.version), start: "never" } });
    await shot(`own-down-other-${theme}`, { mode: "down", theme, drive: "own-down-other", localSpace: { info: { installed: true, running: false, root: "/Users/you/.ai-space/core", source: "checkout" }, saved: true } });
    await shot(`first-launch-installing-${theme}`, { mode: "none", theme, drive: "first-launch-install", localSpace: { info: nothing } });
    await shot(`settings-local-space-running-${theme}`, { theme, route: "/settings/local-space", wait: 2000, localSpace: { info: managed(release.version), answering: true } });
    await shot(`settings-local-space-stopped-${theme}`, { theme, route: "/settings/local-space", wait: 2000, localSpace: { info: managed(release.version, false) } });
    await shot(`settings-local-space-update-${theme}`, { theme, route: "/settings/local-space", wait: 2000, localSpace: { info: managed("0.5.12"), version: release.version, answering: true } });
    await shot(`settings-local-space-source-${theme}`, { theme, route: "/settings/local-space", wait: 2000, localSpace: { info: { installed: true, running: true, root: "/Users/you/.ai-space/core", source: "checkout", logs: "/Users/you/.ai-space/logs/space.log" }, answering: true } });
    await shot(`settings-local-space-none-${theme}`, { theme, route: "/settings/local-space", wait: 2000, localSpace: { info: { installed: false, running: false } } });
  }
  await shot(`home-${theme}`, { theme, two: true });
  await shot(`home-full-screen-${theme}`, { theme, extra: ["--full-screen-layout"] });
  // An app inside the shell, and in a tab of its own beside it.
  await shot(`app-${theme}`, { theme, open: "app:notes", wait: 2500 });
  await shot(`app-tab-${theme}`, { theme, drive: "shell-tab-notes" });
  // The bar in an app's colour: a warm theme-color (Ledger), a dark one (Habits).
  await shot(`app-tab-warm-${theme}`, { theme, drive: "shell-tab-ledger" });
  await shot(`app-tab-dark-tint-${theme}`, { theme, drive: "shell-tab-habits" });
  // An app that turns itself dark 1.5 s after load, with no navigation (Todo): the bar has followed it.
  await shot(`app-tab-self-theme-${theme}`, { theme, drive: "shell-tab-ai-todo", wait: 2500 });
  // Each built-in in its place in the shell (`--open=builtin:<name>`).
  for (const b of ["settings", "inbox", "shortcuts", "terminal", "store", "orders"]) await shot(`builtin-${b}-${theme}`, { theme, open: `builtin:${b}`, wait: 3000 });
  await shot(`signin-access-${theme}`, { theme, mode: "access" });
  await shot(`signin-builtin-${theme}`, { theme, mode: "builtin" });
  // The client's own settings with no Space to show them (none saved; one out of reach): the window's own Settings page.
  for (const l of ["en", "zh"] as const) {
    await shot(`settings-alone-none-${theme}-${l}`, { theme, lang: l, mode: "none", route: "/settings/connections", wait: 1500 });
    await shot(`settings-alone-down-${theme}-${l}`, { theme, lang: l, mode: "down", route: "/settings/local-space", wait: 2500 });
  }
  await shot(`settings-voice-on-${theme}`, { theme, route: "/settings/voice", wait: 2500, settings: { features: { voice: { dictation: true, notes: true } } } });
}
await shot("home-zoom-125", { extra: ["--zoom=1.25"] });
await shot("home-full-screen-zoom-125", { extra: ["--zoom=1.25", "--full-screen-layout"] });
await shot("app-tab-warm-full-screen", { drive: "shell-tab-ledger", extra: ["--full-screen-layout"] });
await shot("unreachable", { mode: "down" });
await shot("signin-page", { mode: "access", route: "/signin", wait: 2500 });
for (const platform of ["win32", "linux"] as const) {
  await shot(`home-${platform}`, { platform });
  await shot(`home-${platform}-dark`, { platform, theme: "dark" });
  await shot(`home-${platform}-maximized`, { platform, drive: "maximize" });
  await shot(`app-tab-warm-${platform}`, { platform, drive: "shell-tab-ledger" });
  await shot(`app-tab-dark-tint-${platform}`, { platform, drive: "shell-tab-habits" });
  await shot(`first-launch-${platform}`, { platform, mode: "none" });
  await shot(`settings-voice-${platform}`, { platform, route: "/settings/voice", wait: 2500, settings: { features: { voice: { dictation: true, notes: true } } } });
}
// A Wayland session's Settings › Voice (`--lang=zh` for Chinese): the portal's shortcuts bound, and no portal (the --note command).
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
// The Space's shell (src/main/drive/shell.ts): every way in and out, the sign-ins, and its places.
await shot("drive-shell", { drive: "shell", appOrigin: true, theme: "settings", lang: "settings", settings: { language: "en", appearance: "system" } });
await shot("drive-shell-signin-builtin", { mode: "builtin", drive: "shell-signin-builtin" });
await shot("drive-shell-signin-access", { mode: "access", drive: "shell-signin-access" });
await shot("drive-shell-signin-both", { mode: "both", drive: "shell-signin-both" });
await shot("drive-shell-signin-late", { mode: "access", drive: "shell-signin-late" });
await shot("drive-shell-offline", { drive: "shell-offline" });
await shot("drive-shell-elsewhere", { drive: "shell-elsewhere", elsewhere: true });
await shot("shell-elsewhere-signin-zh", { lang: "zh", drive: "shell-studio/desk", elsewhere: true });
await shot("drive-shell-mic", { drive: "shell-mic", extra: ["--fake-media=denied"] });
for (const state of ["away", "unreachable"]) await shot(`shell-${state}`, { drive: `shell-${state}` });
for (const theme of ["light", "dark"] as const) for (const place of ["decks", "tabs", "client-settings"]) await shot(`shell-${place}-${theme}`, { appOrigin: true, theme, drive: `shell-${place}` });
for (const place of ["home", "settings", "client-settings", "inbox"]) await shot(`shell-${place}-zh`, { lang: "zh", drive: `shell-${place}` });
// Each section of the client's settings in the shell's Settings page, and the narrowest window.
for (const theme of ["light", "dark"] as const)
  for (const l of ["en", "zh"] as const)
    for (const id of CLIENT_SECTIONS) await shot(`shell-client-${id}-${theme}-${l}`, { theme, lang: l, drive: `shell-client-${id}`, two: id === "connections" });
for (const state of ["add", "remove"]) await shot(`shell-client-${state}-zh`, { lang: "zh", drive: `shell-client-${state}`, two: true });
for (const id of ["connections", "voice"]) await shot(`shell-client-${id}-narrow`, { lang: "zh", drive: `shell-client-${id}`, size: "820x620" });
await shot("shell-narrow", { drive: "shell-home", size: "820x620" });
for (const platform of ["win32", "linux"] as const) await shot(`shell-tabs-${platform}`, { platform, drive: "shell-tabs" });
// On a Linux phone (`--phone`): the whole window is the page, and the sheet has what the bar has elsewhere.
const PHONE: Shot = { size: "419x936", extra: ["--phone"] };
for (const theme of ["light", "dark"] as const) {
  for (const place of ["home", "talk", "drawer", "all", "settings", "client-settings", "client-connections", "client-downloads", "inbox", "notes", "tab-ledger", "sheet", "tab-sheet"]) await shot(`phone-${place}-${theme}`, { ...PHONE, theme, lang: "zh", two: true, drive: `shell-${place}` });
  for (const b of ["store", "terminal", "orders", "shortcuts"]) await shot(`phone-${b}-${theme}`, { ...PHONE, theme, lang: "zh", open: `builtin:${b}`, wait: 3000 });
  await shot(`phone-first-launch-${theme}`, { ...PHONE, theme, lang: "zh", mode: "none" });
  await shot(`phone-unreachable-${theme}`, { ...PHONE, theme, lang: "zh", mode: "down" });
  await shot(`phone-signin-access-${theme}`, { ...PHONE, theme, lang: "zh", mode: "access" });
  await shot(`phone-signin-page-${theme}`, { ...PHONE, theme, lang: "zh", mode: "access", route: "/signin", wait: 2500 });
  await shot(`phone-signin-builtin-${theme}`, { ...PHONE, theme, lang: "zh", mode: "builtin" });
}
for (const place of ["home", "talk", "drawer", "notes", "client-settings"]) await shot(`phone-${place}-landscape`, { ...PHONE, size: "936x419", lang: "zh", drive: `shell-${place}` });
// The same by finger, and a Linux computer, which keeps its bar.
await shot("drive-phone", { ...PHONE, two: true, drive: "phone" });
await shot("drive-phone-not", { platform: "linux", drive: "phone-not" });
// A Server from before the shell: the panel this client carries still opens (`/classic` on a Space with the shell is in drive-shell).
await shot("drive-older", { older: true, drive: "older" });
await shot("drive-terminal", { drive: "terminal" });
await shot("drive-voice", { drive: "voice", extra: ["--fake-media"] });
// Every built-in from every way in, in both languages (by ids, not by names).
for (const l of ["en", "zh"] as const) await shot(`drive-builtins-${l}`, { drive: "builtins", lang: l });
// The client's settings with no Space to show them: none saved, out of reach, signed out.
for (const mode of ["none", "down", "access"] as const) await shot(`drive-settings-alone-${mode}`, { mode, drive: "settings-alone", wait: 300 });
await shot("drive-inbox", { drive: "inbox" });
// Click on a built-in → its page's first frame, first open and again, with every answer 300 ms late.
await shot("drive-timing", { drive: "timing", latency: 300 });
await shot("drive-popups", { drive: "popups", appOrigin: true });
await shot("drive-leave", { drive: "leave" });
await shot("drive-downloads", { drive: "downloads", files: true, appOrigin: true });
for (const theme of ["light", "dark"] as const) {
  for (const state of ["running", "failed", "toast", "saved"]) await shot(`downloads-${state}-${theme}`, { theme, files: true, drive: `downloads-${state}`, wait: 300 });
  await shot(`settings-downloads-open-list-${theme}`, { theme, route: "/settings/downloads", wait: 2500, settings: { features: { downloads: { openList: true, ask: true } } } });
}
// The language, from a client saved in Chinese and from one on the system's.
await shot("drive-language-zh", { drive: "language", lang: "settings", settings: { language: "zh" } });
await shot("drive-language-system", { drive: "language", lang: "settings" });
await shot("drive-theme", { drive: "theme", theme: "settings", settings: { appearance: "light" } });
await shot("drive-direct-local", { drive: "direct-local", local: true, extra: ["--fake-media"] });
console.log(`[shots] ${out}`);
