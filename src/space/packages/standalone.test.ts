import { afterEach, expect, test } from "bun:test";
import { mkdtemp, readdir, realpath, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Launchctl } from "../services/launchd.ts";
import type { RunResult } from "../services/manager.ts";
import { Systemctl } from "../services/systemd.ts";
import { parsePackageManifest } from "./manifest.ts";
import type { RuntimeApp } from "./runtime.ts";
import { StandaloneServices } from "./standalone.ts";
import { expectGolden } from "../testing-golden.ts";
import { WINDOWS, removeTemp } from "../testing.ts";

// systemd units and LaunchAgents exist only on Linux and macOS hosts; the paths they hold are built with
// the host's path.join, so on Windows they could not hold the POSIX paths these tests expect.
const serviceTest = test.skipIf(WINDOWS);

const cleanups: (() => Promise<void>)[] = [];
afterEach(async () => { for (const f of cleanups.splice(0).reverse()) await f(); });

const SPACE = "5a37e82a-15a6-4f30-afbf-54d01b68f029";
const app = (dir: string, version = "1.0.0"): RuntimeApp => ({
  dir, index: { format: 1, target: { os: "any", arch: "any" }, sourceIncluded: true, files: [] },
  manifest: parsePackageManifest(`spec: 2\nname: notes\ntitle: My Notes\nversion: ${version}\nrequires: { spaceApi: 1, bun: 1.3.0 }\noffline: { features: [Read], online: [] }\nlaunch: { kind: process, runtime: bun, entry: dist/app.js, args: [--label, "it's here"], health: /healthz }`),
});
async function scratch() {
  const root = await realpath(await mkdtemp(join(tmpdir(), "standalone-")));
  cleanups.push(() => removeTemp(root));
  return { root, units: join(root, "units"), envDir: join(root, "ws", "run", "env"), logDir: join(root, "ws", "logs") };
}
const ok = (stdout = ""): RunResult => ({ code: 0, stdout, stderr: "" });

serviceTest("systemd: the unit is named after the app and the Space, written once, and an unchanged running one is left alone", async () => {
  const d = await scratch();
  const calls: string[] = [];
  let active = false;
  let failing: string | undefined;
  const manager = new Systemctl({ unitDir: d.units, run: async (cmd) => {
    calls.push(cmd.slice(1).filter((a) => a !== "--user" && a !== "--").join(" "));
    if (cmd.includes("show")) return ok(`LoadState=loaded\nActiveState=${active ? "active" : "inactive"}\nSubState=${active ? "running" : "dead"}\nUnitFileState=enabled\nMainPID=${active ? 4242 : 0}\nNRestarts=0\n`);
    if (failing && cmd.includes(failing)) return { code: 1, stdout: "", stderr: "Job failed." };
    if (cmd.includes("enable")) active = true;
    if (cmd.includes("stop") || cmd.includes("disable")) active = false;
    if (cmd.includes("is-system-running")) return ok("running\n");
    return ok();
  } });
  const host = new StandaloneServices({ manager, spaceId: SPACE, envDir: d.envDir, logDir: d.logDir, bun: "/opt/bun", path: "/usr/bin:/bin", hostEnv: {} });
  expect(host.unit("notes")).toBe("space-notes-5a37e82a.service");
  expect(await host.unavailable()).toBeUndefined();
  calls.length = 0;

  await host.start(app("/apps/notes/v1"), 4100, { SPACE_APP_TOKEN: "secret", SPACE_API_URL: "http://127.0.0.1:8700" });
  expect(calls).toEqual(["daemon-reload", "show -p LoadState,ActiveState,SubState,UnitFileState,FragmentPath,NRestarts,ActiveEnterTimestamp,MainPID space-notes-5a37e82a.service", "enable --now space-notes-5a37e82a.service"]);
  const unit = await Bun.file(join(d.units, "space-notes-5a37e82a.service")).text();
  // The whole unit and env file systemd reads, in __golden__/ (SPACE_TEST_UPDATE_GOLDEN=1 writes them).
  expectGolden(import.meta.dir, "space-notes.service", unit.split(d.root).join("<root>"));
  expectGolden(import.meta.dir, "space-notes.service.env", (await Bun.file(join(d.envDir, "notes-5a37e82a.env")).text()).split(d.root).join("<root>"));
  expect(unit).toContain("Description=My Notes (ai-space app)");
  expect(unit).toContain("WorkingDirectory=/apps/notes/v1");
  expect(unit).toContain(`ExecStart=/bin/sh -c "/opt/bun /apps/notes/v1/dist/app.js --label 'it'\\\\''s here'"`);
  expect(unit).toContain(`EnvironmentFile=${d.envDir}/notes-5a37e82a.env`);
  expect(unit).toContain(`StandardOutput=append:${d.logDir}/notes/package.log`);
  expect(unit).toContain("WantedBy=default.target");
  const envFile = join(d.envDir, "notes-5a37e82a.env");
  const env = await Bun.file(envFile).text();
  expect(env).toContain('PORT="4100"');
  expect(env).toContain('SPACE_APP_TOKEN="secret"');
  expect(env).toContain('SPACE_APP="notes"');
  expect((await stat(envFile)).mode & 0o777).toBe(0o600);
  // What `space uninstall` and the supervisor's sweep go by.
  expect(manager.owns(unit, envFile)).toBe(true);
  expect(manager.appOfFile("space-notes-5a37e82a.service")).toBe(host.key("notes"));
  expect(await host.state("notes")).toEqual({ active: true, pid: 4242 });

  // The Space restarted: nothing changed, the running process is not touched.
  calls.length = 0;
  await host.start(app("/apps/notes/v1"), 4100, { SPACE_APP_TOKEN: "secret", SPACE_API_URL: "http://127.0.0.1:8700" });
  expect(calls).toEqual(["enable --now space-notes-5a37e82a.service"]);

  // A new version: the old process is stopped before the new one starts.
  calls.length = 0;
  await host.start(app("/apps/notes/v2", "2.0.0"), 4100, { SPACE_APP_TOKEN: "secret", SPACE_API_URL: "http://127.0.0.1:8700" });
  expect(calls.map((c) => c.split(" ")[0])).toEqual(["daemon-reload", "show", "stop", "enable"]);

  // A start that fails leaves the old process: the next one stops it again, though the files are written.
  failing = "stop";
  await expect(host.start(app("/apps/notes/v3", "3.0.0"), 4100, {})).rejects.toThrow();
  failing = undefined;
  calls.length = 0;
  await host.start(app("/apps/notes/v3", "3.0.0"), 4100, {});
  expect(calls.map((c) => c.split(" ")[0])).toEqual(["daemon-reload", "show", "stop", "enable"]);
  calls.length = 0;
  await host.start(app("/apps/notes/v3", "3.0.0"), 4100, {});
  expect(calls.map((c) => c.split(" ")[0])).toEqual(["enable"]);

  calls.length = 0;
  await host.stop("notes");
  expect(calls).toEqual(["disable --now space-notes-5a37e82a.service"]);
  await host.remove("notes");
  expect(await readdir(d.units)).toEqual([]);
  expect(await readdir(d.envDir)).toEqual([]);
  // Nothing left to stop: no command at all.
  calls.length = 0;
  await host.stop("notes"); await host.remove("notes");
  expect(calls).toEqual([]);
});

