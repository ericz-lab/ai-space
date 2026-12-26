/**
 * `bun dev/bar-tint.ts [--theme=light|dark] [--packaged=<exe>]` (`bun run bar-tint`): the `bar-tint`
 * flow (src/main/drive/bar-tint.ts) against the fake Space: an app's own light/dark switch (at once and
 * with a fade) and the client's theme, each recorded frame by frame as the system draws the window,
 * with how long the page and the bar took and how far the bar was behind. Exits 1 when the bar lags.
 *
 * Like `bun run flicker` it records the window, out of sight, so it needs a desktop and, on macOS, the
 * screen-recording permission for Electron: a local check, not one for CI.
 */
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { buildElectron } from "../build.ts";
import { startFakeSpace } from "./fake-space.ts";

const HERE = resolve(import.meta.dir, "..");
const argv = process.argv.slice(2);
const arg = (n: string) => argv.find((a) => a.startsWith(`--${n}=`))?.slice(n.length + 3);
const packaged = arg("packaged");
if (!packaged) await buildElectron({ minify: process.env.AI_SPACE_MINIFY !== "0" });
const electron = packaged ?? String(require(join(HERE, "node_modules", "electron", "index.js")));
const fake = startFakeSpace({});
const userData = await mkdtemp(join(tmpdir(), "ai-space-bar-tint-"));
let code = 1;
try {
  await Bun.write(join(userData, "config", "connections.json"), JSON.stringify([{ id: "5F0E8C2A-1B7D-4E2A-9C61-0D6A3B9E7F10", name: "Studio", url: fake.url, isDefault: true }]));
  const p = Bun.spawn(
    [electron, ...(packaged ? [] : [HERE]), `--screenshot=${join(userData, "bar-tint.png")}`, `--user-data=${userData}`, `--downloads=${join(userData, "Downloads")}`, `--theme=${arg("theme") ?? "light"}`, "--lang=en", "--size=880x580", "--local-ports=1", "--shot-wait=1500", "--drive=bar-tint"],
    { stdout: "pipe", stderr: process.env.AI_SPACE_CONSOLE === "1" ? "inherit" : "pipe", env: { ...process.env, AI_SPACE_LOGIN_DRY: "1" } },
  );
  const text = await new Response(p.stdout).text();
  code = await p.exited;
  const lines = text.split("\n").filter((l) => l.startsWith("[drive]") || l.startsWith("  ")).join("\n");
  console.log(`[bar-tint]\n${lines || text.slice(-2000)}`);
  if (code === 0 && !/^\[drive\] ok bar-tint/m.test(text)) code = 1;
} finally {
  fake.stop();
  await rm(userData, { recursive: true, force: true });
}
process.exit(code);
