import { describe, expect, test } from "bun:test";
import { newer as cliNewer } from "../../../../src/cli/service.ts";
import { LOCAL_DEFAULT_URL } from "./connections.ts";
import {
  answersAsSpace,
  candidatePorts,
  ceilings,
  classifyLocal,
  type Clock,
  findLocalSpace,
  INSTALLER_ENV,
  INSTALL_STAGES,
  InstallProgress,
  installStageOf,
  localSpaceUrl,
  newer,
  parseServiceInfo,
  payloadIsNewer,
  outputTail,
  parseEnvText,
  portFromEnv,
  type Probe,
  waitForLocalSpace,
  workspaceEnvFile,
} from "./first-launch.ts";

const IDENTITY = JSON.stringify({ product: "ai-space", api: 1, version: "0.3.0", edition: "server" });

/** A clock that only moves when something sleeps. */
function fakeClock(): Clock & { slept: number[] } {
  let t = 1_000;
  const slept: number[] = [];
  return {
    slept,
    now: () => t,
    sleep: async (ms) => {
      slept.push(ms);
      t += ms;
    },
  };
}

/** Answers per URL; anything else refuses the connection. */
function probeOf(answers: Record<string, { status: number; body: string }>): Probe & { asked: string[] } {
  const asked: string[] = [];
  const probe = async (url: string) => {
    asked.push(url);
    const a = answers[url];
    if (!a) throw new Error("connection refused");
    return a;
  };
  return Object.assign(probe, { asked });
}

describe("looking for a Space on this computer", () => {
  test("the workspace's .env is under SPACE_HOME, else ~/.ai-space", () => {
    expect(workspaceEnvFile("/home/ada")).toBe("/home/ada/.ai-space/.env");
    expect(workspaceEnvFile("/home/ada/", "")).toBe("/home/ada/.ai-space/.env");
    expect(workspaceEnvFile("/home/ada", "/srv/space/")).toBe("/srv/space/.env");
  });

  test("the .env is read as the service reads it", () => {
    const text = ["# workspace", "SPACE_PORT=8700", "# SPACE_HUB_TOKEN=x", 'export SPACE_NAME="old name"', "", "OTHER='x y'", "=nokey", "noequals", ""].join("\n");
    expect(parseEnvText(text)).toEqual({ SPACE_PORT: "8700", SPACE_NAME: "old name", OTHER: "x y" });
  });

  test("SPACE_PORT is read from the .env text", () => {
    expect(portFromEnv("SPACE_HOST=127.0.0.1\nSPACE_PORT=8710\n")).toBe(8710);
    expect(portFromEnv('export SPACE_PORT="9000"\n')).toBe(9000);
    expect(portFromEnv("# SPACE_PORT=8710\n")).toBeUndefined();
    expect(portFromEnv("SPACE_PORT=\n")).toBeUndefined();
    expect(portFromEnv("SPACE_PORT=http\n")).toBeUndefined();
    expect(portFromEnv("SPACE_PORT=0\n")).toBeUndefined();
    expect(portFromEnv("SPACE_PORT=70000\n")).toBeUndefined();
    expect(portFromEnv("")).toBeUndefined();
  });

  test("the candidates are the workspace's port, then 8700", () => {
    expect(candidatePorts()).toEqual([8700]);
    expect(candidatePorts("SPACE_NAME=home\n")).toEqual([8700]);
    expect(candidatePorts("SPACE_PORT=8710\n")).toEqual([8710, 8700]);
    expect(candidatePorts("SPACE_PORT=8700\n")).toEqual([8700]);
  });

  test("the standard port's address is the one the app already saves", () => {
    expect(localSpaceUrl(8700)).toBe(LOCAL_DEFAULT_URL);
    expect(localSpaceUrl(8710)).toBe("http://127.0.0.1:8710/");
  });

  test("only JSON that says product ai-space is a Space", () => {
    expect(answersAsSpace(200, IDENTITY)).toBe(true);
    expect(answersAsSpace(200, JSON.stringify({ product: "ai-space", api: 99 }))).toBe(true);
    expect(answersAsSpace(200, JSON.stringify({ product: "other" }))).toBe(false);
    expect(answersAsSpace(200, "<html>a router</html>")).toBe(false);
    expect(answersAsSpace(200, "null")).toBe(false);
    expect(answersAsSpace(200, '"ai-space"')).toBe(false);
    expect(answersAsSpace(404, IDENTITY)).toBe(false);
    expect(answersAsSpace(302, "")).toBe(false);
  });

  test("the first candidate that answers as a Space is found", async () => {
    const both = probeOf({ "http://127.0.0.1:8710/api/space": { status: 200, body: IDENTITY }, "http://127.0.0.1:8700/api/space": { status: 200, body: IDENTITY } });
    expect(await findLocalSpace([8710, 8700], both)).toBe("http://127.0.0.1:8710/");
    expect(both.asked).toEqual(["http://127.0.0.1:8710/api/space"]);

    const second = probeOf({ "http://127.0.0.1:8700/api/space": { status: 200, body: IDENTITY } });
    expect(await findLocalSpace([8710, 8700], second)).toBe("http://127.0.0.1:8700/");
    expect(second.asked).toEqual(["http://127.0.0.1:8710/api/space", "http://127.0.0.1:8700/api/space"]);
  });

  test("another program on the port, or nothing, is not found", async () => {
    expect(await findLocalSpace([8700], probeOf({ "http://127.0.0.1:8700/api/space": { status: 200, body: "<html></html>" } }))).toBeUndefined();
    expect(await findLocalSpace([8700], probeOf({ "http://127.0.0.1:8700/api/space": { status: 404, body: "" } }))).toBeUndefined();
    expect(await findLocalSpace([8700], probeOf({}))).toBeUndefined();
  });

  test("waiting looks again until a Space answers", async () => {
    const clock = fakeClock();
    let looks = 0;
    const url = await waitForLocalSpace(async () => (++looks < 4 ? undefined : "http://127.0.0.1:8700/"), clock);
    expect(url).toBe("http://127.0.0.1:8700/");
    expect(looks).toBe(4);
    expect(clock.slept).toEqual([1000, 1000, 1000]);
  });

  test("waiting gives up after about 30 seconds", async () => {
    const clock = fakeClock();
    let looks = 0;
    expect(await waitForLocalSpace(async () => void looks++, clock)).toBeUndefined();
    expect(looks).toBe(31);
    expect(clock.slept.reduce((a, b) => a + b, 0)).toBe(30_000);
  });

  test("a slow look counts against the time", async () => {
    const clock = fakeClock();
    let looks = 0;
    // Each look takes 4 s (two candidates timing out).
    const find = async () => {
      looks++;
      await clock.sleep(4000);
      return undefined;
    };
    expect(await waitForLocalSpace(find, clock)).toBeUndefined();
    expect(looks).toBeLessThanOrEqual(7);
  });
});

