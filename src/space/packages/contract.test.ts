import { describe, expect, test } from "bun:test";
import { assertTarget, installationKey, MAX_UNPACKED_BYTES, packagePath, parsePackageIndex, releaseVersion, spaceId } from "./contract.ts";
import { assertPackageCompatibility, parsePackageManifest } from "./manifest.ts";
import { parseManifest } from "../manifest/manifest.ts";

const file = (path = "space.yaml", size = 1) => ({ path, size, sha256: "a".repeat(64), executable: false });
const index = () => ({ format: 1, target: { os: "any", arch: "any" }, sourceIncluded: false, files: [file()] });
const app = (extra: Record<string, unknown> = {}) => Bun.YAML.stringify({
  spec: 2, name: "notes", version: "1.0.0", requires: { spaceApi: 1 },
  offline: { features: ["Read and edit notes"], online: ["Cloud model summaries"] },
  launch: { kind: "static", root: "web" }, ...extra,
});

describe("package index", () => {
  test("portable and native targets are independent of source inclusion", () => {
    expect(parsePackageIndex(index()).sourceIncluded).toBe(false);
    const i = parsePackageIndex({ ...index(), sourceIncluded: true, target: { os: "linux", arch: "arm64" } });
    expect(() => assertTarget(i.target, { os: "darwin", arch: "arm64" })).toThrow(/targets/);
    assertTarget(i.target, { os: "linux", arch: "arm64" });
  });

  test("rejects unknown metadata, coerced fields, unsupported targets and unsafe sizes", () => {
    for (const patch of [{ format: 2 }, { name: "other-app" }, { sourceIncluded: "false" }, { target: { os: "linux", arch: "any" } }, { files: [] },
      { files: [file("space.yaml", -1)] }, { files: [file("space.yaml", NaN)] }, { files: [file("space.yaml", MAX_UNPACKED_BYTES), file("other", 1)] },
      { files: [{ ...file(), sha256: "bad" }] }, { files: [{ ...file(), executable: "false" }] }]) {
      expect(() => parsePackageIndex({ ...index(), ...patch })).toThrow();
    }
  });

  test("rejects missing manifest, aliases and file-directory collisions on every host", () => {
    for (const files of [[file("other")], [{ ...file(), executable: true }], [file(), file()], [file(), file("Space.yaml")], [file(), file("web"), file("web/a")], [file(), file("Web"), file("web/a")]]) {
      expect(() => parsePackageIndex({ ...index(), files })).toThrow();
    }
  });

  test("refuses path traversal, URL encodings and platform-specific path spellings", () => {
    for (const p of ["", ".", "..", "../x", "x/../a", "x/./a", "/tmp/x", "x//a", "x/", "x\\a", "C:/x", "a%2fb", "a\0b", "a\nb", "a ", "a./b"]) {
      expect(() => packagePath(p)).toThrow();
    }
    expect(packagePath("node_modules/@scope/lib/index.js")).toBe("node_modules/@scope/lib/index.js");
  });
});

