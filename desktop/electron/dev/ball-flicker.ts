/**
 * `bun dev/ball-flicker.ts [--theme=light|dark] [--runs=<n>]` (`bun run ball-flicker`): the floating
 * ball's dial opened and closed as a resting pointer does, at the right edge of the screen (where the
 * dial opens shifted inwards), recorded as the screen shows it (src/main/features/ball-flicker.ts),
 * against the fake Space. Prints `[drive] ok|fail ball flicker` per run and exits 1 on a flash; each
 * run's frames (PNGs and frames.txt) go to dist/ball-flicker/<theme>-<n>/.
 *
 * It records the screen, so it needs a desktop and, on macOS, the screen-recording permission for
 * Electron: a local check, not one for CI. The ball shows for a few seconds a run; its files are in
 * a throwaway `--user-data` folder.
 */
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { buildElectron } from "../build.ts";
import { startFakeSpace } from "./fake-space.ts";

const HERE = resolve(import.meta.dir, "..");
const argv = process.argv.slice(2);
const arg = (n: string) => argv.find((a) => a.startsWith(`--${n}=`))?.slice(n.length + 3);
const themes = arg("theme") ? [arg("theme") as "light" | "dark"] : (["light", "dark"] as const);
const runs = Number(arg("runs") ?? 3);
await buildElectron();
const electron = String(require(join(HERE, "node_modules", "electron", "index.js")));
const CONN = "5F0E8C2A-1B7D-4E2A-9C61-0D6A3B9E7F10";

let failed = 0;
for (const theme of themes)
  for (let n = 1; n <= runs; n++) {
    const fake = startFakeSpace({});
    const userData = await mkdtemp(join(tmpdir(), "ai-space-ball-flicker-"));
    try {
      await Bun.write(join(userData, "config", "connections.json"), JSON.stringify([{ id: CONN, name: "Studio", url: fake.url, isDefault: true }]));
      const out = join(HERE, "dist", "ball-flicker", `${theme}-${n}`);
      await rm(out, { recursive: true, force: true });
      const p = Bun.spawn(
        [electron, HERE, `--screenshot=${join(userData, "main.png")}`, "--shot-wait=60000", "--ornament-shot=ball:flicker", `--ornament-out=${out}`, `--user-data=${userData}`, `--theme=${theme}`, "--lang=en", "--local-ports=1"],
        { stdout: "pipe", stderr: process.env.AI_SPACE_CONSOLE === "1" ? "inherit" : "pipe", env: { ...process.env, AI_SPACE_LOGIN_DRY: "1" } },
      );
      const timer = setTimeout(() => p.kill(), 40_000);
      const text = await new Response(p.stdout).text();
      const code = await p.exited;
      clearTimeout(timer);
      const line = text.split("\n").find((l) => l.startsWith("[drive]")) ?? `[drive] fail ball flicker: exited ${code} ${text.slice(-500)}`;
      console.log(`${theme}-${n} ${line}`);
      if (code !== 0 || !line.startsWith("[drive] ok")) failed++;
    } finally {
      fake.stop();
      await rm(userData, { recursive: true, force: true });
    }
  }
console.log(`[ball-flicker] ${failed ? `fail: ${failed} run(s)` : "ok"} (frames in dist/ball-flicker)`);
process.exit(failed ? 1 : 0);
