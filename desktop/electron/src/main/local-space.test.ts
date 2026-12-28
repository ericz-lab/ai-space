/**
 * This computer's Space against stand-ins only: a fixture payload (a tar.gz holding a stub
 * `install.sh`, `RELEASE.json` and a stub `runtime/bun` that answers `space service info --json`
 * from a file), a stub installed release under a temporary prefix, and the fake Space on a free
 * port. Every HOME, prefix and workspace is temporary; no real installer, `space` or service manager
 * runs, and nothing asks port 8700.
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { existsSync, rmSync } from "node:fs";
import { chmod, mkdir, mkdtemp, readdir, rm, symlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type FakeSpace, startFakeSpace } from "../../dev/fake-space.ts";
import type { Clock } from "../core/first-launch.ts";
import { isOwnSpace, localControls, LOCAL_LOADING, localTrayLine, ownDown, seenOwn, startByHand } from "../shared/local-space.ts";
import { execProgram, LocalSpace, type LocalSpaceOptions, type LocalState, localView } from "./local-space.ts";

// The stubs are shell scripts: a Windows runner has no /bin/sh to run them.
const posix = describe.skipIf(process.platform === "win32");

let root = "";
/** The stub programs, written once: STUB_BUN, and OLD_BUN, a release's `bun` from before `service info`. */
let stubBun = "";
let oldBun = "";
beforeAll(async () => {
  root = await mkdtemp(join(tmpdir(), "electron-local-space-"));
  stubBun = join(root, "stub-bun");
  oldBun = join(root, "old-bun");
  await Bun.write(stubBun, STUB_BUN);
  await Bun.write(oldBun, OLD_BUN);
  await chmod(stubBun, 0o755);
  await chmod(oldBun, 0o755);
  // Each run once now, side by side: macOS's first-run checks of the two overlap (see linkBun).
  if (process.platform === "darwin") await Promise.all([stubBun, oldBun].map((f) => Bun.spawn([f], { cwd: root, env: {}, stdout: "ignore", stderr: "ignore" }).exited));
});
afterAll(async () => {
  await rm(root, { recursive: true, force: true });
});

function freePort(): number {
  const s = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: () => new Response() });
  const p = s.port!;
  s.stop(true);
  return p;
}

/** A stub `bun`: `<bun> <root>/src/index.ts <args…>`; `service info` prints $STUB_INFO, every call is logged to $STUB_LOG. */
const STUB_BUN = `#!/bin/sh
shift
echo "$(basename "$(dirname "$(dirname "$0")")") $*" >> "$STUB_LOG"
case "$1 $2" in
  "service info") cat "$STUB_INFO" ;;
  "service start"|"service restart") [ -n "$STUB_START" ] && touch "$STUB_START"; echo '{"ok":true}' ;;
  "service stop") [ -n "$STUB_STOP" ] && touch "$STUB_STOP"; echo '{"ok":true}' ;;
  "uninstall --yes") echo '{"ok":true}' ;;
  *) echo "unknown verb" >&2; exit 2 ;;
esac
`;
const OLD_BUN = `#!/bin/sh\necho "old $*" >> "$STUB_LOG"\necho "error: unknown verb info" >&2\nexit 2\n`;

/**
 * A tree's `runtime/bun` as a link to one of the stubs: it still runs as `<tree>/runtime/bun` (its
 * $0, which the log names the tree by), but macOS checks a new executable file the first time it
 * runs (some 200 ms), and a link to a file already run costs nothing. Every unpacked payload would
 * otherwise be a new file.
 */
async function linkBun(tree: string, to: string): Promise<void> {
  await mkdir(join(tree, "runtime"), { recursive: true });
  await rm(join(tree, "runtime", "bun"), { force: true });
  await symlink(to, join(tree, "runtime", "bun"));
}

type World = {
  home: string;
  prefix: string;
  ws: string;
  payloadDir: string;
  info: string;
  log: string;
  port: number;
  env: Record<string, string>;
  marks: () => Promise<string[]>;
  setInfo: (v: object) => Promise<void>;
};

