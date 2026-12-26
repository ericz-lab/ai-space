/**
 * `bun desktop/electron/dev/lifecycle.ts [--packaged=<path to the app's executable>]`: a run of
 * the client against the fake Space with `--selftest` (src/main/drive/selftest.ts): the window's life, the
 * tray, the menus, open at login (dry), links at launch and to the running app, and two second
 * launches made here on its cue, each of which must hand over and exit. The window stands beside
 * the displays (src/main/out-of-sight.ts) for about twenty seconds; only Quick Chat, last, shows on
 * the screen and takes the keyboard, for about a second. Its files are in a throwaway `--user-data` folder; only the processes started here
 * are ever stopped.
 */
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { buildElectron } from "../build.ts";
import { startFakeSpace } from "./fake-space.ts";

const HERE = resolve(import.meta.dir, "..");
const packaged = process.argv.find((a) => a.startsWith("--packaged="))?.slice(11);
if (!packaged) await buildElectron({ minify: false });
const electron = packaged ? [packaged] : [String(require(join(HERE, "node_modules", "electron", "index.js"))), HERE];

const fake = startFakeSpace();
const userData = await mkdtemp(join(tmpdir(), "ai-space-lifecycle-"));
await Bun.write(join(userData, "config", "connections.json"), JSON.stringify([{ id: "5F0E8C2A-1B7D-4E2A-9C61-0D6A3B9E7F10", name: "Studio", url: fake.url, isDefault: true }]));
const env = { ...process.env, AI_SPACE_LOGIN_DRY: "1" };
const results: string[] = [];
let failed = false;

const first = Bun.spawn([...electron, `--user-data=${userData}`, "--selftest", "aispace://open?app=notes"], { stdout: "pipe", stderr: "pipe", env });
const killer = setTimeout(() => {
  console.error("[lifecycle] timed out: stopping the run");
  failed = true;
  first.kill();
}, 120_000);

async function secondLaunch(n: number, args: string[]): Promise<void> {
  const t0 = Date.now();
  const p = Bun.spawn([...electron, `--user-data=${userData}`, ...args], { stdout: "ignore", stderr: "ignore", env });
  const timer = setTimeout(() => p.kill(), 15_000);
  const code = await p.exited;
  clearTimeout(timer);
  const ok = code === 0 && Date.now() - t0 < 15_000;
  if (!ok) failed = true;
  const line = `[lifecycle] ${ok ? "ok" : "fail"} second launch ${n} exits: code ${code} after ${Date.now() - t0} ms`;
  results.push(line);
  console.log(line);
}

const decoder = new TextDecoder();
let rest = "";
const reader = first.stdout.getReader();
for (;;) {
  const { done, value: chunk } = await reader.read();
  if (done) break;
  const lines = (rest + decoder.decode(chunk)).split("\n");
  rest = lines.pop() ?? "";
  for (const l of lines) {
    if (!l.startsWith("[selftest]")) continue;
    console.log(l);
    if (l.startsWith("[selftest] fail")) failed = true;
    if (l === "[selftest] second 1") void secondLaunch(1, ["aispace://open?app=ledger"]);
    if (l === "[selftest] second 2") void secondLaunch(2, ["--route=/preferences/connections"]);
  }
}
const t0 = Date.now();
const code = await first.exited;
clearTimeout(killer);
console.log(`[lifecycle] ${code === 0 ? "ok" : "fail"} quit: exit code ${code} (${Date.now() - t0} ms after its output ended)`);
if (code !== 0) {
  failed = true;
  console.error((await new Response(first.stderr).text()).slice(-3000));
}
fake.stop();
await rm(userData, { recursive: true, force: true });
process.exit(failed ? 1 : 0);
