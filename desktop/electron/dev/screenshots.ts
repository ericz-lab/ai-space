/**
 * `bun desktop/electron/dev/screenshots.ts <out dir> [--lang zh|en] [--real]`: build, then save a
 * PNG of every page and state, against the fake Space (dev/fake-space.ts) in each of its modes.
 * `--real` also shots home, All and the first thing's detail against this machine's Space
 * (read-only: it only opens pages).
 */
import { mkdir } from "node:fs/promises";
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

async function shot(name: string, args: { route?: string; theme?: "light" | "dark"; url?: string; platform?: "win32" | "linux" }) {
  const env: Record<string, string> = { ...(process.env as Record<string, string>) };
  if (args.url) env.AI_SPACE_URL = args.url;
  else delete env.AI_SPACE_URL;
  const p = Bun.spawn([electron, HERE, `--screenshot=${join(out, `${name}.png`)}`, `--theme=${args.theme ?? "light"}`, `--lang=${lang}`, `--route=${args.route ?? "/"}`, "--size=1280x800", ...(args.platform ? [`--platform=${args.platform}`] : [])], { env, stdout: "inherit", stderr: "ignore" });
  await p.exited;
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
await shot("fake-settings-placeholder", { url: full.url, route: "/settings" });
full.stop();

for (const mode of ["empty", "signin", "unsupported", "error", "not-a-space"] as const) {
  const s = fake(mode);
  await shot(`fake-${mode}`, { url: s.url });
  if (mode === "empty") await shot("fake-empty-dark", { url: s.url, theme: "dark" });
  s.stop();
}
// Nothing listens there: "not found on this computer".
await shot("fake-not-found", { url: "http://127.0.0.1:9" });

if (argv.includes("--real")) {
  for (const theme of ["light", "dark"] as const) {
    await shot(`real-home-${theme}`, { theme });
    await shot(`real-all-${theme}`, { theme, route: "/all" });
  }
}
console.log(out);