async function world(): Promise<World> {
  const home = await mkdtemp(join(root, "home-"));
  const w: World = {
    home,
    prefix: join(home, "prefix"),
    ws: join(home, "ws"),
    payloadDir: join(home, "payload"),
    info: join(home, "info.json"),
    log: join(home, "calls.log"),
    port: freePort(),
    env: {},
    marks: async () => ((await Bun.file(join(home, "calls.log")).exists()) ? (await Bun.file(join(home, "calls.log")).text()).trim().split("\n") : []),
    setInfo: async (v) => void (await Bun.write(join(home, "info.json"), JSON.stringify({ ok: true, ...v }))),
  };
  w.env = { PATH: process.env.PATH ?? "/usr/bin:/bin", HOME: home, AI_SPACE_PREFIX: w.prefix, SPACE_HOME: w.ws, STUB_INFO: w.info, STUB_LOG: w.log };
  await w.setInfo({ installed: false, running: false, workspace: w.ws, port: w.port, logs: "" });
  return w;
}

/** The fixture payload: `<dir>/ai-space-<v>-macos-arm64.tar.gz` with payload.json, as release/server.ts lays it out. */
async function payload(w: World, o: { version?: string; commit?: string; install?: string; badSum?: boolean } = {}): Promise<void> {
  const version = o.version ?? "1.1.0";
  const name = `ai-space-${version}-macos-arm64`;
  const stage = join(w.home, "stage", name);
  await rm(join(w.home, "stage"), { recursive: true, force: true });
  await mkdir(join(stage, "runtime"), { recursive: true });
  await Bun.write(join(stage, "RELEASE.json"), JSON.stringify({ product: "ai-space", edition: "server", version, commit: o.commit ?? "c1" }));
  await linkBun(stage, stubBun);
  const install =
    o.install ??
    `#!/bin/bash
{ echo "installer from=$(basename "$(dirname "$0")")"; echo "AI_SPACE_NO_OPEN=$AI_SPACE_NO_OPEN"; echo "AI_SPACE_INSTALLED_BY=$AI_SPACE_INSTALLED_BY"; echo "AI_SPACE_PREFIX=$AI_SPACE_PREFIX"; echo "SPACE_HOME=$SPACE_HOME"; } >> "$STUB_LOG"
echo "ai-space ${version} (c1) in $AI_SPACE_PREFIX/releases/${version}"
echo "ai-space core: installed, answering on 127.0.0.1:0"
`;
  await Bun.write(join(stage, "install.sh"), install);
  await mkdir(w.payloadDir, { recursive: true });
  const file = `${name}.tar.gz`;
  await Bun.$`tar -czf ${join(w.payloadDir, file)} -C ${join(w.home, "stage")} ${name}`.quiet();
  const bytes = await Bun.file(join(w.payloadDir, file)).bytes();
  const sha256 = o.badSum ? "0".repeat(64) : new Bun.CryptoHasher("sha256").update(bytes).digest("hex");
  await Bun.write(join(w.payloadDir, "payload.json"), JSON.stringify({ product: "ai-space", version, commit: o.commit ?? "c1", os: "macos", arch: "arm64", file, sha256, size: bytes.byteLength, bun: "1.3.0" }));
}

/** A release installation the way release/install.sh leaves it: `<prefix>/releases/<v>` and `current`, with the stub `space`. */
async function installed(w: World, version = "1.0.0", commit = "c0"): Promise<void> {
  const rel = join(w.prefix, "releases", version);
  await mkdir(join(rel, "runtime"), { recursive: true });
  await Bun.write(join(rel, "RELEASE.json"), JSON.stringify({ product: "ai-space", version, commit }));
  await linkBun(rel, stubBun);
  await rm(join(w.prefix, "current"), { force: true });
  await Bun.$`ln -s releases/${version} ${join(w.prefix, "current")}`.quiet();
}

const managedInfo = (w: World, o: { running?: boolean; version?: string; commit?: string } = {}) => ({ installed: true, running: o.running ?? true, root: join(w.prefix, "current"), source: "release", prefix: w.prefix, release: { version: o.version ?? "1.0.0", commit: o.commit ?? "c0" }, workspace: w.ws, port: w.port, logs: join(w.ws, "logs", "space.log") });