describe("the installer", () => {
  test("is told not to open a browser", () => {
    expect(INSTALLER_ENV).toEqual({ AI_SPACE_NO_OPEN: "1" });
  });

  test("the tail is the last lines, without the empty end", () => {
    const lines = Array.from({ length: 20 }, (_, i) => `line ${i + 1}`);
    expect(outputTail([...lines, "", " "], 3)).toEqual(["line 18", "line 19", "line 20"]);
    expect(outputTail(["only"], 3)).toEqual(["only"]);
    expect(outputTail([], 3)).toEqual([]);
  });
});

describe("who has this computer's Space", () => {
  const info = (o: Partial<ReturnType<typeof parseServiceInfo> & object> = {}) => ({ installed: true, running: true, workspace: "/w", port: 8700, logs: "", ...o });

  test("decided by the unit, not by a folder", () => {
    expect(classifyLocal(info({ installed: false }), false, true)).toBe("none");
    expect(classifyLocal(info({ installed: false }), true, true)).toBe("foreign");
    expect(classifyLocal(info({ source: "release", prefix: "/p", running: false }), false, true)).toBe("managed");
    expect(classifyLocal(info({ source: "release", prefix: "/p" }), true, true)).toBe("managed");
    // A stopped Server deployed from a checkout is never "none": nothing is installed over it.
    expect(classifyLocal(info({ source: "checkout", running: false }), false, true)).toBe("source");
    expect(classifyLocal(info({ source: "checkout" }), true, true)).toBe("source");
    expect(classifyLocal(info({ source: "unknown" }), false, true)).toBe("unknown");
    expect(classifyLocal(info({ source: "release" }), false, true)).toBe("unknown");
  });

  test("without an answer from any space: only the port says something, and a failed ask is not none", () => {
    expect(classifyLocal(undefined, true, false)).toBe("foreign");
    expect(classifyLocal(undefined, false, false)).toBe("none");
    expect(classifyLocal(undefined, false, true)).toBe("unknown");
  });

  test("reads space service info --json", () => {
    const out = `[service] noise\n${JSON.stringify({ ok: true, installed: true, running: false, root: "/p/current", source: "release", prefix: "/p", release: { version: "1.0.0", commit: "abc", os: "macos" }, workspace: "/w", port: 8711, logs: "/w/logs/space.log", extra: 1 })}\n`;
    expect(parseServiceInfo(out)).toEqual({ installed: true, running: false, root: "/p/current", source: "release", prefix: "/p", release: { version: "1.0.0", commit: "abc" }, workspace: "/w", port: 8711, logs: "/w/logs/space.log" });
    expect(parseServiceInfo('{"ok":true,"installed":false,"workspace":"/w"}')).toEqual({ installed: false, running: false, workspace: "/w", port: 8700, logs: "" });
    expect(parseServiceInfo('{"ok":false,"error":"x"}')).toBeUndefined();
    expect(parseServiceInfo("error: unknown verb info")).toBeUndefined();
    expect(parseServiceInfo("{not json")).toBeUndefined();
  });

  test("versions compare as the space command compares them", () => {
    for (const [a, b] of [["0.10.0", "0.9.9"], ["v1.0.0", "1.0.0"], ["0.2.0", "0.2.1"], ["1.2.3-dev.abc", "1.2.2"], ["1.2.3", "1.2.3-dev.x"]] as const) expect([a, b, newer(a, b)]).toEqual([a, b, cliNewer(a, b)]);
  });

  test("the payload replaces a release only when it is newer, or the same version from another commit", () => {
    expect(payloadIsNewer({ version: "0.4.0", commit: "b" }, { version: "0.3.9", commit: "a" })).toBe(true);
    expect(payloadIsNewer({ version: "0.3.9", commit: "b" }, { version: "0.3.9", commit: "a" })).toBe(true);
    expect(payloadIsNewer({ version: "0.3.9", commit: "a" }, { version: "0.3.9", commit: "a" })).toBe(false);
    expect(payloadIsNewer({ version: "0.3.8", commit: "b" }, { version: "0.3.9", commit: "a" })).toBe(false);
    expect(payloadIsNewer({ version: "0.3.9-dev.1", commit: "b" }, { version: "0.3.9", commit: "a" })).toBe(false);
  });
});

