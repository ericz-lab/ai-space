import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { chmod, mkdir, mkdtemp, rm, symlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { WINDOWS } from "../src/space/testing.ts";

/**
 * release/get.sh, the one-command installer, against a release made up here: a Server archive whose
 * install.sh only leaves a mark, its SHA256SUMS, served as file:// URLs. Stand-ins answer for
 * `uname` (so both systems are tried on whichever runs the tests), for the systemd user manager and
 * for launchd. Nothing is installed and no service starts.
 */

const SCRIPT = join(import.meta.dir, "get.sh");

type Machine = { os: "Linux" | "Darwin"; cpu: "x86_64" | "arm64" | "aarch64" };
const INTEL_MAC: Machine = { os: "Darwin", cpu: "x86_64" };
const LINUX: Machine = { os: "Linux", cpu: "x86_64" };
const MAC: Machine = { os: "Darwin", cpu: "arm64" };
const platOf = (m: Machine) => `${m.os === "Linux" ? "linux" : "macos"}-${m.cpu === "x86_64" ? "x64" : "arm64"}`;

let root = "";

/** get.sh and install.sh are the Linux and macOS installers; Windows has get.ps1 (get-ps1.test.ts). */
const posixOnly = test.skipIf(WINDOWS);

async function release(dir: string, opts: { version: string; badSum?: boolean; machine?: Machine; oldName?: boolean }): Promise<string> {
  const name = `ai-space-${opts.oldName ? "server-" : ""}${opts.version}-${platOf(opts.machine ?? LINUX)}`;
  const stage = join(dir, "stage", name);
  await mkdir(stage, { recursive: true });
  await Bun.write(join(stage, "RELEASE.json"), JSON.stringify({ product: "ai-space", version: opts.version }));
  await Bun.write(join(stage, "install.sh"), `#!/usr/bin/env bash\necho "installed ${opts.version}" > "$GET_TEST_MARK"\necho "$AI_SPACE_INSTALLED_BY" > "$GET_TEST_MARK.by"\n`);
  await Bun.$`tar -czf ${join(dir, `${name}.tar.gz`)} -C ${join(dir, "stage")} ${name}`.quiet();
  const bytes = await Bun.file(join(dir, `${name}.tar.gz`)).bytes();
  const sum = opts.badSum ? "0".repeat(64) : new Bun.CryptoHasher("sha256").update(bytes).digest("hex");
  // Another system's archive of the same release sits beside it and must not be taken, nor the
  // desktop client's files: ai-space-desktop-…, its stable copy, and the names 0.3.x releases also
  // carried (the Electron preview as ai-space-desktop-electron-…).
  const desktop = [`ai-space-desktop-${opts.version}-linux-x64.tar.gz`, "ai-space-desktop-linux-x64.tar.gz", `ai-space-desktop-electron-${opts.version}-linux-x64.tar.gz`, `ai-space-desktop-electron-${opts.version}-macos-arm64-unsigned.zip`];
  await Bun.write(join(dir, "SHA256SUMS"), `${desktop.map((n) => `${"1".repeat(64)}  ${n}\n`).join("")}${"2".repeat(64)}  ai-space-${opts.version}-linux-arm64.tar.gz\n${sum}  ${name}.tar.gz\n`);
  return dir;
}

/**
 * The directory of stand-in programs: `uname` as the machine in $GET_TEST_OS and $GET_TEST_CPU, and
 * service managers that answer unless $GET_TEST_MANAGER is "no". Made once for the file, the machine
 * chosen per run by the environment: macOS checks every new executable the first time it runs (some
 * 200 ms each), so stand-ins written afresh for every run cost more than the script itself. They
 * are each run once at the start, side by side, so those checks overlap.
 */
let stubs = "";
/** The installed `space` of a test: $GET_TEST_SPACE is the source its unit reports, or "old" for one older than `service info`; $GET_TEST_SPACE_PAUSE is how long it waits before the last line of its answer. */
let spaceStub = "";
async function bin(): Promise<string> {
  const dir = await mkdtemp(join(root, "bin-"));
  const files: Record<string, string> = {
    uname: `#!/bin/sh\ncase "$1" in -m) echo "$GET_TEST_CPU" ;; *) echo "$GET_TEST_OS" ;; esac\n`,
    systemctl: `#!/bin/sh\n[ "$GET_TEST_MANAGER" != no ]\n`,
    launchctl: `#!/bin/sh\n[ "$GET_TEST_MANAGER" != no ]\n`,
    open: `#!/bin/sh\necho "$1" > "$GET_TEST_MARK.opened"\n`,
    // curl as the network: file:// as is, the R2 mirror from $GET_TEST_MIRROR and GitHub from
    // $GET_TEST_GITHUB (a source left unset does not answer), nothing else. As a release is
    // published: the mirror's latest/ holds SHA256SUMS and manifest.json, and the archives under
    // names without the version only; v<version>/ and GitHub hold every file under its own name.
    // GitHub's latest/download/ and a tag's download/ serve the same files. Each URL asked for is
    // written to $GET_TEST_MARK.urls.
    curl: [
      "#!/bin/sh",
      'out=""; url=""',
      'while [ $# -gt 0 ]; do case "$1" in -o) out="$2"; shift 2 ;; -*) shift ;; *) url="$1"; shift ;; esac; done',
      'echo "$url" >> "$GET_TEST_MARK.urls"',
      'case "$url" in',
      '  file://*) src="${url#file://}" ;;',
      '  https://bucket.ai-space.me/releases/latest/SHA256SUMS | https://bucket.ai-space.me/releases/latest/manifest.json) [ -n "$GET_TEST_MIRROR" ] || exit 6; src="$GET_TEST_MIRROR/${url##*/}" ;;',
      '  https://bucket.ai-space.me/releases/latest/*) exit 22 ;;',
      '  https://bucket.ai-space.me/releases/v*/*) [ -n "$GET_TEST_MIRROR" ] || exit 6; src="$GET_TEST_MIRROR/${url##*/}" ;;',
      '  https://github.com/ericz-lab/ai-space/releases/latest/download/* | https://github.com/ericz-lab/ai-space/releases/download/v*/*) [ -n "$GET_TEST_GITHUB" ] || exit 6; src="$GET_TEST_GITHUB/${url##*/}" ;;',
      "  *) exit 6 ;;",
      "esac",
      '[ -f "$src" ] || exit 22',
      'cp "$src" "$out"',
      "",
    ].join("\n"),
  };
  for (const [name, text] of Object.entries(files)) {
    await Bun.write(join(dir, name), text);
    await chmod(join(dir, name), 0o755);
  }
  return dir;
}

const SPACE_STUB = `#!/bin/sh\n[ "$GET_TEST_SPACE" != old ] || exit 2\n[ "$1 $2 $3" = "service info --json" ] || exit 2\nprintf '{\\n  "ok": true,\\n  "root": "/home/me/.ai-space/core",\\n  "source": "%s"\\n' "$GET_TEST_SPACE"\n[ -z "$GET_TEST_SPACE_PAUSE" ] || sleep "$GET_TEST_SPACE_PAUSE"\nprintf '}\\n'\n`;

async function run(dir: string, env: Record<string, string> = {}, opts: { machine?: Machine; manager?: boolean; home?: string } = {}) {
  const home = opts.home ?? (await mkdtemp(join(root, "home-")));
  const mark = join(home, "mark");
  const machine = opts.machine ?? LINUX;
  const stand = { GET_TEST_OS: machine.os, GET_TEST_CPU: machine.cpu, GET_TEST_MANAGER: opts.manager === false ? "no" : "yes" };
  const p = Bun.spawn(["bash", SCRIPT], {
    env: { PATH: `${stubs}:/usr/bin:/bin`, ...stand, HOME: home, USER: "tester", TMPDIR: root, AI_SPACE_DOWNLOAD: `file://${dir}`, AI_SPACE_NO_OPEN: "1", GET_TEST_MARK: mark, ...env },
    stdout: "pipe",
    stderr: "pipe",
  });
  const [out, err, code] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text(), p.exited]);
  const installed = (await Bun.file(mark).exists()) ? (await Bun.file(mark).text()).trim() : undefined;
  const opened = (await Bun.file(`${mark}.opened`).exists()) ? (await Bun.file(`${mark}.opened`).text()).trim() : undefined;
  const by = (await Bun.file(`${mark}.by`).exists()) ? (await Bun.file(`${mark}.by`).text()).trim() : undefined;
  const urls = (await Bun.file(`${mark}.urls`).exists()) ? (await Bun.file(`${mark}.urls`).text()).trim().split("\n") : [];
  return { code, out, err, installed, opened, by, home, urls };
}