/** A clock that moves only when the client sleeps; `onSleep` runs at each sleep (the Space coming up). */
function clock(onSleep?: () => void): Clock {
  let t = 0;
  return {
    now: () => t,
    sleep: async (ms) => {
      t += ms;
      onSleep?.();
      await Bun.sleep(1);
    },
  };
}

function local(w: World, o: Partial<LocalSpaceOptions> = {}): LocalSpace {
  return new LocalSpace({ platform: "darwin", home: w.home, env: w.env, payloadDir: w.payloadDir, ports: [w.port], sandbox: true, tmp: w.home, clock: clock(), ...o });
}

posix("the payload", () => {
  test("is read and checked against its SHA-256; a copy without one, or a damaged one, is said so", async () => {
    const w = await world();
    expect(await local(w).payload()).toMatchObject({ ok: false, reason: "none" });
    expect(await new LocalSpace({ platform: "darwin", home: w.home, env: w.env }).payload()).toMatchObject({ ok: false, reason: "none" });
    await payload(w);
    expect(await local(w).payload()).toMatchObject({ ok: true, payload: { info: { version: "1.1.0", commit: "c1" } } });
    await payload(w, { badSum: true });
    expect(await local(w).payload()).toMatchObject({ ok: false, reason: "mismatch" });
  });
});

posix("who has this computer's Space", () => {
  test("no unit, nothing answering: none, and the payload's own space was the one asked", async () => {
    const w = await world();
    await payload(w);
    const st = await local(w).inspect();
    expect(st).toMatchObject({ kind: "none", payload: { version: "1.1.0" }, update: false });
    expect(st.url).toBeUndefined();
    expect(await w.marks()).toEqual(["ai-space-1.1.0-macos-arm64 service info --json"]);
    // The unpacked tree is gone again.
    expect((await readdir(w.home)).filter((n) => n.startsWith("ai-space-payload-"))).toEqual([]);
  });

  test("the installed release's space answers first; an older one that cannot, then the payload's", async () => {
    const w = await world();
    await payload(w);
    await installed(w);
    await w.setInfo(managedInfo(w, { running: false }));
    const asked = local(w, { sandbox: false });
    expect((await asked.inspect()).kind).toBe("managed");
    // Asked through <prefix>/current, the way the unit runs it.
    expect(await w.marks()).toEqual(["current service info --json"]);
    await linkBun(join(w.prefix, "releases", "1.0.0"), oldBun);
    expect((await asked.inspect()).kind).toBe("managed");
    expect((await w.marks()).slice(1)).toEqual(["old " + join(w.prefix, "current", "src", "index.ts") + " service info --json", "ai-space-1.1.0-macos-arm64 service info --json"]);
  });

  test("a payload whose space cannot be asked makes it unknown, never none", async () => {
    const w = await world();
    await payload(w);
    await Bun.write(w.info, "garbage");
    expect((await local(w).inspect()).kind).toBe("unknown");
  });

  test("looks at the same time unpack the payload once, and a repeated look not at all", async () => {
    const w = await world();
    await payload(w);
    const ls = local(w, { sandbox: false });
    const calls = async () => (await w.marks()).filter((m) => m.startsWith("ai-space-1.1.0")).length;
    await Promise.all([ls.inspect(), ls.inspect()]);
    expect(await calls()).toBe(1);
    // The port is asked all the same: a Space that came up meanwhile is seen.
    const fake = startFakeSpace({ port: w.port });
    try {
      expect(await ls.inspect({ reuse: true })).toMatchObject({ kind: "foreign", url: `http://127.0.0.1:${w.port}/` });
    } finally {
      fake.stop();
    }
    expect(await calls()).toBe(1);
    // A look a person asked for asks again; so does a repeated one when the payload is another.
    expect((await ls.inspect()).kind).toBe("none");
    expect(await calls()).toBe(2);
    await payload(w, { version: "1.2.0" });
    await ls.inspect({ reuse: true });
    expect((await w.marks()).at(-1)).toBe("ai-space-1.2.0-macos-arm64 service info --json");
    // A release installed since answers for itself.
    await installed(w);
    await w.setInfo(managedInfo(w, { running: false }));
    expect((await ls.inspect({ reuse: true })).kind).toBe("managed");
    expect((await w.marks()).at(-1)).toBe("current service info --json");
  });

  test("something answering without a unit is connected to, not managed", async () => {
    const w = await world();
    await payload(w);
    const fake = startFakeSpace({ port: w.port });
    try {
      const st = await local(w).inspect();
      expect(st).toMatchObject({ kind: "foreign", url: `http://127.0.0.1:${w.port}/`, version: expect.any(String) });
    } finally {
      fake.stop();
    }
  });
});

