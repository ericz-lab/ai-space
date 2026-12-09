import { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { hermeticEnv, isHermetic, MARK, underTemp } from "./test-env.ts";

const ROOT = resolve(import.meta.dir, "..");
const POSIX = process.platform !== "win32";

describe("the test preload", () => {
  test("this file runs with a temporary home that is not the user's", () => {
    expect(underTemp(homedir())).toBe(true);
    // Not a user's home on any system (os.userInfo() reports HOME too under Bun, so it cannot name the real one).
    expect(homedir()).not.toMatch(/^(\/Users\/[^/]+|\/home\/[^/]+|\/root|[A-Za-z]:\\Users\\[^\\]+)$/);
    expect(process.env.HOME).toBe(homedir());
    expect(process.env[MARK]).toBe(process.env.HOME!);
    expect(isHermetic(process.env)).toBe(true);
  });

  // Windows waits 4.5 ms for the disk on every commit at the default FULL; a test's data is thrown away.
  test("a database a test opens commits without waiting for the disk", () => {
    const dir = mkdtempSync(join(tmpdir(), "sync-probe-"));
    try {
      const db = new Database(join(dir, "probe.db"));
      db.exec("PRAGMA journal_mode = WAL");
      expect(db.query("PRAGMA synchronous").get()).toEqual({ synchronous: 0 });
      // Every instance, whichever call comes first.
      const again = new Database(join(dir, "probe.db"));
      expect(again.prepare("PRAGMA synchronous").get()).toEqual({ synchronous: 0 });
      again.close();
      db.close();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  // Bun 1.3's close() leaves the statements transaction() prepared, and with them the file, open; Windows
  // then refuses to remove the folder (POSIX removes an open file, so this proves it on Windows only).
  test("a closed database holds none of its files, after a transaction too", () => {
    const dir = mkdtempSync(join(tmpdir(), "close-probe-"));
    const db = new Database(join(dir, "probe.db"));
    db.exec("PRAGMA journal_mode = WAL");
    db.exec("CREATE TABLE t (x)");
    db.transaction(() => db.prepare("INSERT INTO t VALUES (1)").run())();
    db.close();
    rmSync(dir, { recursive: true });
    expect(existsSync(dir)).toBe(false);
  });

  test.skipIf(!POSIX)("children see the same home", () => {
    expect(Bun.spawnSync(["/bin/sh", "-c", 'printf %s "$HOME"']).stdout.toString()).toBe(homedir());
    expect(Bun.spawnSync([process.execPath, "-e", "process.stdout.write(require('os').homedir())"]).stdout.toString()).toBe(homedir());
  });

  // A plain `bun test` from a shell whose HOME, XDG_CONFIG_HOME and SPACE_HOME are a real user's: the preload
  // runs the command again with a temporary home, the arguments unchanged (a pattern with spaces), drops
  // what leads out of it, keeps SPACE_TEST_*, and removes the home afterwards.
  test.skipIf(!POSIX)("a bun test started with a real home runs in a temporary one", () => {
    const scratch = mkdtempSync(join(tmpdir(), "guard-probe-"));
    try {
      const env: Record<string, string> = {};
      for (const [k, v] of Object.entries(process.env)) if (v !== undefined && k !== MARK) env[k] = v;
      Object.assign(env, { HOME: "/nonexistent/ai-space-real-home", XDG_CONFIG_HOME: "/nonexistent/ai-space-real-home/.config", SPACE_HOME: "/nonexistent/ai-space-real-home/.ai-space", SPACE_TEST_KEEP: "kept", TMPDIR: scratch });
      const r = Bun.spawnSync([process.execPath, "test", "./scripts/fixtures/home-probe.ts", "-t", "the home a test sees"], { cwd: ROOT, env, stdout: "pipe", stderr: "pipe" });
      const out = r.stdout.toString() + r.stderr.toString();
      expect(r.exitCode).toBe(0);
      expect(out).toContain("1 pass");
      const seen = JSON.parse(/PROBE (.*)/.exec(out)![1]!) as Record<string, string>;
      // The home inside a temporary folder of its own, under the system's (or /private/tmp on macOS).
      expect(seen.homedir).toBe(join(seen.tmp!, "home"));
      expect(seen.tmp).toStartWith(join(process.platform === "darwin" ? "/private/tmp" : scratch, "space-test-"));
      expect(seen.env).toBe(seen.homedir!);
      expect(seen.childHome).toBe(seen.homedir!);
      expect([seen.xdg, seen.space, seen.childXdg, seen.childSpace]).toEqual(["", "", "", ""]);
      expect(seen.keep).toBe("kept");
      expect(seen.sync).toBe(0 as unknown as string);
      expect(existsSync(seen.tmp!)).toBe(false);
    } finally {
      rmSync(scratch, { recursive: true, force: true });
    }
  });
});

describe("hermeticEnv", () => {
  test("drops what leads to a home, a workspace, a unit directory or a Server; keeps SPACE_TEST_*", () => {
    const env = hermeticEnv({ HOME: "/Users/me", PATH: "/bin", XDG_CONFIG_HOME: "/x", XDG_DATA_HOME: "/x", CODEX_HOME: "/c", SPACE_HOME: "/s", SPACE_SERVICE_UNITS: "/u", SPACE_API_URL: "http://x", SPACE_TEST_CADDY: "1" }, "/tmp/h", "darwin");
    expect(env).toEqual({ HOME: "/tmp/h", PATH: "/bin", SPACE_TEST_CADDY: "1", [MARK]: "/tmp/h" });
  });

  test("Windows: the profile, roaming and local folders follow", () => {
    const env = hermeticEnv({ USERPROFILE: "C:\\Users\\me", APPDATA: "C:\\Users\\me\\AppData\\Roaming" }, join(tmpdir(), "h"), "win32");
    expect(env.USERPROFILE).toBe(join(tmpdir(), "h"));
    expect(env.APPDATA).toBe(join(tmpdir(), "h", "AppData", "Roaming"));
    expect(env.LOCALAPPDATA).toBe(join(tmpdir(), "h", "AppData", "Local"));
    // The temporary folder stays the system's there: Git Bash keeps /tmp on the first MSYS process's TEMP.
    const withTmp = hermeticEnv({ TEMP: "C:\\Temp", TMP: "C:\\Temp" }, join(tmpdir(), "h"), "win32", join(tmpdir(), "t"));
    expect([withTmp.TEMP, withTmp.TMP, withTmp.TMPDIR]).toEqual(["C:\\Temp", "C:\\Temp", undefined]);
    expect(hermeticEnv({}, "/tmp/h", "linux", "/tmp/t").TMPDIR).toBe("/tmp/t");
  });

  test("hermetic only with the mark on a temporary home and nothing that leads out", () => {
    const home = join(tmpdir(), "h");
    expect(isHermetic(hermeticEnv({}, home), "darwin")).toBe(true);
    expect(isHermetic({ HOME: home }, "darwin")).toBe(false);
    expect(isHermetic({ ...hermeticEnv({}, home), XDG_CONFIG_HOME: "/x" }, "darwin")).toBe(false);
    expect(isHermetic(hermeticEnv({}, "/Users/me"), "darwin")).toBe(false);
  });
});
