import { describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, readFile, realpath, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DEFAULT_APPS, cloneDefaultApps, describeInstalls, installDefaultApps, newPackagePort, newWorkspaceEnv, parseDefaultApps } from "./defaults.ts";
import { WINDOWS } from "./testing.ts";
import { workspacePaths } from "./workspace.ts";

describe("parseDefaultApps", () => {
  test("unset is the built-in list; none/off empty it; a list of URLs names apps after the repository", () => {
    expect(parseDefaultApps({})).toBe(DEFAULT_APPS);
    expect(parseDefaultApps({ SPACE_DEFAULT_APPS: "none" })).toEqual([]);
    expect(parseDefaultApps({ SPACE_DEFAULT_APPS: "  " })).toEqual([]);
    expect(parseDefaultApps({ SPACE_DEFAULT_APPS: "https://github.com/x/notes.git, usage=git@github.com:x/ai-usage.git" })).toEqual([
      { name: "notes", repo: "https://github.com/x/notes.git" },
      { name: "usage", repo: "git@github.com:x/ai-usage.git" },
    ]);
    expect(() => parseDefaultApps({ SPACE_DEFAULT_APPS: "Bad Name=https://x/y.git" })).toThrow(/not an app name/);
    expect(() => parseDefaultApps({ SPACE_DEFAULT_APPS: "notes=ftp://x" })).toThrow(/clone URL/);
  });
});

describe("a new workspace's .env", () => {
  test("no default apps, a package port, and a model only when Claude Code is missing", () => {
    const text = newWorkspaceEnv({}, { packagePort: 8702 });
    expect(text).toContain("\nSPACE_DEFAULT_APPS=none\n");
    expect(text).toContain("\nSPACE_PACKAGE_PORT=8702\n");
    expect(text).not.toContain("SPACE_MODEL_DEFAULT");
    expect(newWorkspaceEnv({ SPACE_DEFAULT_APPS: " notes=/srv/notes.git " }, { packagePort: 1 })).toContain("\nSPACE_DEFAULT_APPS=notes=/srv/notes.git\n");
    const codex = newWorkspaceEnv({}, { packagePort: 8702, modelDefault: "junior" });
    expect(codex).toEndWith("\nSPACE_MODEL_DEFAULT=junior\n");
  });

  test("the package port: the environment's, else two above the panel's when free, else any free one", () => {
    const free = (taken: number[]) => (p: number) => !taken.includes(p);
    expect(newPackagePort({}, free([]), () => 5)).toBe(8702);
    expect(newPackagePort({ SPACE_PORT: "18811" }, free([]), () => 5)).toBe(18813);
    expect(newPackagePort({ SPACE_PORT: "18811" }, free([18813]), () => 5)).toBe(5);
    expect(newPackagePort({ SPACE_PORT: "65535" }, free([]), () => 5)).toBe(5);
    expect(newPackagePort({ SPACE_PORT: "x" }, free([]), () => 5)).toBe(8702);
    expect(newPackagePort({ SPACE_PACKAGE_PORT: "9000" }, free([9000]), () => 5)).toBe(9000);
  });
});

describe("cloneDefaultApps and installDefaultApps", () => {
  test("clones what is missing from a local repository, skips what is present; installers run separately", async () => {
    const root = await realpath(await mkdtemp(join(tmpdir(), "space-defaults-")));
    const src = join(root, "src-app");
    await mkdir(join(src, "deploy"), { recursive: true });
    await writeFile(join(src, "space.yaml"), "name: demo\ntitle: Demo\n");
    // Git Bash's `pwd` is an MSYS path (/tmp/...); cygpath gives the Windows one the test compares against.
    await writeFile(join(src, "deploy", "install.sh"), `#!/bin/bash\necho installed in ${WINDOWS ? '"$(cygpath -w "$(pwd)")"' : "$(pwd)"}\n`);
    const git = async (...args: string[]) => {
      const p = Bun.spawn(["git", ...args], { cwd: src, stdout: "pipe", stderr: "pipe", env: { ...process.env, GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@x", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@x" } });
      if ((await p.exited) !== 0) throw new Error(await new Response(p.stderr).text());
    };
    await git("init", "-q", "-b", "main");
    await git("add", ".");
    await git("commit", "-qm", "init");

    const ws = workspacePaths(join(root, "ws"));
    await mkdir(join(ws.apps, "present"), { recursive: true });
    const log: string[] = [];
    const apps = [
      { name: "present", repo: src },
      { name: "demo", repo: src },
      { name: "broken", repo: join(root, "nowhere") },
    ];
    const cloned = await cloneDefaultApps(ws, apps, { log: (l) => log.push(l) });
    expect(cloned).toEqual([
      { name: "present", status: "present" },
      { name: "demo", status: "cloned" },
      { name: "broken", status: "failed", detail: expect.stringMatching(/^git clone: /) },
    ]);
    expect(await readFile(join(ws.apps, "demo", "space.yaml"), "utf8")).toContain("name: demo");
    expect(log.some((l) => l.includes("cloning"))).toBe(true);

    const installed = await installDefaultApps(ws, apps, { log: (l) => log.push(l) });
    expect(installed).toEqual([
      { name: "present", status: "no-installer" },
      { name: "demo", status: "installed", detail: `installed in ${join(ws.apps, "demo")}` },
      { name: "broken", status: "absent" },
    ]);
    expect(describeInstalls(installed)).toMatch(/^present no-installer, demo installed \(installed in .*\), broken absent$/);
    expect(describeInstalls([])).toBe("none");

    // A failing installer is reported with its last line.
    const failed = await installDefaultApps(ws, [{ name: "demo", repo: src }], { run: async () => ({ code: 1, output: "boom\nno bun here" }) });
    expect(failed[0]).toEqual({ name: "demo", status: "failed", detail: "deploy/install.sh: no bun here" });

    // The installer learns who runs the service, so under the space it leaves the unit alone.
    const envs: (Record<string, string> | undefined)[] = [];
    await installDefaultApps(ws, [{ name: "demo", repo: src }], { supervisor: "space", run: async (_c, _d, env) => (envs.push(env), { code: 0, output: "" }) });
    await installDefaultApps(ws, [{ name: "demo", repo: src }], { run: async (_c, _d, env) => (envs.push(env), { code: 0, output: "" }) });
    expect(envs).toEqual([{ SPACE_SUPERVISOR: "space" }, { SPACE_SUPERVISOR: "operator" }]);
  });
});
