/**
 * `bun dev/flicker.ts [--only=<regex>] [--latency=<ms>] [--packaged=<exe>]` (`bun run flicker`): the
 * `flicker` flow (src/main/drive/flicker.ts) against the fake Space, in light and in dark (a theme with a
 * wallpaper, as the owner's), and again with every answer of the fake Space delayed (`--latency`,
 * 300 ms by default), as a Space farther away than loopback; each time also the client's settings over
 * the new shell's Settings page (`settings-*`, src/main/drive/flicker-settings.ts). It prints each change of page with
 * its frames (`prev×9 final×40`, a flash as `flat×3` or `foreign×2`) and exits 1 when any run has a
 * flash or its recorder cannot see the one drawn on purpose. The pictures of the flash frames go to
 * dist/flicker/.
 *
 * It records the window as the system draws it, so it needs a desktop and, on macOS, the screen-
 * recording permission for Electron: a local check, not one for CI. The window is shown small in a
 * corner, inactive and letting clicks through, for about a minute a run; its files are in a
 * throwaway `--user-data` folder, as the screenshots' are.
 */
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { buildElectron } from "../build.ts";
import { startFakeSpace } from "./fake-space.ts";

const HERE = resolve(import.meta.dir, "..");
const argv = process.argv.slice(2);
const arg = (n: string) => argv.find((a) => a.startsWith(`--${n}=`))?.slice(n.length + 3);
const only = arg("only") ? new RegExp(arg("only")!) : null;
const latency = Number(arg("latency") ?? 300);
const packaged = arg("packaged");
if (!packaged) await buildElectron({ minify: process.env.AI_SPACE_MINIFY !== "0" });
const out = join(HERE, "dist", "flicker");
await rm(out, { recursive: true, force: true });
await mkdir(out, { recursive: true });
const electron = packaged ?? String(require(join(HERE, "node_modules", "electron", "index.js")));

async function run(name: string, theme: "light" | "dark", slow: boolean, flow: "flicker" | "flicker-settings"): Promise<boolean> {
  if (only && !only.test(name)) return true;
  const fake = startFakeSpace({ shell: flow === "flicker-settings", ...(slow ? { latency } : {}) });
  const userData = await mkdtemp(join(tmpdir(), "ai-space-flicker-"));
  try {
    await Bun.write(join(userData, "config", "connections.json"), JSON.stringify([{ id: "5F0E8C2A-1B7D-4E2A-9C61-0D6A3B9E7F10", name: "Studio", url: fake.url, isDefault: true }]));
    const p = Bun.spawn(
      [
        electron,
        ...(packaged ? [] : [HERE]),
        `--screenshot=${join(out, `${name}.png`)}`,
        `--user-data=${userData}`,
        `--downloads=${join(userData, "Downloads")}`,
        `--theme=${theme}`,
        "--lang=en",
        "--size=880x580",
        "--local-ports=1",
        "--shot-wait=1500",
        `--drive=${flow}`,
      ],
      {
        stdout: "pipe",
        stderr: process.env.AI_SPACE_CONSOLE === "1" ? "inherit" : "pipe",
        env: { ...process.env, AI_SPACE_LOGIN_DRY: "1", AI_SPACE_FLICKER_OUT: out, AI_SPACE_FLICKER_JSON: join(out, `${name}.json`), ...(slow ? { AI_SPACE_FLICKER_SLOW: "1" } : {}) },
      },
    );
    const text = await new Response(p.stdout).text();
    const code = await p.exited;
    const line = text.split("\n").filter((l) => l.startsWith("[drive]") || l.startsWith("  ")).join("\n");
    console.log(`[flicker] ${name}${slow ? ` (latency ${latency} ms)` : ""}\n${line || text.slice(-2000)}`);
    if (code !== 0) console.error(`[flicker] ${name} exited ${code}`, p.stderr instanceof ReadableStream ? (await new Response(p.stderr).text()).slice(-2000) : "");
    return code === 0 && /^\[drive\] ok flicker/m.test(text);
  } finally {
    fake.stop();
    await rm(userData, { recursive: true, force: true });
  }
}

const results: [string, boolean][] = [];
for (const theme of ["dark", "light"] as const)
  for (const slow of [false, true]) {
    const name = `${theme}${slow ? "-slow" : ""}`;
    results.push([name, await run(name, theme, slow, "flicker")]);
    results.push([`settings-${name}`, await run(`settings-${name}`, theme, slow, "flicker-settings")]);
  }
const failed = results.filter(([, ok]) => !ok);
console.log(`[flicker] ${failed.length ? `fail: ${failed.map(([n]) => n).join(", ")}` : "ok"} (pictures and frames in ${out})`);
process.exit(failed.length ? 1 : 0);
