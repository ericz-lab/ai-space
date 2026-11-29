/**
 * `bun desktop/electron/dev/ornament-shots.ts [<out dir>] [--lang=zh|en] [--only=<regex>]`: build,
 * then save a PNG of each state of the desktop ornaments against the fake Space
 * (dev/fake-space.ts), in light and dark, on a neutral backdrop the page draws behind (their
 * windows are transparent):
 *
 *   ball-idle, ball-dial, ball-hover (a section under the pointer), ball-empty (Design Studio left
 *   empty in Preferences, pointed at), ball-drag (a picture dragged over Keep)
 *   pet-<mood> for idle, working, waiting, error, done and sleep
 *   ball-quick-chat-click, ball-quick-chat-drop: driven, Quick Chat opened by a click on Keep and by a
 *   picture dropped on Todo (`[drive] ok|fail`: its agent, the thumbnail, beside the ball)
 *
 * Every run is hidden as dev/screenshots.ts's are (`--screenshot`: no window shown, no focus
 * taken, no Dock icon) and keeps its files in a throwaway `--user-data` folder. The default out
 * dir is dist/shots/ornaments.
 */
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { buildElectron } from "../build.ts";
import { type FakeMood, startFakeSpace } from "./fake-space.ts";

const HERE = resolve(import.meta.dir, "..");
const argv = process.argv.slice(2);
const arg = (n: string) => argv.find((a) => a.startsWith(`--${n}=`))?.slice(n.length + 3);
const out = resolve(argv.find((a) => !a.startsWith("--")) ?? join(HERE, "dist", "shots", "ornaments"));
const lang = arg("lang") ?? "en";
const only = arg("only") ? new RegExp(arg("only")!) : null;
// The build empties dist/ first, so the folder is made after it.
await buildElectron();
await mkdir(out, { recursive: true });

const electron = join(HERE, "node_modules", ".bin", process.platform === "win32" ? "electron.cmd" : "electron");
const CONN = "5F0E8C2A-1B7D-4E2A-9C61-0D6A3B9E7F10";

async function shot(name: string, kind: "ball" | "pet", state: string, o: { theme: "light" | "dark"; mood?: FakeMood; slots?: string[] }): Promise<void> {
  if (only && !only.test(name)) return;
  const fake = startFakeSpace({ mood: o.mood ?? "idle" });
  const userData = await mkdtemp(join(tmpdir(), "ai-space-ornament-"));
  try {
    await Bun.write(join(userData, "config", "connections.json"), JSON.stringify([{ id: CONN, name: "Studio", url: fake.url, isDefault: true }], null, 2));
    if (o.slots) await Bun.write(join(userData, "config", "desktop-settings.json"), JSON.stringify({ features: { floatingBall: { enabled: true, slots: { [CONN]: o.slots } } } }));
    const file = join(out, `${name}.png`);
    const p = Bun.spawn(
      [
        electron,
        HERE,
        // The main window's own screenshot keeps the run hidden; the ornament's picture is taken and the run ends first.
        `--screenshot=${join(userData, "main.png")}`,
        "--shot-wait=60000",
        `--ornament-shot=${kind}:${state}`,
        `--ornament-out=${file}`,
        `--user-data=${userData}`,
        `--theme=${o.theme}`,
        `--lang=${lang}`,
        "--local-ports=1",
      ],
      { stdout: "inherit", stderr: process.env.AI_SPACE_CONSOLE === "1" ? "inherit" : "pipe", env: { ...process.env, AI_SPACE_LOGIN_DRY: "1" } },
    );
    const timer = setTimeout(() => p.kill(), 40_000);
    const code = await p.exited;
    clearTimeout(timer);
    if (code !== 0) console.error(`[shot] ${name} exited ${code}`, p.stderr instanceof ReadableStream ? (await new Response(p.stderr).text()).slice(-2000) : "");
  } finally {
    fake.stop();
    await rm(userData, { recursive: true, force: true });
  }
}

for (const theme of ["light", "dark"] as const) {
  for (const state of ["idle", "dial", "hover", "drag"]) await shot(`ball-${state}-${theme}`, "ball", state, { theme });
  await shot(`ball-empty-${theme}`, "ball", "empty", { theme, slots: ["", "", "", "-"] });
  for (const mood of ["idle", "working", "waiting", "error", "done", "sleep"] as const) await shot(`pet-${mood}-${theme}`, "pet", mood, { theme, mood });
}
// Driven: a click on a section and a picture dropped on one open Quick Chat beside the ball (`[drive] ok|fail`).
await shot("ball-quick-chat-click", "ball", "quick-chat-click", { theme: "light" });
await shot("ball-quick-chat-drop", "ball", "quick-chat-drop", { theme: "light" });
console.log(`[shots] ${out}`);