describe("application contract", () => {
  test("static package needs no process or port and retains existing app components", () => {
    const m = parsePackageManifest(app({ agents: [{ name: "helper", prompt: "agents/helper.md" }] }));
    expect(m.launch).toEqual({ kind: "static", root: "web", index: "index.html" });
    expect(m.agents[0]?.name).toBe("helper");
    expect("service" in m).toBe(false);
    expect("url" in m).toBe(false);
    assertPackageCompatibility(m);
  });

  test("a capability described with ' ... ' validates (no YAML round trip)", () => {
    // Bun 1.3.0 reads " ... " in a double-quoted string as a document end, and only reads it unquoted when
    // nested, as ai-todo's provides: has it. The components must not be written out and read back.
    const description = "Undo it. Answers { ok, items [{ id, status, ... }] }.";
    const yaml = ["spec: 2", "name: notes", "version: 1.0.0", "requires: { spaceApi: 1, bun: 1.3.0 }", "offline: { features: [Read], online: [] }",
      "launch: { kind: process, runtime: bun, entry: dist/index.js, health: /healthz }", "provides:", "  undo:", `    description: ${description}`,
      "    http: { method: POST, path: /api/undo }", ""].join("\n");
    expect(parsePackageManifest(yaml).provides?.[0]?.description).toBe(description);
  });

  test("process uses an argument vector, explicit runtime and on-demand default", () => {
    const m = parsePackageManifest(app({ requires: { spaceApi: 1, bun: "1.3.0" }, launch: { kind: "process", runtime: "bun", entry: "dist/server.js", args: ["--label", "$(not-a-shell)"], health: "/healthz" } }));
    expect(m.launch).toMatchObject({ mode: "on-demand", idleTimeoutMs: 300_000, args: ["--label", "$(not-a-shell)"] });
    assertPackageCompatibility(m, "1.4.0");
    expect(() => assertPackageCompatibility(m, "1.2.99")).toThrow(/Bun/);
    expect(() => assertPackageCompatibility(m)).toThrow(/Bun/);
    expect(() => assertPackageCompatibility(parsePackageManifest(app({ requires: { spaceApi: 2 } })))).toThrow(/API 2/);
  });

  test("legacy sync does not accidentally activate the new contract", () => {
    expect(() => parseManifest(app(), "/apps/notes")).toThrow();
    expect(parseManifest("name: old\nservice: { command: bun app.ts, port: 8910 }", "/apps/old").service?.port).toBe(8910);
    expect(() => parsePackageManifest("spec: 1\nname: old")).toThrow(/spec: 2/);
  });

  test("declared launch and compatibility requirements cannot be silently ignored", () => {
    const process = { kind: "process", runtime: "native", entry: "bin/app", health: "/healthz" };
    for (const patch of [
      { name: ".." }, { name: "UPPER" }, { name: "a/b" }, { version: "latest" }, { version: 1 }, { requires: { spaceApi: "1" } },
      { service: { command: "bad", port: 1 } }, { url: "https://example.com" }, { deploy: { install: "curl something" } },
      { launch: { kind: "static", root: "../private" } }, { launch: { kind: "static", root: "web", entry: "a" } },
      { launch: { ...process, runtime: "bun" } }, { launch: { ...process, health: "//elsewhere" } }, { launch: { ...process, root: "web" } },
      { launch: { ...process, mode: "background", idleTimeoutMs: 1000 } }, { launch: { ...process, idleTimeoutMs: 0 } },
      { offline: { features: ["same"], online: ["same"] } }, { offline: { features: "yes", online: [] } },
      { storage: { database: "missing" } }, { notify: { channels: "ops" } }, { backup: { schedule: "0 0 * * *" } },
    ]) expect(() => parsePackageManifest(app(patch))).toThrow();
  });

  test("a source build is declared, not run, and its paths stay inside the package", () => {
    const m = parsePackageManifest(app({ build: { install: "bun install --frozen-lockfile", run: ["bun run build"], include: ["dist", "icon.png"], source: ["src", "package.json"] } }));
    expect(m.build).toEqual({ install: ["bun install --frozen-lockfile"], run: ["bun run build"], include: ["dist", "icon.png"], source: ["src", "package.json"] });
    expect(parsePackageManifest(app({ build: { include: ["web"] } })).build).toEqual({ install: [], run: [], include: ["web"] });
    expect(parsePackageManifest(app()).build).toBeUndefined();
    for (const build of [{ run: "bun run build" }, { include: [] }, { include: ["../outside"] }, { include: ["space.yaml"] }, { include: ["dist"], hook: "x" }, { include: ["dist"], run: ["two\nlines"] }]) {
      expect(() => parsePackageManifest(app({ build }))).toThrow();
    }
  });

  test("counterparts declare a protocol and the paths open to the app's copies elsewhere", () => {
    expect(parsePackageManifest(app({ counterparts: { protocol: 1, paths: ["/api/remote", "/api/sync/*"] } })).counterparts).toEqual({ protocol: 1, paths: ["/api/remote", "/api/sync/*"] });
    expect(parsePackageManifest(app()).counterparts).toBeUndefined();
    for (const counterparts of [
      { protocol: 0, paths: ["/api/x"] }, { protocol: "1", paths: ["/api/x"] }, { protocol: 1.5, paths: ["/api/x"] }, { paths: ["/api/x"] },
      { protocol: 1, paths: [] }, { protocol: 1 }, { protocol: 1, paths: "/api/x" }, { protocol: 1, paths: ["api/x"] }, { protocol: 1, paths: ["/api/x?y=1"] },
      { protocol: 1, paths: ["/api/*/x"] }, { protocol: 1, paths: ["/api/x*"] }, { protocol: 1, paths: ["/api/../x"] }, { protocol: 1, paths: ["//x"] },
      { protocol: 1, paths: ["/api/%2e%2e"] }, { protocol: 1, paths: ["/a", "/a"] }, { protocol: 1, paths: ["/a"], open: true }, "yes",
    ]) expect(() => parsePackageManifest(app({ counterparts }))).toThrow(/counterparts/);
    // A spec-1 manifest does not know the section.
    expect(() => parseManifest("name: old\ncounterparts: { protocol: 1, paths: [/api/x] }", "/apps/old")).toThrow(/counterparts/);
  });

  test("a speech section carries local-only as in a plain manifest", () => {
    expect(parsePackageManifest(app({ speech: { "local-only": true } })).speech).toEqual({ localOnly: true });
    expect(parsePackageManifest(app()).speech).toBeUndefined();
    for (const speech of ["yes", { "local-only": "true" }, { cloud: false }]) expect(() => parsePackageManifest(app({ speech }))).toThrow(/speech/);
  });

  test("a task's run.agent.use takes the declared agent's settings", () => {
    const agents = [{ name: "librarian", runtime: "codex", model: "sol", tools: ["Read"] }];
    const tasks = [{ name: "weekly", schedule: "0 9 * * 1", timezone: "Asia/Seoul", run: { agent: { use: "librarian", prompt: "prompts/weekly.md" } } }];
    expect(parsePackageManifest(app({ agents, tasks })).tasks[0]?.target).toEqual({ kind: "agent", runtime: "codex", model: "sol", tools: ["Read"], prompt: "prompts/weekly.md" });
    expect(() => parsePackageManifest(app({ tasks }))).toThrow(/no agent named "librarian"/);
  });

  test("task-only apps do not need a service and calendar schedules require explicit intent", () => {
    const tasks = [{ name: "refresh", schedule: "0 9 * * *", timezone: "Asia/Seoul", run: { command: "bun jobs/refresh.ts" } }];
    const m = parsePackageManifest(app({ launch: undefined, tasks }));
    expect(m.launch).toBeUndefined();
    expect(m.tasks[0]?.schedule).toEqual({ kind: "cron", expr: "0 9 * * *", tz: "Asia/Seoul" });
    expect(() => parsePackageManifest(app({ tasks: [{ ...tasks[0], timezone: undefined }] }))).toThrow(/timezone/);
    expect(() => parsePackageManifest(app({ tasks: [{ name: "once", at: "2030-01-01T12:00:00", run: { command: "true" } }] }))).toThrow(/offset/);
  });
});

test("installation identity is stable across peer alias changes and distinguishes machines", () => {
  const first = spaceId("a12f6650-1111-4444-8888-111111111111", "first");
  const second = spaceId("a12f6650-1111-4444-8888-222222222222", "second");
  expect(installationKey(first, "notes")).not.toBe(installationKey(second, "notes"));
  // A peer name is not a Space id: only spaceId makes one, and it refuses this.
  expect(() => spaceId("seoul", "spaceId")).toThrow("spaceId must be a lowercase UUID v4");
  expect(() => installationKey(first, "../notes")).toThrow();
  for (const version of ["1.2", "01.2.3", "1.2.3-beta", ">=1.2.3", "9007199254740992.0.0"]) expect(() => releaseVersion(version)).toThrow();
});