beforeAll(async () => {
  root = await mkdtemp(join(tmpdir(), "space-get-"));
  stubs = await bin();
  spaceStub = join(root, "space");
  await Bun.write(spaceStub, SPACE_STUB);
  await chmod(spaceStub, 0o755);
  const all = [...["uname", "systemctl", "launchctl", "open", "curl"].map((n) => join(stubs, n)), spaceStub];
  if (process.platform === "darwin") await Promise.all(all.map((f) => Bun.spawn([f], { cwd: root, env: { GET_TEST_MARK: join(root, "warm") }, stdout: "ignore", stderr: "ignore" }).exited));
});

afterAll(async () => {
  await rm(root, { recursive: true, force: true });
});

describe("the one-command installer", () => {
  test("is valid shell", async () => {
    expect(await Bun.spawn(["bash", "-n", SCRIPT]).exited).toBe(0);
  });

  posixOnly("finds this machine's archive in the latest release, checks it and runs its installer", async () => {
    const dir = await release(await mkdtemp(join(root, "rel-")), { version: "9.9.9" });
    const r = await run(dir);
    expect(r.err).toBe("");
    expect(r.code).toBe(0);
    expect(r.installed).toBe("installed 9.9.9");
    expect(r.out).toContain("ai-space-9.9.9-linux-x64.tar.gz");
    expect(r.out).toContain("Open the panel: http://127.0.0.1:8700/");
    expect(r.out).toContain("No agent CLI found yet");
    // The program directory is marked as this script's, so `space upgrade` upgrades it.
    expect(r.by).toBe("script");
  });

  posixOnly("takes the release from the R2 mirror by default", async () => {
    const mirror = await release(await mkdtemp(join(root, "rel-")), { version: "9.9.9" });
    const r = await run("", { AI_SPACE_DOWNLOAD: "", GET_TEST_MIRROR: mirror });
    expect(r.err).toBe("");
    expect(r.installed).toBe("installed 9.9.9");
    expect(r.out).toContain("from https://bucket.ai-space.me");
    // The name from latest/SHA256SUMS, the file from that version's folder.
    expect(r.urls).toEqual(["https://bucket.ai-space.me/releases/latest/SHA256SUMS", "https://bucket.ai-space.me/releases/v9.9.9/ai-space-9.9.9-linux-x64.tar.gz"]);
  });

  posixOnly("falls back to GitHub when the mirror does not answer or holds a mismatched archive", async () => {
    const github = await release(await mkdtemp(join(root, "rel-")), { version: "9.9.9" });
    const down = await run("", { AI_SPACE_DOWNLOAD: "", GET_TEST_GITHUB: github });
    expect(down.err).toBe("");
    expect(down.installed).toBe("installed 9.9.9");
    expect(down.out).toContain("from https://github.com/ericz-lab/ai-space");
    // GitHub carries no name without the version: the name comes from SHA256SUMS, the file from the tag.
    expect(down.urls.slice(1)).toEqual(["https://github.com/ericz-lab/ai-space/releases/latest/download/SHA256SUMS", "https://github.com/ericz-lab/ai-space/releases/download/v9.9.9/ai-space-9.9.9-linux-x64.tar.gz"]);
    const stale = await release(await mkdtemp(join(root, "rel-")), { version: "9.9.9", badSum: true });
    const r = await run("", { AI_SPACE_DOWNLOAD: "", GET_TEST_MIRROR: stale, GET_TEST_GITHUB: github });
    expect(r.err).toBe("");
    expect(r.installed).toBe("installed 9.9.9");
    expect(r.out).toContain("from https://github.com/ericz-lab/ai-space");
  });

  posixOnly("fails with the last reason when no source has the release", async () => {
    const r = await run("", { AI_SPACE_DOWNLOAD: "" });
    expect(r.code).not.toBe(0);
    expect(r.installed).toBeUndefined();
    expect(r.err).toContain("could not download https://github.com/ericz-lab/ai-space/releases/latest/download/SHA256SUMS");
  });

  posixOnly("still installs a release from before the archive lost \"server\" in its name", async () => {
    const dir = await release(await mkdtemp(join(root, "rel-")), { version: "0.2.1", oldName: true });
    const r = await run(dir, { AI_SPACE_VERSION: "0.2.1" });
    expect(r.err).toBe("");
    expect(r.installed).toBe("installed 0.2.1");
    expect(r.out).toContain("ai-space-server-0.2.1-linux-x64.tar.gz");
  });

  posixOnly("names the port the workspace uses, and the SSH forward when it runs over SSH", async () => {
    const dir = await release(await mkdtemp(join(root, "rel-")), { version: "9.9.9" });
    const r = await run(dir, { SPACE_PORT: "18765", SSH_CONNECTION: "192.0.2.2 50000 192.0.2.1 22" });
    expect(r.code).toBe(0);
    expect(r.out).toContain("Open the panel: http://127.0.0.1:18765/");
    expect(r.out).toContain("ssh -L 18765:127.0.0.1:18765 tester@<this machine>");
    expect(r.out.indexOf("  space remote pair")).toBeGreaterThan(0);
    expect(r.out.indexOf("  space remote pair")).toBeLessThan(r.out.indexOf("ssh -L"));
  });

  posixOnly("names the address the Server is bound to when that is the only one, and no SSH forward to loopback", async () => {
    const dir = await release(await mkdtemp(join(root, "rel-")), { version: "9.9.9" });
    const lan = await run(dir, { SPACE_HOST: "192.0.2.1", SSH_CONNECTION: "192.0.2.2 50000 192.0.2.1 22" });
    expect(lan.out).toContain("Open the panel: http://192.0.2.1:8700/");
    expect(lan.out).not.toContain("ssh -L");
    expect((await run(dir, { SPACE_HOST: "0.0.0.0" })).out).toContain("Open the panel: http://127.0.0.1:8700/");
    expect((await run(dir, { SPACE_HOST: "fd00::7" })).out).toContain("Open the panel: http://[fd00::7]:8700/");
  });

  posixOnly("refuses an archive that does not match SHA256SUMS, before running anything", async () => {
    const dir = await release(await mkdtemp(join(root, "rel-")), { version: "9.9.9", badSum: true });
    const r = await run(dir);
    expect(r.code).not.toBe(0);
    expect(r.installed).toBeUndefined();
    expect(r.err).toContain("does not match the release's SHA256SUMS");
  });

  posixOnly("a pinned version must be the release's", async () => {
    const dir = await release(await mkdtemp(join(root, "rel-")), { version: "9.9.9" });
    const r = await run(dir, { AI_SPACE_VERSION: "v9.9.8" });
    expect(r.code).not.toBe(0);
    expect(r.installed).toBeUndefined();
    expect(r.err).toContain("no Server archive for linux-x64");
    expect((await run(dir, { AI_SPACE_VERSION: "9.9.9" })).installed).toBe("installed 9.9.9");
  });

  posixOnly("stops when no systemd user manager answers", async () => {
    const dir = await release(await mkdtemp(join(root, "rel-")), { version: "9.9.9" });
    const r = await run(dir, {}, { manager: false });
    expect(r.code).not.toBe(0);
    expect(r.installed).toBeUndefined();
    expect(r.err).toContain("no systemd user manager answers");
  });

  posixOnly("on a Mac: takes the macOS archive, runs its installer and opens the panel", async () => {
    const dir = await release(await mkdtemp(join(root, "rel-")), { version: "9.9.9", machine: MAC });
    const r = await run(dir, { AI_SPACE_NO_OPEN: "" }, { machine: MAC });
    expect(r.err).toBe("");
    expect(r.code).toBe(0);
    expect(r.installed).toBe("installed 9.9.9");
    expect(r.out).toContain("ai-space-9.9.9-macos-arm64.tar.gz");
    expect(r.opened).toBe("http://127.0.0.1:8700/");
    expect(r.out).toContain("runs while you are logged in");
  });

  posixOnly("on a Mac over SSH: prints the forward and opens nothing", async () => {
    const dir = await release(await mkdtemp(join(root, "rel-")), { version: "9.9.9", machine: MAC });
    const r = await run(dir, { AI_SPACE_NO_OPEN: "", SSH_CONNECTION: "192.0.2.2 50000 192.0.2.1 22" }, { machine: MAC });
    expect(r.code).toBe(0);
    expect(r.opened).toBeUndefined();
    expect(r.out).toContain("ssh -L 8700:127.0.0.1:8700 tester@<this machine>");
  });

  posixOnly("an Intel Mac takes the macos-x64 archive; a Mac with nobody logged in is told why", async () => {
    const intelDir = await release(await mkdtemp(join(root, "rel-")), { version: "9.9.9", machine: INTEL_MAC });
    const intel = await run(intelDir, {}, { machine: INTEL_MAC });
    expect(intel.err).toBe("");
    expect(intel.installed).toBe("installed 9.9.9");
    expect(intel.out).toContain("ai-space-9.9.9-macos-x64.tar.gz");
    const dir = await release(await mkdtemp(join(root, "rel-")), { version: "9.9.9", machine: MAC });
    const nobody = await run(dir, {}, { machine: MAC, manager: false });
    expect(nobody.code).not.toBe(0);
    expect(nobody.installed).toBeUndefined();
    expect(nobody.err).toContain("no login session on the Mac");
  });

  posixOnly("leaves a Server that runs from a source checkout alone", async () => {
    const dir = await release(await mkdtemp(join(root, "rel-")), { version: "9.9.9" });
    const home = await mkdtemp(join(root, "home-"));
    await mkdir(join(home, ".local", "bin"), { recursive: true });
    const space = join(home, ".local", "bin", "space");
    // The one stub `space` for the three cases, linked in: what it answers is $GET_TEST_SPACE.
    await symlink(spaceStub, space);
    const r = await run(dir, { GET_TEST_SPACE: "checkout" }, { home });
    expect(r.code).not.toBe(0);
    expect(r.installed).toBeUndefined();
    expect(r.err).toContain("runs from a source checkout (/home/me/.ai-space/core)");
    // A release install is upgraded in place, and an older `space` without `service info` says nothing.
    expect((await run(dir, { GET_TEST_SPACE: "release" }, { home })).installed).toBe("installed 9.9.9");
    expect((await run(dir, { GET_TEST_SPACE: "old" }, { home })).installed).toBe("installed 9.9.9");
  });

  posixOnly("sees the source checkout also when `space` is still writing after the line that says so", async () => {
    // Matched in a pipe, `grep -q` left at that line, the rest of the answer met a closed pipe, and
    // pipefail turned the match into "no checkout": the release was installed over it.
    const dir = await release(await mkdtemp(join(root, "rel-")), { version: "9.9.9" });
    const home = await mkdtemp(join(root, "home-"));
    await mkdir(join(home, ".local", "bin"), { recursive: true });
    await symlink(spaceStub, join(home, ".local", "bin", "space"));
    const r = await run(dir, { GET_TEST_SPACE: "checkout", GET_TEST_SPACE_PAUSE: "0.3" }, { home });
    expect(r.installed).toBeUndefined();
    expect(r.code).not.toBe(0);
    expect(r.err).toContain("runs from a source checkout (/home/me/.ai-space/core)");
  });

  posixOnly("leaves a workspace of the AI Space app alone, on either system", async () => {
    for (const machine of [LINUX, MAC]) {
      const dir = await release(await mkdtemp(join(root, "rel-")), { version: "9.9.9", machine });
      const home = await mkdtemp(join(root, "home-"));
      await mkdir(join(home, ".ai-space"));
      await Bun.write(join(home, ".ai-space", "installation.json"), JSON.stringify({ managedBy: "ai-space-local", version: "0.1.0" }, null, 2));
      const r = await run(dir, {}, { machine, home });
      expect(r.code).not.toBe(0);
      expect(r.installed).toBeUndefined();
      expect(r.err).toContain("belongs to the AI Space app");
      // Another workspace is not the app's.
      expect((await run(dir, { SPACE_HOME: join(home, "other") }, { machine, home })).installed).toBe("installed 9.9.9");
    }
  });
});
