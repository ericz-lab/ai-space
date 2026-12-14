/**
 * The first launch, run for real against stand-ins only: a fixture payload (a tar.gz holding a stub
 * `install.sh` that prints the real installer's step lines and records how it was run, a stub
 * `runtime/bun` answering `space service info --json` from a file, and RELEASE.json), and the fake
 * Space, started on the test's own port once the client begins to wait for it. Nothing here touches
 * ~/.ai-space, a real prefix or port 8700.
 *
 * The bar is checked exactly: the clock moves only at the installer's step lines (the log hook) and
 * while the client waits, and the bar is drawn only at those moments (`tick: 0`). Before, a 250 ms
 * interval of real time drew it and every read of the clock moved it a second, so the last value
 * depended on the machine's speed.
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { chmod, mkdir, mkdtemp, readdir, readFile, rm, symlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type FakeSpace, startFakeSpace } from "../../dev/fake-space.ts";
import type { FirstLaunchView } from "../shared/state.ts";
import { INSTALL_STAGES } from "../core/first-launch.ts";
import { FirstLaunch } from "./first-launch.ts";
import { LocalSpace } from "./local-space.ts";

const posix = describe.skipIf(process.platform === "win32");

let dir: string;
/**
 * The stub `runtime/bun`, written once and linked into every payload: it answers with the info.json
 * of the HOME it runs under (each fixture's own). macOS checks a new executable file the first time
 * it runs (some 200 ms), and every unpacked payload would otherwise be a new file; run through the
 * link it still runs as `<tree>/runtime/bun`.
 */
let stubBun: string;
beforeAll(async () => {
  dir = await mkdtemp(join(tmpdir(), "electron-install-test-"));
  stubBun = join(dir, "stub-bun");
  await Bun.write(stubBun, `#!/bin/sh\ncat "$HOME/info.json"\n`);
  await chmod(stubBun, 0o755);
});
afterAll(async () => {
  await rm(dir, { recursive: true, force: true });
});

/** The real installer's step lines (release/install.sh, deploy/install.sh), as installStageOf reads them. */
const STEPS = ["ai-space 0.3.9 (abc1234) in /tmp/x/releases/0.3.9", "default apps: installing", "ai-space core: installed, answering on 127.0.0.1:0", "ai-space 0.3.9 is running at http://127.0.0.1:0/"];

function freePort(): number {
  const s = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: () => new Response() });
  const p = s.port!;
  s.stop(true);
  return p;
}

async function fixture(o: { exit?: number; info?: object } = {}): Promise<{ home: string; payloadDir: string; log: string; port: number }> {
  const home = await mkdtemp(join(dir, "home-"));
  const port = freePort();
  const log = join(home, "run.log");
  const name = "ai-space-0.3.9-macos-arm64";
  const tree = join(home, "stage", name);
  await mkdir(join(tree, "runtime"), { recursive: true });
  await Bun.write(join(tree, "RELEASE.json"), JSON.stringify({ product: "ai-space", version: "0.3.9", commit: "abc1234" }));
  await Bun.write(join(home, "info.json"), JSON.stringify({ ok: true, installed: false, running: false, workspace: join(home, "ws"), port, logs: "", ...o.info }));
  await symlink(stubBun, join(tree, "runtime", "bun"));
  await Bun.write(
    join(tree, "install.sh"),
    `#!/bin/bash
{ echo "argv0=$0"; echo "AI_SPACE_NO_OPEN=$AI_SPACE_NO_OPEN"; echo "PATH=$PATH"; } > "${log}"
${STEPS.map((l) => `echo "${l}"`).join("\n")}
echo "a warning on stderr" >&2
exit ${o.exit ?? 0}
`,
  );
  const payloadDir = join(home, "payload");
  await mkdir(payloadDir);
  await Bun.$`tar -czf ${join(payloadDir, `${name}.tar.gz`)} -C ${join(home, "stage")} ${name}`.quiet();
  const bytes = await Bun.file(join(payloadDir, `${name}.tar.gz`)).bytes();
  await Bun.write(join(payloadDir, "payload.json"), JSON.stringify({ product: "ai-space", version: "0.3.9", commit: "abc1234", os: "macos", arch: "arm64", file: `${name}.tar.gz`, sha256: new Bun.CryptoHasher("sha256").update(bytes).digest("hex"), size: bytes.byteLength }));
  return { home, payloadDir, log, port };
}

function run(f: { home: string; payloadDir: string; port: number }, o: { startSpace?: boolean } = {}) {
  const states: FirstLaunchView[] = [];
  let found = "";
  let fake: FakeSpace | undefined;
  let t = 1_000_000;
  const local = new LocalSpace({
    platform: "darwin",
    home: f.home,
    env: { PATH: "/opt/custom/bin", HOME: f.home },
    payloadDir: f.payloadDir,
    ports: [f.port],
    sandbox: true,
    tmp: f.home,
    clock: {
      now: () => t,
      sleep: async (ms) => {
        t += ms;
        // The client waits for the Space the installer started: it comes up now.
        if (o.startSpace && !fake) fake = startFakeSpace({ port: f.port });
        await Bun.sleep(1);
      },
    },
  });
  const fl = new FirstLaunch({
    local,
    onState: (v) => states.push(v),
    onFound: (u) => void (found = u),
    now: () => t,
    tick: 0,
    // Each step the installer begins took three seconds.
    log: () => void (t += 3000),
  });
  return { fl, states, found: () => found, stop: () => fake?.stop() };
}

