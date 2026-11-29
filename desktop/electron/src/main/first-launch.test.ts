/**
 * The first launch's installer path, run for real against a stand-in installer (never the release's):
 * a stub `install.sh` in a mirror folder or behind a mirror URL (`AI_SPACE_DOWNLOAD`), which prints
 * the real installer's step lines, records how it was run, and exits; the Space it "started" is the
 * fake Space, started on the asked port once the client begins to wait for it. Nothing here touches
 * ~/.ai-space or port 8700: the home is a temporary folder and the ports are the test's own.
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { chmod, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type FakeSpace, startFakeSpace } from "../../dev/fake-space.ts";
import type { FirstLaunchView } from "../shared/state.ts";
import { FirstLaunch } from "./first-launch.ts";

let dir: string;
beforeAll(async () => {
  dir = await mkdtemp(join(tmpdir(), "electron-install-test-"));
});
afterAll(async () => {
  await rm(dir, { recursive: true, force: true });
});

/** The real installer's step lines (release/get.sh), as installStageOf reads them. */
const STEPS = ["ai-space: looking for the latest release", "ai-space: downloading ai-space-0.3.9-darwin-arm64.tar.gz", "ai-space 0.3.9 (darwin-arm64) in /tmp/x", "ai-space core: installed", "ai-space is running at http://127.0.0.1:0/"];

async function stub(folder: string, o: { exit?: number; body?: string } = {}): Promise<string> {
  const log = join(folder, "run.log");
  const body =
    o.body ??
    `#!/bin/bash
{ echo "argv0=$0"; echo "args=$*"; echo "AI_SPACE_NO_OPEN=$AI_SPACE_NO_OPEN"; echo "AI_SPACE_DOWNLOAD=$AI_SPACE_DOWNLOAD"; echo "PATH=$PATH"; } > "${log}"
${STEPS.map((l) => `echo "${l}"; sleep 0.05`).join("\n")}
echo "a warning on stderr" >&2
exit ${o.exit ?? 0}
`;
  await writeFile(join(folder, "install.sh"), body);
  await chmod(join(folder, "install.sh"), 0o644);
  return log;
}

/** A port nothing answers on yet. */
function freePort(): number {
  const s = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: () => new Response() });
  const p = s.port!;
  s.stop(true);
  return p;
}

function run(o: { download: string; port: number; startSpace?: boolean }) {
  const states: FirstLaunchView[] = [];
  let found = "";
  let fake: FakeSpace | undefined;
  let t = 1_000_000;
  const fl = new FirstLaunch({
    platform: "darwin",
    home: dir,
    env: { AI_SPACE_DOWNLOAD: o.download, PATH: "/opt/custom/bin", HOME: dir },
    ports: [o.port],
    onState: (v) => states.push(v),
    onFound: (u) => void (found = u),
    // Each reading of the clock is a second later, so the bar moves as over a real install.
    now: () => (t += 1000),
    sleep: async () => {
      // The client waits for the Space the installer started: it comes up now.
      if (o.startSpace && !fake) fake = startFakeSpace({ port: o.port });
      await Bun.sleep(5);
    },
  });
  return { fl, states, found: () => found, stop: () => fake?.stop() };
}

