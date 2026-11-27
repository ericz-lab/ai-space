/**
 * `bun desktop/electron/dev/screenshots.ts <out dir> [--lang zh|en] [--real]`: build, then save a
 * PNG of every page and state, against the fake Space (dev/fake-space.ts) in each of its modes.
 * `--real` also shots home, All and the first thing's detail against this machine's Space
 * (read-only: it only opens pages). Each run keeps its settings and caches in a throwaway folder
 * (`--user-data`), so nothing is written to the app's own.
 */
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { buildElectron } from "../build.ts";
import { type FakeMode, startFakeSpace } from "./fake-space.ts";

const HERE = resolve(import.meta.dir, "..");
const argv = process.argv.slice(2);
const out = resolve(argv.find((a) => !a.startsWith("--")) ?? join(HERE, "dist", "shots"));
const lang = argv.includes("--lang") ? argv[argv.indexOf("--lang") + 1]! : "zh";
await mkdir(out, { recursive: true });
await buildElectron();

const electron = join(HERE, "node_modules", ".bin", "electron");

type ShotArgs = { route?: string; theme?: "light" | "dark"; url?: string; platform?: "win32" | "linux"; capsule?: string; hook?: string; settings?: Record<string, unknown> };

async function shot(name: string, args: ShotArgs) {
  const env: Record<string, string> = { ...(process.env as Record<string, string>) };
  if (args.url) env.AI_SPACE_URL = args.url;
  else delete env.AI_SPACE_URL;
  const userData = await mkdtemp(join(tmpdir(), "ai-space-shot-"));
  if (args.settings) await Bun.write(join(userData, "settings.json"), JSON.stringify(args.settings));
  const p = Bun.spawn(
    [
      electron,
      HERE,
      `--screenshot=${join(out, `${name}.png`)}`,
      `--theme=${args.theme ?? "light"}`,
      `--lang=${lang}`,
      `--route=${args.route ?? "/"}`,
      "--size=1280x800",
      `--user-data=${userData}`,
      ...(args.platform ? [`--platform=${args.platform}`] : []),
      ...(args.capsule ? [`--capsule=${args.capsule}`] : []),
      ...(args.hook ? [`--shot-hook=${args.hook}`] : []),
    ],
    { env, stdout: "inherit", stderr: "ignore" },
  );
  await p.exited;
  await rm(userData, { recursive: true, force: true });
}

const fake = (mode: FakeMode) => startFakeSpace({ mode });

const full = fake("full");
for (const theme of ["light", "dark"] as const) {
  await shot(`fake-home-${theme}`, { url: full.url, theme });
  await shot(`fake-all-${theme}`, { url: full.url, theme, route: "/all" });
  await shot(`fake-detail-result-${theme}`, { url: full.url, theme, route: "/thing/14" });
  await shot(`fake-detail-confirm-${theme}`, { url: full.url, theme, route: "/thing/11" });
}
await shot("fake-home-windows", { url: full.url, platform: "win32" });
await shot("fake-detail-result-linux-dark", { url: full.url, platform: "linux", theme: "dark", route: "/thing/14" });
await shot("fake-detail-question", { url: full.url, route: "/thing/16" });
await shot("fake-detail-working", { url: full.url, route: "/thing/12" });
await shot("fake-detail-failed", { url: full.url, route: "/thing/15" });
for (const theme of ["light", "dark"] as const) {
  await shot(`fake-scheduled-${theme}`, { url: full.url, theme, route: "/scheduled" });
  await shot(`fake-apps-${theme}`, { url: full.url, theme, route: "/apps" });
  await shot(`fake-settings-keys-${theme}`, { url: full.url, theme, route: "/settings/keys" });
  for (const state of ["listening", "toggle", "typing", "typing-nospeech", "typing-mic", "review", "sending", "error", "offline", "unsupported", "not-heard"]) {
    await shot(`capsule-${state}-${theme}`, { url: full.url, theme, capsule: state });
  }
}
for (const section of ["general", "voice", "look", "device", "advanced", "about"]) await shot(`fake-settings-${section}`, { url: full.url, route: `/settings/${section}` });
// The Space from the settings (no AI_SPACE_URL): a remote address where nothing answers.
await shot("fake-settings-device-remote", { route: "/settings/device", settings: { space: { kind: "remote", url: "https://127.0.0.1:9" } } });
await shot("fake-settings-keys-no-hook", { url: full.url, route: "/settings/keys", hook: "permission" });
await shot("fake-settings-keys-wayland", { url: full.url, route: "/settings/keys", hook: "wayland", platform: "linux" });
await shot("fake-settings-keys-toggle", { url: full.url, route: "/settings/keys", settings: { pressMode: "toggle", reviewBeforeSend: true } });
await shot("fake-home-toggle", { url: full.url, settings: { pressMode: "toggle", hotkey: "Control+Shift+K" } });
full.stop();

const noSpeech = startFakeSpace({ speech: "none" });
await shot("fake-settings-voice-no-speech", { url: noSpeech.url, route: "/settings/voice" });
noSpeech.stop();

for (const mode of ["empty", "signin", "unsupported", "error", "not-a-space"] as const) {
  const s = fake(mode);
  await shot(`fake-${mode}`, { url: s.url });
  if (mode === "empty") {
    await shot("fake-empty-dark", { url: s.url, theme: "dark" });
    await shot("fake-scheduled-empty", { url: s.url, route: "/scheduled" });
    await shot("fake-apps-empty", { url: s.url, route: "/apps" });
  }
  if (mode === "signin" || mode === "unsupported") {
    await shot(`fake-scheduled-${mode}`, { url: s.url, route: "/scheduled" });
    await shot(`fake-apps-${mode}`, { url: s.url, route: "/apps" });
  }
  s.stop();
}
// Nothing listens there: "not found on this computer".
await shot("fake-not-found", { url: "http://127.0.0.1:9" });
await shot("fake-scheduled-offline", { url: "http://127.0.0.1:9", route: "/scheduled" });

if (argv.includes("--real")) {
  for (const theme of ["light", "dark"] as const) {
    await shot(`real-home-${theme}`, { theme });
    await shot(`real-all-${theme}`, { theme, route: "/all" });
    await shot(`real-scheduled-${theme}`, { theme, route: "/scheduled" });
    await shot(`real-apps-${theme}`, { theme, route: "/apps" });
  }
}
console.log(out);