const bars = (states: FirstLaunchView[]) => states.filter((s): s is Extract<FirstLaunchView, { phase: "installing" }> => s.phase === "installing");

posix("the first launch, installing from the bundle", () => {
  test("the payload's installer runs from an unpacked copy, with the installer's environment; the bar follows its steps; then the Space is found", async () => {
    const f = await fixture();
    const r = run(f, { startSpace: true });
    await r.fl.look();
    expect(r.fl.state).toEqual({ phase: "choose", found: false, local: "none", bundled: true });
    try {
      expect(await r.fl.connectLocal()).toEqual({ ok: true, url: `http://127.0.0.1:${f.port}/` });
      expect(r.found()).toBe(`http://127.0.0.1:${f.port}/`);
    } finally {
      r.stop();
    }
    const ran = Object.fromEntries((await readFile(f.log, "utf8")).trim().split("\n").map((l) => [l.slice(0, l.indexOf("=")), l.slice(l.indexOf("=") + 1)]));
    expect(ran.argv0).toMatch(/ai-space-payload-[^/]+\/ai-space-0\.3\.9-macos-arm64\/install\.sh$/);
    expect(ran.AI_SPACE_NO_OPEN).toBe("1");
    // A GUI app's bare PATH gets the system's tools first.
    expect(ran.PATH).toBe("/usr/bin:/bin:/usr/sbin:/sbin:/opt/custom/bin");
    // The unpacked copy is removed afterwards.
    expect((await readdir(f.home)).filter((n) => n.startsWith("ai-space-payload-"))).toEqual([]);

    const b = bars(r.states);
    // One drawing per step and per look while waiting, nothing in between.
    expect(b.map((s) => s.stage)).toEqual(["unpacking", "unpacking", "placing", "apps", "starting", "starting"]);
    // Exactly the rule's values: placing 3 s of its 12 at 0.8 of the way to its ceiling, then apps
    // 3 s of its 5 from there; starting begins where apps stood, and the Space answers at the next look.
    const placing = 0.8 * (3 / 12) * INSTALL_STAGES[1]!.to;
    const apps = placing + 0.8 * (3 / 5) * (INSTALL_STAGES[2]!.to - placing);
    expect(b.map((s) => s.progress)).toEqual([0, 0, placing, apps, apps, apps]);
    expect(b.at(-1)!.starting).toBe(true);
    expect(r.states.slice(0, 3).map((s) => s.phase)).toEqual(["looking", "choose", "connecting"]);
  });

  test("the bar is the same on every run, however fast the machine", async () => {
    const values: number[][] = [];
    for (let i = 0; i < 2; i++) {
      const f = await fixture();
      const r = run(f, { startSpace: true });
      try {
        await r.fl.connectLocal();
      } finally {
        r.stop();
      }
      values.push(bars(r.states).map((s) => s.progress));
    }
    expect(values[1]).toEqual(values[0]!);
  });

  test("the installer fails: its exit code and last lines are shown", async () => {
    const r = run(await fixture({ exit: 3 }));
    expect(await r.fl.connectLocal()).toMatchObject({ ok: false, reason: "failed", code: 3 });
    expect(r.fl.state).toMatchObject({ phase: "failed", reason: "failed", code: 3 });
    const tail = (r.fl.state as { tail: string[] }).tail;
    // stdout's lines in their order, and stderr's line among them: the two are separate pipes, so
    // where it lands between them is not defined.
    expect(tail).toContain("a warning on stderr");
    expect(tail.filter((l) => l !== "a warning on stderr")).toEqual(STEPS);
  });

  test("the installer ends but no Space answers: said so, not waited on forever", async () => {
    const r = run(await fixture());
    expect(await r.fl.connectLocal()).toMatchObject({ ok: false, reason: "silent" });
  });

  test("a Server deployed from a checkout, stopped: never installed over, its directory shown", async () => {
    const f = await fixture({ info: { installed: true, running: false, root: "/home/a/.ai-space/core", source: "checkout" } });
    const r = run(f);
    await r.fl.look();
    expect(r.fl.state).toEqual({ phase: "choose", found: false, local: "source", bundled: true });
    expect(await r.fl.connectLocal()).toMatchObject({ ok: false });
    expect(r.fl.state).toEqual({ phase: "failed", reason: "source", tail: [], detail: "/home/a/.ai-space/core" });
    expect(await readFile(f.log, "utf8").catch(() => "never ran")).toBe("never ran");
    expect(bars(r.states)).toEqual([]);
  });

  test("a copy without a payload says so and runs nothing", async () => {
    const f = await fixture();
    const states: FirstLaunchView[] = [];
    const fl = new FirstLaunch({ local: new LocalSpace({ platform: "darwin", home: f.home, env: {}, ports: [f.port], sandbox: true }), onState: (v) => states.push(v), onFound: () => {}, tick: 0 });
    await fl.look();
    expect(fl.state).toEqual({ phase: "choose", found: false, local: "none", bundled: false });
    expect(await fl.connectLocal()).toMatchObject({ ok: false, reason: "payload" });
    expect(fl.state).toMatchObject({ phase: "failed", reason: "payload" });
  });
});