posix("installing from the bundle", () => {
  test("none: the payload's installer runs from an unpacked copy, told not to open a browser, then the Space is waited for", async () => {
    const w = await world();
    await payload(w);
    let fake: FakeSpace | undefined;
    const stages: string[] = [];
    const lines: string[] = [];
    const ls = local(w, { clock: clock(() => void (fake ??= startFakeSpace({ port: w.port }))) });
    try {
      const out = await ls.install({ onStage: (s) => stages.push(s), onLine: (l) => lines.push(l), onStarting: () => stages.push("starting") });
      expect(out).toEqual({ ok: true, url: `http://127.0.0.1:${w.port}/` });
    } finally {
      fake?.stop();
    }
    expect(stages).toEqual(["unpacking", "starting"]);
    expect(lines).toEqual(["ai-space 1.1.0 (c1) in " + join(w.prefix, "releases", "1.1.0"), "ai-space core: installed, answering on 127.0.0.1:0"]);
    const marks = await w.marks();
    expect(marks).toContain("installer from=ai-space-1.1.0-macos-arm64");
    expect(marks).toContain("AI_SPACE_NO_OPEN=1");
    // The first install marks the program directory as the client's (release/install.sh's installed-by).
    expect(marks).toContain("AI_SPACE_INSTALLED_BY=desktop");
    expect((await readdir(w.home)).filter((n) => n.startsWith("ai-space-payload-"))).toEqual([]);
  });

  test("a Server from a source checkout, even stopped, is never installed over", async () => {
    const w = await world();
    await payload(w);
    await w.setInfo({ installed: true, running: false, root: join(w.home, ".ai-space", "core"), source: "checkout", workspace: w.ws, port: w.port, logs: "" });
    const ls = local(w);
    expect((await ls.inspect()).kind).toBe("source");
    expect(await ls.install()).toMatchObject({ ok: false, reason: "failed", tail: [expect.stringContaining("source")] });
    expect((await w.marks()).filter((m) => m.startsWith("installer"))).toEqual([]);
    expect(await ls.start()).toMatchObject({ ok: false });
    expect((await w.marks()).filter((m) => / service (start|stop)/.test(m))).toEqual([]);
  });

  test("a failed installer is reported with its code and last lines, and the client leaves things as they were", async () => {
    const w = await world();
    await payload(w, { install: `#!/bin/bash\necho "ai-space 1.1.0 (c1) in /x"\necho "ai-space 1.1.0 did not come up" >&2\nexit 3\n` });
    const out = await local(w).install();
    // Both lines, from stdout and stderr: two pipes, so which of them arrives first is not defined.
    const tail = ["ai-space 1.1.0 (c1) in /x", "ai-space 1.1.0 did not come up"];
    expect(out).toEqual({ ok: false, reason: "failed", code: 3, tail: expect.arrayContaining(tail) });
    expect(out.ok ? [] : out.tail).toHaveLength(tail.length);
    expect(await Bun.file(join(w.prefix, "current")).exists()).toBe(false);
    expect((await readdir(w.home)).filter((n) => n.startsWith("ai-space-payload-"))).toEqual([]);
  });

  test("a damaged payload runs nothing", async () => {
    const w = await world();
    await payload(w, { badSum: true });
    // Nothing could be asked either: the payload is the only space here.
    expect((await local(w).inspect()).kind).toBe("none");
    expect(await local(w).install()).toMatchObject({ ok: false, reason: "payload", tail: [expect.stringContaining("SHA-256")] });
    expect(await w.marks()).toEqual([]);
  });
});