describe("the install progress bar", () => {
  test("the installer's lines mark its steps, on Linux, macOS and Windows alike", () => {
    expect(installStageOf("ai-space 0.3.0 (bd7cae0) in /home/a/.local/share/ai-space/releases/0.3.0")).toBe("placing");
    expect(installStageOf("ai-space 0.3.0 (bd7cae0) in C:\\Users\\a\\AppData\\Local\\ai-space\\releases\\0.3.0")).toBe("placing");
    expect(installStageOf("ai-space core: installed, answering on 127.0.0.1:8700 (workspace /home/a/.ai-space)")).toBe("apps");
    expect(installStageOf("ai-space core: installed without its background service (AI_SPACE_SKIP_SERVICE is set; workspace /w)")).toBe("apps");
    expect(installStageOf("default apps: an installer failed")).toBeUndefined();
    expect(installStageOf("ai-space: downloading x.tar.gz")).toBeUndefined();
  });

  test("starts at unpacking, only goes forward and stays below 1", () => {
    let t = 1_000_000;
    const p = new InstallProgress(t);
    expect(p.stage).toBe("unpacking");
    let last = p.value(t);
    expect(last).toBe(0);
    for (const line of ["noise", "ai-space 0.3.0 (abc) in /x", "ai-space core: installed, answering"]) {
      t += 600_000;
      const creeping = p.value(t);
      expect(creeping).toBeGreaterThanOrEqual(last);
      p.read(line, t);
      last = p.value(t);
      expect(last).toBeGreaterThanOrEqual(creeping);
    }
    p.enter("starting", t);
    expect(p.stage).toBe("starting");
    expect(p.value(t + 3_600_000)).toBeLessThan(1);
    p.read("ai-space 0.3.0 (abc) in /x", t);
    expect(p.stage).toBe("starting");
  });

  test("is a function of the clock alone: reading it more often changes nothing", () => {
    const once = new InstallProgress(0);
    const often = new InstallProgress(0);
    for (let t = 0; t <= 3000; t += 7) often.value(t);
    expect(often.value(3000)).toBe(once.value(3000));
    once.read("ai-space 1 (a) in /x", 3000);
    for (let t = 3000; t <= 9000; t += 13) often.value(t);
    often.read("ai-space 1 (a) in /x", 3000);
    expect(often.value(9000)).toBe(once.value(9000));
  });

  test("the ceilings follow from the usual lengths, rise and stay below 1", () => {
    expect(INSTALL_STAGES.map((s) => s.stage)).toEqual(["unpacking", "placing", "apps", "starting"]);
    expect(INSTALL_STAGES.map((s) => s.to)).toEqual(ceilings(INSTALL_STAGES));
    for (let i = 1; i < INSTALL_STAGES.length; i++) expect(INSTALL_STAGES[i - 1]!.to).toBeLessThan(INSTALL_STAGES[i]!.to);
    expect(INSTALL_STAGES.at(-1)!.to).toBeLessThan(1);
  });

  test("a step that ends early makes no jump", () => {
    const p = new InstallProgress(0);
    const before = p.value(1_000);
    p.read("ai-space 1.0.0 (abc) in /x", 1_000);
    expect(p.value(1_000)).toBeCloseTo(before, 9);
    expect(p.value(2_000)).toBeGreaterThan(before);
  });

  test("steps of their usual length move the bar evenly, to 95 %", () => {
    // Each step taking its usual length, the bar moves at one pace, 1 % at most off a straight line.
    const total = INSTALL_STAGES.reduce((sum, s) => sum + s.seconds, 0);
    const p = new InstallProgress(0);
    let t = 0;
    for (const s of INSTALL_STAGES) {
      p.enter(s.stage, t);
      for (let x = 0; x < s.seconds; x += 0.5) {
        const at = t + x * 1000;
        expect(Math.abs(p.value(at) - (0.95 * at) / 1000 / total)).toBeLessThanOrEqual(0.01);
      }
      t += s.seconds * 1000;
    }
    expect(p.value(t)).toBeCloseTo(0.95, 6);
  });
});
