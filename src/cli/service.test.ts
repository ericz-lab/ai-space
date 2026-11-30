import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SERVER_LABEL, SERVER_UNIT } from "../space/service.ts";
import { WINDOWS } from "../space/testing.ts";
import { Printer } from "./output.ts";
import { DESKTOP_UPGRADES, downloadBases, newer, opener, serverArchiveName, upgradeAt } from "./service.ts";
import { runCli, testIo } from "./testing.ts";
import { type Ctx, EXIT, UsageError } from "./types.ts";

/**
 * `space service`, `upgrade`, `uninstall` and `open` as commands. The workspace and the unit
 * directory are temporary, and nothing here starts, stops or removes a real service: the verbs
 * that would are covered with a fake runner in src/space/service.test.ts.
 */

let root = "";
const unitFile = process.platform === "darwin" ? `${SERVER_LABEL}.plist` : process.platform === "win32" ? "ai-space.xml" : SERVER_UNIT;

beforeAll(async () => {
  root = await mkdtemp(join(tmpdir(), "space-cli-service-"));
});
afterAll(async () => {
  await rm(root, { recursive: true, force: true });
});

async function env(): Promise<Record<string, string>> {
  const dir = await mkdtemp(join(root, "m-"));
  await mkdir(join(dir, "units"));
  return { SPACE_HOME: join(dir, "ws"), SPACE_SERVICE_UNITS: join(dir, "units") };
}

describe("space service", () => {
  test("workspace prints where the service runs", async () => {
    const e = await env();
    const r = await runCli(["service", "workspace"], () => {}, { env: e });
    expect(r.code).toBe(EXIT.ok);
    expect(r.out).toEqual([e.SPACE_HOME!]);
  });

  test("status of a machine without the unit", async () => {
    const e = await env();
    const r = await runCli(["service", "--json"], () => {}, { env: e });
    expect(r.code).toBe(EXIT.ok);
    expect(JSON.parse(r.out.join("\n"))).toMatchObject({ ok: true, kind: "server", installed: false, running: false, file: join(e.SPACE_SERVICE_UNITS!, unitFile), workspace: e.SPACE_HOME });
  });

  test("info --json: no unit, the workspace and its port, read only", async () => {
    const e = await env();
    await mkdir(e.SPACE_HOME!);
    await Bun.write(join(e.SPACE_HOME!, ".env"), "SPACE_PORT=8799\n");
    const r = await runCli(["service", "info", "--json"], () => {}, { env: e });
    expect(r.code).toBe(EXIT.ok);
    const i = JSON.parse(r.out.join("\n"));
    expect(i).toMatchObject({ ok: true, installed: false, workspace: e.SPACE_HOME, port: 8799, file: join(e.SPACE_SERVICE_UNITS!, unitFile) });
    expect(i.source).toBeUndefined();
    const text = await runCli(["service", "info"], () => {}, { env: e });
    expect(text.out.join("\n")).toContain("not installed");
  });

  test("restart without the unit says how to install it", async () => {
    const r = await runCli(["service", "restart"], () => {}, { env: await env() });
    expect(r.code).toBe(EXIT.failed);
    expect(r.err.join("\n")).toContain(process.platform === "win32" ? "space service install" : "bash deploy/install.sh");
  });
});

describe("space upgrade", () => {
  test("a checkout is updated with git, not with a release", async () => {
    const r = await runCli(["upgrade"], () => {}, { env: await env() });
    expect(r.code).toBe(EXIT.usage);
    expect(r.err[0]).toContain("is a checkout, not a release");
    expect(r.calls).toEqual([]);
  });

  test("versions compare by number", () => {
    expect(newer("0.10.0", "0.9.9")).toBe(true);
    expect(newer("v1.0.0", "1.0.0")).toBe(false);
    expect(newer("0.2.0", "0.2.1")).toBe(false);
    expect(newer("1.2.3-dev.abc", "1.2.2")).toBe(true);
  });
});