posix("a managed Server", () => {
  test("an equal or older payload is left alone: no update, no upgrade", async () => {
    const w = await world();
    await installed(w, "1.1.0", "c1");
    await payload(w, { version: "1.1.0", commit: "c1" });
    await w.setInfo(managedInfo(w, { version: "1.1.0", commit: "c1" }));
    expect((await local(w).inspect()).update).toBe(false);
    expect(await local(w).upgrade()).toMatchObject({ ok: false });
    await payload(w, { version: "1.0.5", commit: "c9" });
    expect((await local(w).inspect()).update).toBe(false);
    expect(await local(w).upgradeIfIdle()).toEqual({ result: "current" });
    expect((await w.marks()).filter((m) => m.startsWith("installer"))).toEqual([]);
  });

  test("newer and idle: upgraded in place, same prefix and workspace", async () => {
    const w = await world();
    await installed(w);
    await payload(w, { version: "1.1.0" });
    await w.setInfo(managedInfo(w));
    const fake = startFakeSpace({ port: w.port });
    try {
      const asked: string[] = [];
      const ls = local(w, { fetch: (async (url: string, init?: RequestInit) => (asked.push(`${url} ${new Headers(init?.headers).get("authorization") ?? "-"}`), Response.json({ ok: true, busy: false, items: [] }))) as typeof fetch });
      await mkdir(join(w.ws, "run"), { recursive: true });
      await Bun.write(join(w.ws, "run", "operator-token"), "tok\n");
      expect((await ls.inspect()).update).toBe(true);
      expect(await ls.upgradeIfIdle()).toEqual({ result: "upgraded", url: `http://127.0.0.1:${w.port}/` });
      expect(asked).toEqual([`http://127.0.0.1:${w.port}/api/space/activity Bearer tok`]);
      const marks = await w.marks();
      expect(marks).toContain(`AI_SPACE_PREFIX=${w.prefix}`);
      expect(marks).toContain(`SPACE_HOME=${w.ws}`);
      // An upgrade does not claim the program directory: a Server the one-command install put there stays its own.
      expect(marks).toContain("AI_SPACE_INSTALLED_BY=");
      expect(marks).not.toContain("AI_SPACE_INSTALLED_BY=desktop");
    } finally {
      fake.stop();
    }
  });

  test("newer but busy, or the activity cannot be read: deferred, nothing runs", async () => {
    const w = await world();
    await installed(w);
    await payload(w, { version: "1.1.0" });
    await w.setInfo(managedInfo(w));
    const fake = startFakeSpace({ port: w.port });
    try {
      const busy = local(w, { fetch: (async () => Response.json({ ok: true, busy: true, items: [{ kind: "agent", label: "space/assistant" }] })) as unknown as typeof fetch });
      expect(await busy.upgradeIfIdle()).toEqual({ result: "deferred", items: [{ kind: "agent", label: "space/assistant" }] });
      const refused = local(w, { fetch: (async () => new Response("no", { status: 401 })) as unknown as typeof fetch });
      expect(await refused.upgradeIfIdle()).toEqual({ result: "deferred", items: [] });
      expect((await w.marks()).filter((m) => m.startsWith("installer"))).toEqual([]);
    } finally {
      fake.stop();
    }
  });

  test("start, stop and restart go to the installed release's space; uninstall too", async () => {
    const w = await world();
    await installed(w);
    await payload(w, { version: "1.0.0", commit: "c0" });
    await w.setInfo(managedInfo(w, { running: false }));
    let fake: FakeSpace | undefined;
    const started = join(w.home, "started");
    const stopped = join(w.home, "stopped");
    w.env.STUB_START = started;
    w.env.STUB_STOP = stopped;
    const ls = local(w, {
      clock: clock(() => {
        // The service comes up after a start and goes after a stop, as launchd would.
        if (!fake && existsSync(started)) fake = startFakeSpace({ port: w.port });
        if (fake && existsSync(stopped)) {
          fake.stop();
          fake = undefined;
          rmSync(stopped);
          rmSync(started);
        }
      }),
    });
    try {
      const up = await ls.start();
      expect(up).toMatchObject({ ok: true, state: { kind: "managed", url: `http://127.0.0.1:${w.port}/` } });
      const down = await ls.stop();
      expect(down).toMatchObject({ ok: true, state: { kind: "managed" } });
      expect(down.ok && down.state.url).toBeFalsy();
      expect(await ls.uninstall()).toMatchObject({ ok: true });
      const calls = (await w.marks()).filter((m) => !m.endsWith("service info --json"));
      expect(calls).toEqual(["current service start --json", "current service stop --json", "current uninstall --yes --json"]);
      expect(ls.logsPath(await ls.inspect())).toBe(join(w.ws, "logs", "space.log"));
    } finally {
      fake?.stop();
    }
  });
});

