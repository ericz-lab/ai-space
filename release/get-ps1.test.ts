import { afterAll, describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

/**
 * The Windows one-command installer (release/get.ps1). What it refuses is tested by running it,
 * on Windows only and never as far as the archive's own installer: that one registers a task and
 * belongs to a machine, not to a test run. The pieces shared with the CLI are tested on every system
 * (src/space/services/server.test.ts, release/release.test.ts).
 */

const windows = process.platform === "win32";
const root = await mkdtemp(join(tmpdir(), "space-get-ps1-"));
afterAll(async () => {
  await rm(root, { recursive: true, force: true });
});

const sha256 = (bytes: Uint8Array) => new Bun.CryptoHasher("sha256").update(bytes).digest("hex");

async function install(mirror: string, env: Record<string, string> = {}) {
  const prefix = join(await mkdtemp(join(root, "prefix-")), "ai-space");
  const powershell = join(process.env.SystemRoot ?? "C:\\Windows", "System32", "WindowsPowerShell", "v1.0", "powershell.exe");
  const proc = Bun.spawn([powershell, "-NoProfile", "-ExecutionPolicy", "Bypass", "-Command", `Get-Content -Raw '${join(import.meta.dir, "get.ps1")}' | Invoke-Expression`], {
    env: { ...process.env, AI_SPACE_DOWNLOAD: mirror, AI_SPACE_PREFIX: prefix, SPACE_HOME: join(prefix, "..", "ws"), AI_SPACE_NO_OPEN: "1", AI_SPACE_NO_PATH: "1", ...env },
    stdout: "pipe",
    stderr: "pipe",
  });
  const [out, err, code] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited]);
  return { out, err, code, prefix };
}

describe.skipIf(!windows)("get.ps1", () => {
  test("an archive that does not match SHA256SUMS installs nothing", async () => {
    const mirror = await mkdtemp(join(root, "mirror-"));
    const name = "ai-space-9.9.9-windows-x64.tar.gz";
    await Bun.write(join(mirror, name), "not the archive the release built");
    await Bun.write(join(mirror, "SHA256SUMS"), `${sha256(new TextEncoder().encode("the archive the release built"))}  ${name}\n`);
    const r = await install(mirror);
    expect(r.code).not.toBe(0);
    expect(r.err).toContain("does not match the release's SHA256SUMS");
    expect(r.err).toContain("nothing was installed");
    expect(await readdir(join(r.prefix, "..")).catch(() => [])).toEqual([]);
  }, 60_000);

  test("a release without a windows archive says so", async () => {
    const mirror = await mkdtemp(join(root, "mirror-"));
    // The desktop client's Windows files are no Server archive, nor the 0.3.x preview's names.
    await Bun.write(join(mirror, "SHA256SUMS"), ["ai-space-9.9.9-linux-x64.tar.gz", "ai-space-desktop-9.9.9-windows-x64-unsigned.exe", "ai-space-desktop-windows-x64.exe", "ai-space-desktop-electron-9.9.9-windows-x64-unsigned.exe"].map((n) => `${"a".repeat(64)}  ${n}\n`).join(""));
    const r = await install(mirror);
    expect(r.code).not.toBe(0);
    expect(r.err).toContain("the release has no Server archive for windows-x64");
  }, 60_000);

  test("the version asked for is the one looked for", async () => {
    const mirror = await mkdtemp(join(root, "mirror-"));
    await mkdir(mirror, { recursive: true });
    await Bun.write(join(mirror, "SHA256SUMS"), `${"a".repeat(64)}  ai-space-9.9.9-windows-x64.tar.gz\n`);
    const r = await install(mirror, { AI_SPACE_VERSION: "v1.0.0" });
    expect(r.out).toContain("looking for the release 1.0.0 for windows-x64");
    expect(r.err).toContain("the release has no Server archive for windows-x64");
  }, 60_000);

  test("a mirror that is not there fails before anything is unpacked", async () => {
    const r = await install(join(root, "no-such-mirror"));
    expect(r.code).not.toBe(0);
    expect(r.err).toContain("could not download");
  }, 60_000);
});