describe("space upgrade on a release installation", () => {
  const os = process.platform === "darwin" ? "macos" : WINDOWS ? "windows" : "linux";
  const arch = process.arch === "arm64" ? "arm64" : "x64";
  const tar = WINDOWS ? join(process.env.SystemRoot || "C:\\Windows", "System32", "tar.exe") : "tar";
  // A test that runs the archive's installer: Windows PowerShell takes seconds to start on a runner.
  const INSTALLER_MS = WINDOWS ? 60_000 : 5_000;

  /** A release tree `<prefix>/releases/<version>` with `<prefix>/current`, as release/install.sh leaves it. */
  async function release(version = "1.0.0", commit = "a".repeat(40)) {
    const dir = await mkdtemp(join(root, "r-"));
    const prefix = join(dir, "prefix");
    const tree = join(prefix, "releases", version);
    await mkdir(tree, { recursive: true });
    await mkdir(join(prefix, "current"));
    await Bun.write(join(tree, "RELEASE.json"), JSON.stringify({ product: "ai-space", edition: "server", version, commit, os, arch }));
    // Windows PowerShell runs the installer there, and it does not start in a bare environment (no
    // USERPROFILE, TEMP, PSModulePath, …): it gets this process's own, as `space upgrade` does.
    const e: Record<string, string> = { ...(WINDOWS ? (process.env as Record<string, string>) : {}), ...(await env()), PATH: process.env.PATH ?? "", ...(WINDOWS ? { SystemRoot: process.env.SystemRoot ?? "C:\\Windows" } : {}), STUB_OUT: join(dir, "installer.env") };
    return { dir, prefix, tree, env: e };
  }

  /** A Server archive whose installer writes the variables it was given to $STUB_OUT and exits with `exit`. */
  async function archive(dir: string, info: Record<string, unknown>, exit = 0): Promise<string> {
    const name = `ai-space-${info.version}-${info.os}-${arch}`;
    const src = await mkdtemp(join(dir, "a-"));
    await Bun.write(join(src, name, "RELEASE.json"), JSON.stringify({ product: "ai-space", edition: "server", commit: "b".repeat(40), arch, ...info }));
    await Bun.write(join(src, name, "install.sh"), `#!/usr/bin/env bash\nprintf 'AI_SPACE_PREFIX=%s\\nSPACE_HOME=%s\\nAI_SPACE_NO_OPEN=%s\\n' "$AI_SPACE_PREFIX" "$SPACE_HOME" "$AI_SPACE_NO_OPEN" > "$STUB_OUT"\nexit ${exit}\n`);
    await Bun.write(join(src, name, "install.ps1"), `"AI_SPACE_PREFIX=$env:AI_SPACE_PREFIX\`nSPACE_HOME=$env:SPACE_HOME\`nAI_SPACE_NO_OPEN=$env:AI_SPACE_NO_OPEN\`n" | Set-Content -NoNewline -Path $env:STUB_OUT\r\nexit ${exit}\r\n`);
    const file = join(dir, `${name}.tar.gz`);
    expect(await Bun.spawn([tar, "-czf", file, "-C", src, name], { stdout: "ignore", stderr: "inherit" }).exited).toBe(0);
    return file;
  }

  /** The verb at `root`, with the exit codes main.ts gives a usage error. */
  async function upgrade(root: string, argv: string[], e: Record<string, string>, json = false) {
    const t = testIo({ env: e });
    const ctx: Ctx = { io: t.io, flags: { json, quiet: false }, print: new Printer(t.io, json, false), client: async () => { throw new Error("no client"); }, workspace: async () => { throw new Error("no workspace"); } };
    let code: number;
    try {
      code = await upgradeAt(root)(ctx, argv);
    } catch (err) {
      if (!(err instanceof UsageError)) throw err;
      t.io.err(`space: ${err.message}`);
      code = EXIT.usage;
    }
    return { code, out: t.out, err: t.err };
  }

  /** A release as the mirror and GitHub serve it: manifest.json naming this machine's archive with its SHA-256. */
  async function served(dir: string, version: string, opts: { badSum?: boolean; withArchive?: boolean } = {}): Promise<string> {
    const site = await mkdtemp(join(dir, "site-"));
    const name = serverArchiveName(version, process.platform, process.arch);
    const artifacts = [];
    if (opts.withArchive !== false) {
      const file = await archive(dir, { version, os });
      const bytes = await Bun.file(file).bytes();
      await Bun.write(join(site, name), bytes);
      artifacts.push({ name, size: bytes.byteLength, sha256: opts.badSum ? "0".repeat(64) : new Bun.CryptoHasher("sha256").update(bytes).digest("hex") });
    }
    await Bun.write(join(site, "manifest.json"), JSON.stringify({ product: "ai-space", version, commit: "b".repeat(40), artifacts }));
    return site;
  }

  /** fetch over a map of URL prefixes to directories; anything else does not answer. */
  function web(sites: Record<string, string>, asked: string[] = []): typeof fetch {
    return (async (url: string | URL) => {
      const u = String(url);
      asked.push(u);
      for (const [pre, dir] of Object.entries(sites)) {
        if (!u.startsWith(pre)) continue;
        const f = Bun.file(join(dir, u.slice(pre.length).replace(/^\//, "")));
        return (await f.exists()) ? new Response(await f.bytes()) : new Response("not found", { status: 404 });
      }
      throw new TypeError(`fetch failed: ${u}`);
    }) as unknown as typeof fetch;
  }

  async function upgradeWith(root: string, argv: string[], e: Record<string, string>, f: typeof fetch, json = false) {
    const t = testIo({ env: e, fetch: f });
    const ctx: Ctx = { io: t.io, flags: { json, quiet: false }, print: new Printer(t.io, json, false), client: async () => { throw new Error("no client"); }, workspace: async () => { throw new Error("no workspace"); } };
    try {
      return { code: await upgradeAt(root)(ctx, argv), out: t.out, err: t.err };
    } catch (err) {
      if (!(err instanceof UsageError)) throw err;
      return { code: EXIT.usage, out: t.out, err: [...t.err, `space: ${err.message}`] };
    }
  }

  test("the sources: the R2 mirror, then GitHub; AI_SPACE_DOWNLOAD alone when set", () => {
    expect(downloadBases({})).toEqual(["https://bucket.ai-space.me/releases/latest", "https://github.com/ericz-lab/ai-space/releases/latest/download"]);
    expect(downloadBases({}, "1.2.3")).toEqual(["https://bucket.ai-space.me/releases/v1.2.3", "https://github.com/ericz-lab/ai-space/releases/download/v1.2.3"]);
    expect(downloadBases({ AI_SPACE_DOWNLOAD: "file:///m/" })).toEqual(["file:///m"]);
    expect(serverArchiveName("1.2.3", "linux", "arm64")).toBe("ai-space-1.2.3-linux-arm64.tar.gz");
    expect(serverArchiveName("1.2.3", "darwin", "x64")).toBe("ai-space-1.2.3-macos-x64.tar.gz");
    expect(serverArchiveName("1.2.3", "win32", "arm64")).toBe("ai-space-1.2.3-windows-x64.tar.gz");
  });

  test("downloads the newer latest release from the mirror, checks it and installs it on this prefix", async () => {
    const r = await release();
    const site = await served(r.dir, "9.9.9");
    const asked: string[] = [];
    const run = await upgradeWith(r.tree, [], r.env, web({ "https://bucket.ai-space.me/releases/latest": site, "https://bucket.ai-space.me/releases/v9.9.9": site }, asked), true);
    expect(run.code).toBe(EXIT.ok);
    expect(JSON.parse(run.out.join("\n"))).toEqual({ ok: true, from: "1.0.0", to: "9.9.9" });
    expect((await Bun.file(r.env.STUB_OUT!).text()).replace(/\r/g, "")).toContain(`AI_SPACE_PREFIX=${await realpath(r.prefix)}`);
    expect(asked).toContain(`https://bucket.ai-space.me/releases/latest/${serverArchiveName("9.9.9", process.platform, process.arch)}`);
  }, INSTALLER_MS);

  test("takes the highest version of the sources, from GitHub when the mirror lags", async () => {
    const r = await release();
    const old = await served(r.dir, "1.0.0");
    const next = await served(r.dir, "9.9.9");
    const run = await upgradeWith(r.tree, [], r.env, web({ "https://bucket.ai-space.me/releases/latest": old, "https://bucket.ai-space.me/releases/v9.9.9": join(r.dir, "nowhere"), "https://github.com/ericz-lab/ai-space/releases/latest/download": next, "https://github.com/ericz-lab/ai-space/releases/download/v9.9.9": next }));
    expect(run.code).toBe(EXIT.ok);
    expect(run.err.join("\n")).toContain("from https://github.com");
    expect(await Bun.file(r.env.STUB_OUT!).exists()).toBe(true);
  }, INSTALLER_MS);

  test("an archive that does not match the manifest installs nothing", async () => {
    const r = await release();
    const site = await served(r.dir, "9.9.9", { badSum: true });
    const run = await upgradeWith(r.tree, [], { ...r.env, AI_SPACE_DOWNLOAD: "https://m.example/r" }, web({ "https://m.example/r": site }));
    expect(run.code).toBe(EXIT.failed);
    expect(run.err.join("\n")).toContain("does not match the release's manifest");
    expect(await Bun.file(r.env.STUB_OUT!).exists()).toBe(false);
  });

  test("never down, and the same version is current whatever its commit; --check says what is available", async () => {
    const r = await release("9.9.9", "c".repeat(40));
    const f = web({ "https://m.example/r": await served(r.dir, "9.9.9") });
    const e = { ...r.env, AI_SPACE_DOWNLOAD: "https://m.example/r" };
    const same = await upgradeWith(r.tree, [], e, f);
    expect(same.code).toBe(EXIT.ok);
    expect(same.out.join("\n")).toContain("is the latest release");
    const r2 = await release("10.0.0");
    const older = await upgradeWith(r2.tree, [], { ...r2.env, AI_SPACE_DOWNLOAD: "https://m.example/r" }, f);
    expect(older.code).toBe(EXIT.ok);
    expect(older.out.join("\n")).toContain("is newer than the latest release");
    expect(await Bun.file(r.env.STUB_OUT!).exists()).toBe(false);
    expect(await Bun.file(r2.env.STUB_OUT!).exists()).toBe(false);
    const r3 = await release();
    const check = await upgradeWith(r3.tree, ["--check"], { ...r3.env, AI_SPACE_DOWNLOAD: "https://m.example/r" }, f, true);
    expect(JSON.parse(check.out.join("\n"))).toMatchObject({ ok: true, installed: "1.0.0", available: "9.9.9", newer: true });
  });

  test("a Server AI Space Desktop installed is left to the client, but --from still works", async () => {
    const r = await release();
    await Bun.write(join(r.prefix, "installed-by"), "desktop\n");
    const asked: string[] = [];
    const run = await upgradeWith(r.tree, [], r.env, web({}, asked));
    expect(run.code).toBe(EXIT.usage);
    expect(run.err.join("\n")).toContain(DESKTOP_UPGRADES);
    expect(asked).toEqual([]);
    const check = await upgradeWith(r.tree, ["--check"], r.env, web({}, asked));
    expect(check.code).toBe(EXIT.ok);
    expect(check.out.join("\n")).toContain("AI Space Desktop installed this Server");
    const file = await archive(r.dir, { version: "9.9.9", os });
    expect((await upgradeWith(r.tree, ["--from", file], r.env, web({}))).code).toBe(EXIT.ok);
    expect(await Bun.file(r.env.STUB_OUT!).exists()).toBe(true);
  }, INSTALLER_MS);

  test("no source answers: says why and installs nothing", async () => {
    const r = await release();
    const run = await upgradeWith(r.tree, [], r.env, web({}));
    expect(run.code).toBe(EXIT.failed);
    expect(run.err.join("\n")).toContain("could not read the latest release");
    expect(await Bun.file(r.env.STUB_OUT!).exists()).toBe(false);
  });

  test("--from a newer archive runs its installer on this prefix and workspace", async () => {
    const r = await release();
    const file = await archive(r.dir, { version: "9.9.9", os });
    const run = await upgrade(r.tree, ["--from", file], r.env, true);
    expect(run.code).toBe(EXIT.ok);
    expect(JSON.parse(run.out.join("\n"))).toEqual({ ok: true, from: "1.0.0", to: "9.9.9" });
    const recorded = (await Bun.file(r.env.STUB_OUT!).text()).replace(/\r/g, "");
    expect(recorded).toContain(`AI_SPACE_PREFIX=${await realpath(r.prefix)}`);
    expect(recorded).toContain(`SPACE_HOME=${r.env.SPACE_HOME}`);
    expect(recorded).toContain("AI_SPACE_NO_OPEN=1");
  }, INSTALLER_MS);

  test("the same version and commit runs nothing, unless --force", async () => {
    const r = await release("9.9.9", "b".repeat(40));
    const file = await archive(r.dir, { version: "9.9.9", os });
    const run = await upgrade(r.tree, ["--from", file], r.env);
    expect(run.code).toBe(EXIT.ok);
    expect(run.out.join("\n")).toContain("already installed");
    expect(await Bun.file(r.env.STUB_OUT!).exists()).toBe(false);
    expect((await upgrade(r.tree, ["--from", file, "--force"], r.env)).code).toBe(EXIT.ok);
    expect(await Bun.file(r.env.STUB_OUT!).exists()).toBe(true);
  }, INSTALLER_MS);

  test("an older archive is refused", async () => {
    const r = await release("10.0.0");
    const file = await archive(r.dir, { version: "9.9.9", os });
    const run = await upgrade(r.tree, ["--from", file], r.env);
    expect(run.code).toBe(EXIT.failed);
    expect(run.err.join("\n")).toContain("older than the installed 10.0.0");
    expect(await Bun.file(r.env.STUB_OUT!).exists()).toBe(false);
  });

  test("another system's archive is refused", async () => {
    const r = await release();
    const file = await archive(r.dir, { version: "9.9.9", os: os === "linux" ? "macos" : "linux" });
    const run = await upgrade(r.tree, ["--from", file], r.env);
    expect(run.code).toBe(EXIT.failed);
    expect(run.err.join("\n")).toContain(`and this is ${os}`);
    expect(await Bun.file(r.env.STUB_OUT!).exists()).toBe(false);
  });

  test("an installer that fails is a failed upgrade", async () => {
    const r = await release();
    const file = await archive(r.dir, { version: "9.9.9", os }, 3);
    const run = await upgrade(r.tree, ["--from", file], r.env, true);
    expect(run.code).toBe(EXIT.failed);
    expect(JSON.parse(run.out.join("\n"))).toEqual({ ok: false, from: "1.0.0", to: "9.9.9" });
    expect(await Bun.file(r.env.STUB_OUT!).exists()).toBe(true);
  }, INSTALLER_MS);
});

describe("space uninstall", () => {
  test("--dry-run lists what would go and what stays, and removes nothing", async () => {
    const e = await env();
    await Bun.write(join(e.SPACE_SERVICE_UNITS!, unitFile), "unit");
    await mkdir(e.SPACE_HOME!);
    const r = await runCli(["uninstall", "--dry-run"], () => {}, { env: e });
    expect(r.code).toBe(EXIT.ok);
    const text = r.out.join("\n");
    expect(text).toContain("stop ai-space and remove");
    expect(text).toContain("a checkout, not a release");
    expect(text).toContain("--workspace deletes it too");
    expect(await Bun.file(join(e.SPACE_SERVICE_UNITS!, unitFile)).exists()).toBe(true);
  });

  test("without a terminal it needs --yes", async () => {
    const e = await env();
    await Bun.write(join(e.SPACE_SERVICE_UNITS!, unitFile), "unit");
    const r = await runCli(["uninstall"], () => {}, { env: e });
    expect(r.code).toBe(EXIT.usage);
    expect(r.err[0]).toContain("pass --yes");
    expect(await Bun.file(join(e.SPACE_SERVICE_UNITS!, unitFile)).exists()).toBe(true);
  });

  test("at a terminal, anything but yes removes nothing", async () => {
    const e = await env();
    await Bun.write(join(e.SPACE_SERVICE_UNITS!, unitFile), "unit");
    const r = await runCli(["uninstall"], () => {}, { env: e, isTTY: true, prompt: async () => "n" });
    expect(r.code).toBe(EXIT.failed);
    expect(r.err.at(-1)).toBe("nothing removed");
    expect(await Bun.file(join(e.SPACE_SERVICE_UNITS!, unitFile)).exists()).toBe(true);
  });
});

describe("space open", () => {
  test("--print gives the panel's address and opens nothing", async () => {
    const r = await runCli(["open", "--print"], () => {}, { env: { ...(await env()), SPACE_PORT: "18700" } });
    expect(r.code).toBe(EXIT.ok);
    expect(r.out).toEqual(["http://127.0.0.1:18700/"]);
  });

  test("a browser only where this session has a screen", () => {
    expect(opener({}, "darwin")).toEqual(["open"]);
    expect(opener({ SSH_CONNECTION: "192.0.2.2 1 192.0.2.1 22" }, "darwin")).toBeUndefined();
    expect(opener({ DISPLAY: ":0" }, "linux", () => "/usr/bin/xdg-open")).toEqual(["xdg-open"]);
    expect(opener({ DISPLAY: ":0" }, "linux", () => null)).toBeUndefined();
    expect(opener({}, "linux", () => "/usr/bin/xdg-open")).toBeUndefined();
  });
});