posix("starting a managed Server", () => {
  test("on a port of its own, it is stopped whatever answers on the standard one, and Start waits for its own", async () => {
    const w = await world();
    await installed(w);
    await payload(w, { version: "1.0.0", commit: "c0" });
    await w.setInfo(managedInfo(w, { running: false }));
    // Stand-ins only: nothing here asks the real 8700.
    const at = new Set([8700]);
    const asked: string[] = [];
    const probe = async (u: string) => {
      asked.push(u);
      if (!at.has(Number(new URL(u).port))) throw new Error("refused");
      return { status: 200, body: JSON.stringify({ product: "ai-space", version: "9.9.9" }) };
    };
    const ls = new LocalSpace({ platform: "darwin", home: w.home, env: w.env, payloadDir: w.payloadDir, tmp: w.home, probe, clock: clock(() => void at.add(w.port)) });
    const st = await ls.inspect();
    expect(st.kind).toBe("managed");
    expect(st.url).toBeUndefined();
    const v = localView(st);
    expect(v).toMatchObject({ running: false, port: w.port });
    expect(localControls(v).start).toBe(true);
    expect(ownDown({ id: "x", url: `http://127.0.0.1:${w.port}/` }, { ...v, own: ["x"] })).toEqual({ state: "stopped" });
    expect(await ls.start()).toMatchObject({ ok: true, state: { url: `http://127.0.0.1:${w.port}/` } });
    expect(asked.some((u) => u.includes(":8700/"))).toBe(false);
    // One the client does not manage is still looked for on both.
    await w.setInfo({ installed: true, running: false, root: "/x/core", source: "checkout", workspace: w.ws, port: 1, logs: "" });
    expect((await ls.inspect()).url).toBe("http://127.0.0.1:8700/");
  });

  test("one that was told to start and never answers is a failure that says so; one that answers is left alone", async () => {
    const w = await world();
    await installed(w);
    await payload(w, { version: "1.0.0", commit: "c0" });
    await w.setInfo(managedInfo(w, { running: false }));
    const r = await local(w).start();
    expect(r).toMatchObject({ ok: false, silent: true, error: expect.stringContaining(String(w.port)) });
    const starts = async () => (await w.marks()).filter((m) => m.includes(" service start")).length;
    expect(await starts()).toBe(1);
    const fake = startFakeSpace({ port: w.port });
    try {
      expect(await local(w).start()).toMatchObject({ ok: true, state: { url: `http://127.0.0.1:${w.port}/` } });
      expect(await starts()).toBe(1);
    } finally {
      fake.stop();
    }
  });

  test("a command that does not end is given up on, even when what it started keeps its output open", async () => {
    const began = Date.now();
    const r = await execProgram(["/bin/sh", "-c", "echo begun; sleep 6 & wait"], { env: process.env, timeoutMs: 300 });
    expect(r).toMatchObject({ code: -1, stdout: "begun\n", stderr: expect.stringContaining("no end after") });
    expect(Date.now() - began).toBeLessThan(5000);
    // Every verb that changes the Server has a limit, and one that stops it outlasts its drain (360 s).
    const w = await world();
    await installed(w);
    await payload(w, { version: "1.0.0", commit: "c0" });
    await w.setInfo(managedInfo(w, { running: false }));
    const limits: Record<string, number | undefined> = {};
    const ls = local(w, { exec: (argv, o) => ((limits[argv.slice(2).join(" ")] = o.timeoutMs), argv.includes("info") || argv[0] === "tar" ? execProgram(argv, o) : Promise.resolve({ code: -1, stdout: "", stderr: "no end after 90 s" })) });
    expect(await ls.start()).toMatchObject({ ok: false, error: "no end after 90 s" });
    await ls.stop();
    await ls.restart();
    await ls.uninstall();
    expect(limits["service start --json"]).toBeGreaterThan(0);
    for (const verb of ["service stop --json", "service restart --json", "uninstall --yes --json"]) expect(limits[verb]).toBeGreaterThan(360_000);
  });

  test("a start asked for while an upgrade installs waits for it, and finds it running", async () => {
    const w = await world();
    await installed(w);
    await payload(w, { version: "1.1.0", install: `#!/bin/bash\necho "installer begins" >> "$STUB_LOG"\nsleep 0.3\necho "installer ends" >> "$STUB_LOG"\n` });
    await w.setInfo(managedInfo(w, { running: false }));
    let fake: FakeSpace | undefined;
    const ls = local(w, { clock: clock(() => void (fake ??= startFakeSpace({ port: w.port }))) });
    try {
      const [up, started] = await Promise.all([ls.upgradeIfIdle(), ls.start()]);
      expect(up).toMatchObject({ result: "upgraded" });
      expect(started).toMatchObject({ ok: true });
      const marks = await w.marks();
      expect(marks.filter((m) => m.startsWith("installer"))).toEqual(["installer begins", "installer ends"]);
      expect(marks.some((m) => m.includes(" service start"))).toBe(false);
    } finally {
      fake?.stop();
    }
  });
});

