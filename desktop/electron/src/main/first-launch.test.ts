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
import { Connections } from "./connections.ts";
import { FirstLaunch, watchConnections } from "./first-launch.ts";
import { LocalSpace, type LocalState } from "./local-space.ts";
import { eventually } from "../../../../src/space/testing.ts";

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
    saved: () => false,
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
    const said: FirstLaunchView = { phase: "choose", found: false, local: "source", bundled: true, detail: "/home/a/.ai-space/core" };
    expect(r.fl.state).toEqual(said);
    // Neither the start of the client nor the button does anything to it.
    await r.fl.open();
    expect(r.fl.state).toEqual(said);
    expect(await r.fl.connectLocal()).toMatchObject({ ok: false });
    expect(r.fl.state).toEqual(said);
    expect(await readFile(f.log, "utf8").catch(() => "never ran")).toBe("never ran");
    expect(bars(r.states)).toEqual([]);
  });

  test("a copy without a payload says so and runs nothing", async () => {
    const f = await fixture();
    const states: FirstLaunchView[] = [];
    const fl = new FirstLaunch({ local: new LocalSpace({ platform: "darwin", home: f.home, env: {}, ports: [f.port], sandbox: true }), onState: (v) => states.push(v), onFound: () => {}, saved: () => false, tick: 0 });
    await fl.look();
    expect(fl.state).toEqual({ phase: "choose", found: false, local: "none", bundled: false });
    expect(await fl.connectLocal()).toMatchObject({ ok: false, reason: "payload" });
    expect(fl.state).toEqual({ phase: "choose", found: false, local: "none", bundled: false });
    expect(states.some((s) => s.phase === "installing")).toBe(false);
  });
});

/** A stand-in for this computer's Space: what a look says, and what a start leaves; every call is kept. */
function stand(st: Partial<LocalState>, started: { ok: true; state: LocalState } | { ok: false; error: string; silent?: true } = { ok: false, error: "no" }) {
  const calls: string[] = [];
  const now: LocalState = { kind: "none", update: false, payload: { version: "1.0.0", commit: "a" }, ...st };
  const local = {
    inspect: async () => (calls.push("look"), now),
    start: async () => (calls.push("start"), started),
    restart: async () => (calls.push("restart"), { ok: true as const, state: { ...now, url: URL_HERE } }),
    install: async () => (calls.push("install"), { ok: true as const, url: URL_HERE }),
  } as unknown as LocalSpace;
  return { local, calls, now };
}
const URL_HERE = "http://127.0.0.1:8700/";

