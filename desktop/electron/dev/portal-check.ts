/**
 * `bun dev/portal-check.ts` (Linux): the client's GlobalShortcuts code (src/main/linux/) against the
 * real xdg-desktop-portal of this computer, on a private session bus (`dbus-run-session`) with a
 * stand-in desktop backend (dev/fake-portal.ts) in place of KDE's or GNOME's: a session, the note's
 * shortcut bound, then a press and a release made by the backend reach the client as `Activated`
 * and `Deactivated` through the real portal, and a hold through the client's own hold rules starts
 * and stops a recording. Prints `[portal] ok|fail …`. Never touches the person's own bus, runtime
 * folder or portal: everything runs in a throwaway folder and a bus of its own.
 */
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { DBusConnection } from "../src/main/linux/dbus.ts";
import { PORTAL, type PortalState, PortalShortcuts } from "../src/main/linux/global-shortcuts.ts";
import { PortalKeys } from "../src/main/linux/portal-keys.ts";
import { PORTAL_ID } from "../src/shared/key-modes.ts";
import { backendConfig, portalExecutable, startFakeBackend, waitForName } from "./fake-portal.ts";

const say = (ok: boolean, what: string) => {
  console.log(`[portal] ${ok ? "ok" : "fail"} ${what}`);
  if (!ok) failed = true;
};
let failed = false;

if (process.platform !== "linux") {
  console.log("[portal] skipped: Linux only");
  process.exit(0);
}

if (!process.argv.includes("--inner")) {
  // A bus of our own, a runtime folder of our own (the document portal mounts in it).
  const dir = await mkdtemp(join(tmpdir(), "ai-space-portal-"));
  const p = Bun.spawn(["dbus-run-session", "--", process.execPath, resolve(import.meta.path), "--inner", `--dir=${dir}`], { stdout: "inherit", stderr: "inherit", env: { ...process.env, XDG_RUNTIME_DIR: dir, DBUS_SESSION_BUS_ADDRESS: "" } });
  const code = await p.exited;
  // The document portal's mount in it goes a moment after the bus does.
  for (let i = 0; i < 30; i++) {
    try {
      await rm(dir, { recursive: true, force: true });
      break;
    } catch {
      await Bun.sleep(200);
    }
  }
  process.exit(code);
}

const dir = process.argv.find((a) => a.startsWith("--dir="))!.slice(6);
const exe = portalExecutable();
if (!exe) {
  console.log("[portal] fail: no xdg-desktop-portal on this computer");
  process.exit(1);
}
const env = { ...process.env, ...(await backendConfig(dir)) };
const backend = await startFakeBackend(env);
const portal = Bun.spawn([exe, "--replace", "--verbose"], { stdout: "pipe", stderr: "pipe", env });
const up = await waitForName(PORTAL.name, 10_000, env);
say(up, `xdg-desktop-portal (${exe}) on a private bus: ${up ? "running" : "did not start"}`);
const sleep = (ms: number) => Bun.sleep(ms);
try {
  if (!up) throw new Error("no portal");
  // 1. The client's own PortalShortcuts: version, session, binding.
  const keys: string[] = [];
  const states: PortalState[] = [];
  const p = new PortalShortcuts({ connect: () => DBusConnection.session(env), log: (l) => console.log(`  ${l}`), appId: "ai-space", onState: (s) => states.push(s), onKey: (id, down) => keys.push(`${down ? "down" : "up"} ${id}`) });
  const s = await p.start([{ id: PORTAL_ID.notes, description: "Spoken note to Orders", preferredTrigger: "CTRL+ALT+space" }]);
  say(s.state === "bound" && s.triggers[PORTAL_ID.notes] === "CTRL+ALT+space", `bound through the real portal: ${JSON.stringify(s)}; backend saw: ${backend.log.join("; ")}`);
  backend.press(PORTAL_ID.notes, true);
  await sleep(200);
  backend.press(PORTAL_ID.notes, false);
  await sleep(300);
  say(keys.join(",") === `down ${PORTAL_ID.notes},up ${PORTAL_ID.notes}`, `Activated and Deactivated came through: ${keys.join(", ") || "nothing"}`);
  p.stop();
  await sleep(300);
  say(backend.log.some((l) => l.startsWith("closed ")), `the session closed at the backend when the client stopped: ${backend.log.at(-1)}`);

  // 2. A hold through the client's hold rules (src/main/linux/portal-keys.ts): 0.6 s held records, letting go sends.
  const holds: string[] = [];
  const k = new PortalKeys({ connect: () => DBusConnection.session(env), log: () => {}, describe: () => "Spoken note", onState: () => {} });
  k.set([{ id: "notes", key: "rightAlt", start: () => holds.push("start"), stop: () => holds.push("stop"), cancel: () => holds.push("cancel") }]);
  for (let i = 0; i < 50 && k.state.state !== "bound"; i++) await sleep(100);
  backend.press(PORTAL_ID.notes, true);
  await sleep(600);
  backend.press(PORTAL_ID.notes, false);
  await sleep(300);
  backend.press(PORTAL_ID.notes, true);
  await sleep(80);
  backend.press(PORTAL_ID.notes, false);
  await sleep(400);
  say(holds.join(",") === "start,stop", `a 0.6 s hold recorded and sent, an 80 ms tap did nothing: ${holds.join(", ") || "nothing"}`);
  k.dispose();
} catch (e) {
  say(false, (e as Error).message);
} finally {
  portal.kill();
  backend.close();
  const err = await new Response(portal.stderr).text();
  if (failed) console.log(err.split("\n").filter((l) => /GlobalShortcuts|error|warn/i.test(l)).slice(-30).join("\n"));
}
process.exit(failed ? 1 : 0);