describe("a saved Space that cannot be reached", () => {
  const v = { kind: "managed" as const, running: false, port: 8700, update: { state: "current" as const }, own: ["here"] };
  const at = (url: string, id = "here") => ({ id, url });
  const url = "http://127.0.0.1:8700/";

  test("this computer's own, managed and stopped, can be started; while it is, and when it failed, that is said", () => {
    expect(ownDown(at(url), v)).toEqual({ state: "stopped" });
    expect(ownDown(at(url), { ...v, action: "start" })).toEqual({ state: "starting" });
    expect(ownDown(at(url), { ...v, update: { state: "updating", version: "1.1.0" } })).toEqual({ state: "updating", version: "1.1.0" });
    expect(ownDown(at(url), { ...v, error: "bootstrap failed: 5", failed: "start" })).toEqual({ state: "stopped", error: "bootstrap failed: 5" });
    // Another action's error is not why it does not run.
    expect(ownDown(at(url), { ...v, error: "x", failed: "uninstall" })).toEqual({ state: "stopped" });
    expect(startByHand(at(url), v)).toBe(false);
  });

  test("one that runs and does not answer is said to be that, with Restart and no Start", () => {
    const silent = { ...v, silent: true };
    expect(ownDown(at(url), silent)).toEqual({ state: "silent" });
    expect(ownDown(at(url), { ...silent, action: "restart" })).toEqual({ state: "starting" });
    expect(localControls(silent)).toMatchObject({ start: false, stop: true, restart: true });
    expect(localTrayLine(silent)).toEqual({ status: "silent", start: false });
    expect(localTrayLine(v)).toEqual({ status: "stopped", start: true });
  });

  test("any other: a Space elsewhere has no hint, one here the client does not manage names the command", () => {
    expect(ownDown(at("https://space.example.com/"), v)).toBeUndefined();
    expect(startByHand(at("https://space.example.com/"), v)).toBe(false);
    // Another port of this computer (a tunnel, a second Server).
    expect(isOwnSpace("http://127.0.0.1:8701/", 8700)).toBe(false);
    expect(ownDown(at("http://127.0.0.1:8701/"), v)).toBeUndefined();
    expect(startByHand(at("http://127.0.0.1:8701/"), v)).toBe(true);
    for (const kind of ["source", "unknown", "foreign", "none"] as const) {
      expect(ownDown(at(url), { ...v, kind })).toBeUndefined();
      expect(startByHand(at(url), { ...v, kind })).toBe(true);
    }
    // It runs, but the client cannot reach it: starting it would not help.
    expect(ownDown(at(url), { ...v, running: true })).toBeUndefined();
    // Not looked at yet: nothing is claimed.
    expect(ownDown(at(url), LOCAL_LOADING)).toBeUndefined();
    expect(startByHand(at(url), LOCAL_LOADING)).toBe(false);
  });

  test("one on this computer's port that was never seen to be this Server has no Start: it may be a tunnel's", () => {
    for (const u of [url, "http://localhost:8700/"]) {
      expect(ownDown(at(u, "tunnel"), v)).toBeUndefined();
      expect(ownDown(at(u, "tunnel"), { ...v, action: "start" })).toBeUndefined();
      expect(startByHand(at(u, "tunnel"), v)).toBe(true);
    }
    expect(ownDown(at(url), { ...v, own: undefined })).toBeUndefined();
  });

  test("a saved Space is seen to be this Server while the unit runs and answers, and not to be while something answers without it", () => {
    const saved = [at(url), at("http://localhost:8700/", "name"), at("http://127.0.0.1:8701/", "port"), at("https://space.example.com/", "far")];
    const look = { managed: true, port: 8700, unitRuns: true, answers: true };
    expect(seenOwn([], saved, look)).toEqual(["here"]);
    // Stopped, or not answering yet: what was seen stays, and nothing new is claimed.
    expect(seenOwn(["here"], saved, { ...look, unitRuns: false, answers: false })).toEqual(["here"]);
    expect(seenOwn([], saved, { ...look, answers: false })).toEqual([]);
    // Something answers on the port of a stopped Server: a tunnel.
    expect(seenOwn(["here"], saved, { ...look, unitRuns: false })).toEqual([]);
    expect(seenOwn([], saved, { ...look, managed: false })).toEqual([]);
    // Removed since.
    expect(seenOwn(["here", "gone"], saved, { ...look, answers: false })).toEqual(["here"]);
  });
});