describe("when the client acts by itself", () => {
  /** The saved Spaces in a folder of their own, and a first launch that saves what it finds there. */
  async function client(st: ReturnType<typeof stand>, saved: string[] = [], had?: { folder: string; removed: boolean }) {
    const kept = had ?? { folder: await mkdtemp(join(dir, "conns-")), removed: false };
    const c = new Connections(kept.folder);
    await c.load();
    for (const url of saved) await c.add("", url);
    const states: string[] = [];
    const fl = new FirstLaunch({ local: st.local, tick: 0, onState: (v) => states.push(v.phase === "connecting" && v.starting ? "starting" : v.phase), onFound: async (url) => void (await c.add("This Mac", url, { makeDefault: true })), saved: () => c.all().length > 0 });
    const urls = () => c.all().map((x) => x.url);
    /** What a removal set going has settled. */
    const settle = async () => {
      await eventually(() => fl.state.phase !== "looking" && fl.state.phase !== "connecting");
    };
    const start = () => watchConnections(fl, c, { get: () => kept.removed, set: (v) => (kept.removed = v) });
    return { c, fl, states, urls, settle, start, kept };
  }

  test("a Space that answers here is opened at the start, without a question", async () => {
    const st = stand({ kind: "foreign", url: URL_HERE });
    const k = await client(st);
    await k.start();
    expect(k.urls()).toEqual([URL_HERE]);
    expect(k.states).toEqual(["looking", "connecting"]);
    expect(st.calls).toEqual(["look"]);
  });

  test("the client's own Server, stopped, is started first and said to be starting", async () => {
    const st = stand({ kind: "managed" }, { ok: true, state: { kind: "managed", update: false, url: URL_HERE } });
    const k = await client(st);
    await k.start();
    expect(k.urls()).toEqual([URL_HERE]);
    expect(k.states).toEqual(["looking", "starting"]);
    expect(st.calls).toEqual(["look", "start"]);
  });

  test("one that does not start: the reason stays on the page, nothing is saved, and the button tries again", async () => {
    const st = stand({ kind: "managed" }, { ok: false, error: "bootstrap failed: 5" });
    const k = await client(st);
    await k.start();
    expect(k.fl.state).toEqual({ phase: "failed", reason: "start", tail: ["bootstrap failed: 5"] });
    expect(k.urls()).toEqual([]);
    await k.fl.connectLocal();
    expect(st.calls).toEqual(["look", "start", "look", "start"]);
  });

  test("the client's own Server that runs and does not answer is waited for, never restarted by itself; a click restarts it", async () => {
    const st = stand({ kind: "managed", info: { installed: true, running: true, workspace: "/w", port: 8700, logs: "" } }, { ok: false, error: "nothing answers", silent: true });
    const k = await client(st);
    await k.start();
    expect(st.calls).toEqual(["look", "start"]);
    expect(k.fl.state).toEqual({ phase: "failed", reason: "hangs", tail: ["nothing answers"] });
    await k.fl.look();
    expect(k.fl.state).toMatchObject({ phase: "choose", local: "managed", silent: true });
    await k.fl.connectLocal();
    expect(st.calls.slice(3)).toEqual(["look", "restart"]);
    expect(k.urls()).toEqual([URL_HERE]);
  });

  test("nothing here: nothing is installed until the button is clicked; Check Again does not either", async () => {
    const st = stand({});
    const k = await client(st);
    await k.start();
    await k.fl.open();
    expect(k.fl.state).toEqual({ phase: "choose", found: false, local: "none", bundled: true });
    expect(st.calls).toEqual(["look", "look"]);
    await k.fl.connectLocal();
    expect(st.calls).toEqual(["look", "look", "look", "install"]);
    expect(k.urls()).toEqual([URL_HERE]);
  });

  test("with a Space saved nothing is looked at, saved or started, whatever is on this computer", async () => {
    for (const here of [stand({ kind: "foreign", url: URL_HERE }), stand({ kind: "managed" }), stand({})]) {
      const k = await client(here, ["https://space.example.com"]);
      await k.start();
      await k.c.add("Office", "https://office.example.com");
      await k.c.remove(k.c.all()[0]!.id);
      await Bun.sleep(5);
      expect(here.calls).toEqual([]);
      expect(k.states).toEqual([]);
      expect(k.urls()).toEqual(["https://office.example.com/"]);
    }
  });

  test("the last Space removed does not come back by itself, running or stopped: only a click opens it again", async () => {
    for (const here of [stand({ kind: "foreign", url: URL_HERE }), stand({ kind: "managed" }, { ok: true, state: { kind: "managed", update: false, url: URL_HERE } })]) {
      const k = await client(here);
      await k.start();
      for (let round = 0; round < 2; round++) {
        expect(k.urls()).toEqual([URL_HERE]);
        const before = here.calls.length;
        await k.c.remove(k.c.all()[0]!.id);
        await k.settle();
        await Bun.sleep(5);
        // One look, so the page can say what its button does.
        expect(here.calls.slice(before)).toEqual(["look"]);
        expect(k.fl.state).toMatchObject({ phase: "choose", local: here.now.kind });
        expect(k.urls()).toEqual([]);
        await k.fl.connectLocal();
      }
      expect(k.urls()).toEqual([URL_HERE]);
    }
  });

  test("nor at the next starts of the client, until any Space was saved again", async () => {
    for (const here of [stand({ kind: "foreign", url: URL_HERE }), stand({ kind: "managed" }, { ok: true, state: { kind: "managed", update: false, url: URL_HERE } })]) {
      const first = await client(here);
      await first.start();
      expect(first.kept.removed).toBe(false);
      await first.c.remove(first.c.all()[0]!.id);
      await first.settle();
      for (let n = 0; n < 2; n++) {
        const before = here.calls.length;
        const next = await client(here, [], first.kept);
        await next.start();
        expect(here.calls.slice(before)).toEqual(["look"]);
        expect(next.fl.state).toMatchObject({ phase: "choose", local: here.now.kind });
        expect(next.urls()).toEqual([]);
      }
      // A Space elsewhere is connected to, and its removal counts as one again.
      const later = await client(here, [], first.kept);
      await later.start();
      const c = await later.c.add("Server", "https://space.example.com");
      expect(first.kept.removed).toBe(false);
      await later.c.remove(c.id);
      await later.settle();
      expect(first.kept.removed).toBe(true);
      // The click opens the one here, and with it the client is as new.
      await later.fl.connectLocal();
      expect(later.urls()).toEqual([URL_HERE]);
      expect(first.kept.removed).toBe(false);
    }
  });

  test("a Space saved while the client still looks is not taken over, nor is it after it was removed again", async () => {
    for (const thenRemoved of [false, true]) {
      const st = stand({ kind: "foreign", url: URL_HERE });
      const k = await client(st);
      let go = () => {};
      const look = st.local.inspect.bind(st.local);
      st.local.inspect = async () => {
        await new Promise<void>((r) => (go = r));
        return look();
      };
      const opening = k.start();
      const c = await k.c.add("Server", "https://space.example.com");
      if (thenRemoved) await k.c.remove(c.id);
      go();
      await opening;
      expect(k.urls()).toEqual(thenRemoved ? [] : ["https://space.example.com/"]);
      expect(k.fl.state).toMatchObject({ phase: "choose", found: true });
    }
  });

  /** A stand-in whose given step waits until it is let go. */
  const held = (st: ReturnType<typeof stand>, step: "inspect" | "start" | "install") => {
    const gate = Promise.withResolvers<void>();
    const reached = Promise.withResolvers<void>();
    const local = st.local as unknown as Record<string, () => Promise<unknown>>;
    const run = local[step]!;
    local[step] = async () => (reached.resolve(), await gate.promise, run());
    return { reached: reached.promise, go: gate.resolve };
  };
  const up = { ok: true as const, state: { kind: "managed" as const, update: false, url: URL_HERE } };
  /** Each way this computer's Space becomes ready: found, started, installed; by the button or by itself. */
  const ways = [
    { step: "inspect", st: () => stand({ kind: "foreign", url: URL_HERE }), act: "connectLocal" },
    { step: "start", st: () => stand({ kind: "managed" }, up), act: "connectLocal" },
    { step: "install", st: () => stand({}), act: "connectLocal" },
    { step: "inspect", st: () => stand({ kind: "foreign", url: URL_HERE }), act: "open" },
    { step: "start", st: () => stand({ kind: "managed" }, up), act: "open" },
  ] as const;

  test("a Space on another computer added while this one is found, started or installed stays the open and default one", async () => {
    for (const way of ways) {
      const st = way.st();
      const k = await client(st, ["https://first.example.com"]);
      await k.start();
      await k.c.remove(k.c.all()[0]!.id);
      await k.settle();
      const hold = held(st, way.step);
      const doing = k.fl[way.act]();
      await hold.reached;
      await k.c.add("Server", "https://space.example.com", { makeDefault: true });
      hold.go();
      await doing;
      expect(k.urls()).toEqual(["https://space.example.com/"]);
      expect(k.c.default?.url).toBe("https://space.example.com/");
      expect(k.fl.state).toMatchObject({ phase: "choose", found: true });
    }
  });

  test("while the form for another computer is open nothing is opened over it; closed again in time, it goes on", async () => {
    for (const way of ways)
      for (const closed of [false, true]) {
        const st = way.st();
        const k = await client(st);
        const hold = held(st, way.step);
        const doing = k.fl[way.act]();
        await hold.reached;
        k.fl.elsewhere(true);
        if (closed) k.fl.elsewhere(false);
        hold.go();
        await doing;
        expect(k.urls()).toEqual(closed ? [URL_HERE] : []);
        if (closed) continue;
        // Back from the form, the button opens it.
        expect(k.fl.state).toMatchObject({ phase: "choose", found: true });
        k.fl.elsewhere(false);
        await k.fl.connectLocal();
        expect(k.urls()).toEqual([URL_HERE]);
      }
  });

  test("a look that fails says it cannot tell, and installs nothing", async () => {
    const st = stand({});
    st.local.inspect = () => Promise.reject(new Error("EIO"));
    const k = await client(st);
    await k.start();
    expect(k.fl.state).toMatchObject({ phase: "choose", found: false, local: "unknown" });
    expect(await k.fl.connectLocal()).toMatchObject({ ok: false });
    expect(st.calls).toEqual([]);
  });
});
