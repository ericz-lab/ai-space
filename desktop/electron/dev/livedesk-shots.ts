/**
 * `bun desktop/electron/dev/livedesk-shots.ts [<out dir>] [--only=<regex>]`: build, then save a PNG
 * of Live Desk's overlay (docs/electron-desktop.md#live-desk) after each step of a scripted session,
 * at 1440x900, in light and dark, English and Chinese:
 *
 *   starting, ready, listening, a user caption, thinking, the assistant's line streaming in three
 *   steps, acting, a pointer move, a click with its ring, an element's box with its label (also in
 *   the bottom right corner), typing, a note typing out and typed, the note replaced (typing and typed), a confirm card, paused, an error,
 *   closed: `livedesk-<nn>-<step>-<light|dark>[-zh].png`
 *
 * The steps are the Server's own messages (src/space/livedesk/types.ts `ServerMessage`) fed to the
 * client's session (src/main/livedesk.ts) through a scripted socket, so they take the path a real
 * session's do (src/main/drive/livedesk-shots.ts). The page draws a stand-in desktop behind (a light
 * window, a dark one and a grid every tenth of the screen).
 *
 * Every run is hidden as dev/screenshots.ts's are (`--screenshot`: no window shown, no focus taken,
 * no Dock icon, no single-instance lock, no global shortcut), keeps its files in a throwaway
 * `--user-data` folder against the fake Space (dev/fake-space.ts), opens no microphone and plays no
 * sound. The default out dir is dist/shots/livedesk.
 */
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { buildElectron } from "../build.ts";
import { startFakeSpace } from "./fake-space.ts";

const HERE = resolve(import.meta.dir, "..");
const argv = process.argv.slice(2);
const only = argv.find((a) => a.startsWith("--only="))?.slice(7);
const out = resolve(argv.find((a) => !a.startsWith("--")) ?? join(HERE, "dist", "shots", "livedesk"));
// The build empties dist/ first, so the folder is made after it.
await buildElectron();
await mkdir(out, { recursive: true });

const electron = String(require(join(HERE, "node_modules", "electron", "index.js")));
const CONN = "5F0E8C2A-1B7D-4E2A-9C61-0D6A3B9E7F10";

async function run(theme: "light" | "dark", lang: "en" | "zh"): Promise<boolean> {
  const name = `${theme}-${lang}`;
  if (only && !new RegExp(only).test(name)) return true;
  const fake = startFakeSpace({ mood: "idle" });
  const userData = await mkdtemp(join(tmpdir(), "ai-space-livedesk-"));
  try {
    await Bun.write(join(userData, "config", "connections.json"), JSON.stringify([{ id: CONN, name: "Studio", url: fake.url, isDefault: true }], null, 2));
    await Bun.write(join(userData, "config", "desktop-settings.json"), JSON.stringify({ menuBar: false }));
    const p = Bun.spawn(
      [
        electron,
        HERE,
        // The main window's own screenshot keeps the run hidden; the overlay's pictures are taken and the run ends first.
        `--screenshot=${join(userData, "main.png")}`,
        "--shot-wait=90000",
        `--livedesk-shots=${out}`,
        `--user-data=${userData}`,
        `--theme=${theme}`,
        `--lang=${lang}`,
        "--local-ports=1",
      ],
      { stdout: "pipe", stderr: "pipe", env: { ...process.env, AI_SPACE_DEV_DRIVE: "1", AI_SPACE_LOGIN_DRY: "1" } },
    );
    const timer = setTimeout(() => p.kill(), 120_000);
    const [stdout, stderr, code] = [await new Response(p.stdout).text(), await new Response(p.stderr).text(), await p.exited];
    clearTimeout(timer);
    const lines = stdout.split("\n").filter((l) => l.startsWith("[livedesk]"));
    const shots = lines.filter((l) => l.startsWith("[livedesk] shot ")).length;
    const failed = lines.filter((l) => l.startsWith("[livedesk] fail"));
    if (process.env.AI_SPACE_CONSOLE === "1") console.log(lines.join("\n"));
    const ok = code === 0 && shots > 0 && !failed.length;
    console.log(`[livedesk-shots] ${ok ? "ok" : "fail"} ${name}: ${shots} pictures${failed.length ? `, ${failed.join("; ")}` : ""}`);
    if (!ok) console.error(`exit ${code}\n${stderr.slice(-2000)}`);
    return ok;
  } finally {
    fake.stop();
    await rm(userData, { recursive: true, force: true });
  }
}

let ok = true;
for (const theme of ["light", "dark"] as const) for (const lang of ["en", "zh"] as const) ok = (await run(theme, lang)) && ok;
console.log(`[shots] ${out}`);
process.exit(ok ? 0 : 1);