serviceTest("launchd: the LaunchAgent carries the Space's identity in its label and logs to the app's package.log", async () => {
  const d = await scratch();
  const calls: string[] = [];
  let loaded = false;
  const manager = new Launchctl({ unitDir: d.units, logDir: d.logDir, uid: 501, stopWaitMs: 10, groupAlive: () => false, run: async (cmd) => {
    calls.push(cmd.slice(1).join(" "));
    if (cmd[1] === "print" && cmd[2] === "gui/501") return ok();
    if (cmd[1] === "print-disabled") return ok("");
    if (cmd[0] === "ps") return ok("");
    if (cmd[1] === "print") return loaded ? ok("\tstate = running\n\tpid = 777\n\truns = 1\n") : { code: 113, stdout: "", stderr: "Could not find service" };
    if (cmd[1] === "bootstrap") loaded = true;
    if (cmd[1] === "bootout") loaded = false;
    return ok();
  } });
  const host = new StandaloneServices({ manager, spaceId: SPACE, envDir: d.envDir, logDir: d.logDir, bun: "/opt/bun", path: "/usr/bin:/bin", hostEnv: {} });
  expect(host.unit("notes")).toBe("space.notes-5a37e82a");
  await host.start(app("/apps/notes/v1"), 4100, { SPACE_APP_TOKEN: "it's" });
  const plist = await Bun.file(join(d.units, "space.notes-5a37e82a.plist")).text();
  // The whole LaunchAgent and the env file its wrapper sources, in __golden__/.
  expectGolden(import.meta.dir, "space.notes.plist", plist.split(d.root).join("<root>"));
  expectGolden(import.meta.dir, "space.notes.plist.env", (await Bun.file(join(d.envDir, "notes-5a37e82a.env")).text()).split(d.root).join("<root>"));
  expect(plist).toContain("<key>Label</key><string>space.notes-5a37e82a</string>");
  expect(plist).toContain(`<string>${d.logDir}/notes/package.log</string>`);
  expect(plist).toContain("<key>RunAtLoad</key><true/>");
  expect(await Bun.file(join(d.envDir, "notes-5a37e82a.env")).text()).toContain(`export SPACE_APP_TOKEN='it'\\''s'`);
  expect(manager.owns(plist, join(d.envDir, "notes-5a37e82a.env"))).toBe(true);
  expect(calls).toContain("enable gui/501/space.notes-5a37e82a");
  expect(calls).toContain(`bootstrap gui/501 ${d.units}/space.notes-5a37e82a.plist`);
  expect((await host.state("notes")).active).toBe(true);
  await host.stop("notes");
  expect(calls).toContain("bootout gui/501/space.notes-5a37e82a");
  expect(calls).toContain("disable gui/501/space.notes-5a37e82a");
  await host.remove("notes");
  expect(await readdir(d.units)).toEqual([]);
});