describe("the installer, run", () => {
  test("from a mirror folder: bash runs it with the installer's environment, the bar follows its steps, then the Space is found", async () => {
    const mirror = await mkdtemp(join(dir, "mirror-"));
    const log = await stub(mirror);
    const port = freePort();
    const r = run({ download: mirror, port, startSpace: true });
    try {
      const outcome = await r.fl.connectLocal();
      expect(outcome).toEqual({ ok: true, url: `http://127.0.0.1:${port}/` });
      expect(r.found()).toBe(`http://127.0.0.1:${port}/`);
    } finally {
      r.stop();
    }
    const ran = Object.fromEntries((await readFile(log, "utf8")).trim().split("\n").map((l) => [l.slice(0, l.indexOf("=")), l.slice(l.indexOf("=") + 1)]));
    // A copy in a folder of its own, run by /bin/bash, with AI_SPACE_NO_OPEN and the mirror; a GUI app's bare PATH gets the system's tools first.
    expect(ran.argv0).toMatch(/ai-space-install-[^/]+\/install\.sh$/);
    expect(ran.argv0!.startsWith(mirror)).toBe(false);
    expect(ran.AI_SPACE_NO_OPEN).toBe("1");
    expect(ran.AI_SPACE_DOWNLOAD).toBe(mirror);
    expect(ran.PATH).toBe("/usr/bin:/bin:/usr/sbin:/sbin:/opt/custom/bin");
    // The copy is removed afterwards.
    expect(await readdir(join(ran.argv0!, "..")).catch(() => "gone")).toBe("gone");
    // The bar: never back, through every step, "starting" once the installer ended.
    const bars = r.states.filter((s): s is Extract<FirstLaunchView, { phase: "installing" }> => s.phase === "installing");
    const values = bars.map((s) => s.progress);
    expect(values.length).toBeGreaterThanOrEqual(2);
    for (let i = 1; i < values.length; i++) expect(values[i]!).toBeGreaterThanOrEqual(values[i - 1]!);
    expect(values.at(-1)!).toBeGreaterThan(0.8);
    expect(values.at(-1)!).toBeLessThan(1);
    expect(bars.at(-1)!.starting).toBe(true);
    expect(r.states[0]!.phase).toBe("connecting");
  });

  test("the installer fails: its exit code and last lines are shown", async () => {
    const mirror = await mkdtemp(join(dir, "mirror-"));
    await stub(mirror, { exit: 3 });
    const r = run({ download: mirror, port: freePort() });
    const outcome = await r.fl.connectLocal();
    expect(outcome).toMatchObject({ ok: false, reason: "failed", code: 3 });
    expect(r.fl.state).toMatchObject({ phase: "failed", reason: "failed", code: 3 });
    const tail = (r.fl.state as { tail: string[] }).tail;
    expect(tail).toContain("ai-space core: installed");
    expect(tail.at(-1)).toBe("a warning on stderr");
  });

  test("the installer ends but no Space answers: said so, not waited on forever", async () => {
    const mirror = await mkdtemp(join(dir, "mirror-"));
    await stub(mirror);
    const r = run({ download: mirror, port: freePort() });
    expect(await r.fl.connectLocal()).toMatchObject({ ok: false, reason: "silent" });
  });

  test("what is not the installer never reaches bash: an HTML page, a 404 from the mirror", async () => {
    const mirror = await mkdtemp(join(dir, "mirror-"));
    const log = await stub(mirror, { body: "<html>Not found</html>" });
    const a = run({ download: mirror, port: freePort() });
    expect(await a.fl.connectLocal()).toMatchObject({ ok: false, reason: "download" });
    expect(await readFile(log, "utf8").catch(() => "never ran")).toBe("never ran");

    const served = await mkdtemp(join(dir, "served-"));
    const servedLog = await stub(served);
    const http = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: (req) => (new URL(req.url).pathname === "/ok/install.sh" ? new Response(Bun.file(join(served, "install.sh"))) : new Response("nope", { status: 404 })) });
    try {
      const b = run({ download: `http://127.0.0.1:${http.port}/missing/`, port: freePort() });
      expect(await b.fl.connectLocal()).toMatchObject({ ok: false, reason: "download", tail: [expect.stringContaining("HTTP 404")] });
      // A mirror URL that has it: downloaded, then run.
      const port = freePort();
      const c = run({ download: `http://127.0.0.1:${http.port}/ok`, port, startSpace: true });
      try {
        expect(await c.fl.connectLocal()).toEqual({ ok: true, url: `http://127.0.0.1:${port}/` });
      } finally {
        c.stop();
      }
      expect(await readFile(servedLog, "utf8")).toContain(`AI_SPACE_DOWNLOAD=http://127.0.0.1:${http.port}/ok`);
    } finally {
      http.stop(true);
    }
  });
});