describe("what the window shows", () => {
  const base = { workspace: "/w", port: 8700, logs: "/w/logs/space.log" };
  const managedSt = (o: Partial<LocalState> = {}): LocalState => ({ kind: "managed", info: { installed: true, running: true, source: "release", prefix: "/p", root: "/p/current", release: { version: "1.0.0", commit: "a" }, ...base }, url: "http://127.0.0.1:8700/", version: "1.0.0", payload: { version: "1.1.0", commit: "b" }, update: true, ...o });

  test("a managed Server: its place, the update, and every control", () => {
    const v = localView(managedSt());
    expect(v).toMatchObject({ kind: "managed", running: true, version: "1.0.0", location: "/p", workspace: "/w", port: 8700, logs: "/w/logs/space.log", bundled: "1.1.0", update: { state: "available", version: "1.1.0" } });
    expect(localControls(v)).toEqual({ start: false, stop: true, restart: true, update: true, uninstall: true, install: false });
    // Its unit runs, but nothing answers; then neither.
    const down = managedSt({ url: undefined, update: false });
    expect(localView(down)).toMatchObject({ running: false, silent: true });
    down.info!.running = false;
    expect(localView(down).silent).toBeUndefined();
    expect(localControls(localView(down))).toMatchObject({ start: true, stop: false, update: false });
    // While something runs, nothing else is offered.
    expect(localControls(localView(managedSt(), { action: "stop" }))).toEqual({ start: false, stop: false, restart: false, update: false, uninstall: false, install: false });
    expect(localView(managedSt(), { update: { state: "deferred", version: "1.1.0", items: ["space/assistant"] } }).update).toEqual({ state: "deferred", version: "1.1.0", items: ["space/assistant"] });
  });

  test("from source, foreign or unknown: shown, never controlled, never updated", () => {
    for (const kind of ["source", "foreign", "unknown"] as const) {
      const v = localView(managedSt({ kind }));
      expect(v.update).toEqual({ state: "current" });
      expect(Object.values(localControls(v)).some(Boolean)).toBe(false);
    }
  });

  test("none: install is offered only with a payload", () => {
    expect(localControls(localView({ kind: "none", payload: { version: "1.1.0", commit: "b" }, update: false })).install).toBe(true);
    expect(localControls(localView({ kind: "none", payloadProblem: "none", update: false })).install).toBe(false);
  });
});
