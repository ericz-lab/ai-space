import { describe, expect, test } from "bun:test";
import { chmod, cp, mkdir, mkdtemp, readdir, readlink, rm, utimes } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { INSTALLERS, RELEASE_FILES, artifacts, missing, notes, stableName, sums, unexpected } from "./manifest.ts";
import { ELECTRON_ARCHS, ELECTRON_KINDS, checkPackagedPayload, electronFileName, electronOs, packagedResources, readAsarFile, signing } from "./electron.ts";
import { SERVER_ARCHIVE, releaseOs, signedByOne } from "../src/space/release-names.ts";
import { OPTIONAL_NATIVES, archiveName, bunAsset, fetchBun, included, nativeFiles, parseTarget, runtimeBun, sumOf } from "./server.ts";

describe("the server archive", () => {
  test("takes the runtime tree and leaves tests and the clients out", () => {
    expect(included("src/index.ts")).toBe(true);
    expect(included("src/space/terminal/pty_helper.py")).toBe(true);
    expect(included("skills/space-app/SKILL.md")).toBe(true);
    expect(included("bin/space")).toBe(true);
    expect(included("package.json")).toBe(true);
    expect(included("LICENSE")).toBe(true);
    expect(included("NOTICE.md")).toBe(true);
    expect(included("src/space/identity.test.ts")).toBe(false);
    expect(included("desktop/electron/src/main/index.ts")).toBe(false);
    expect(included("mobile/ios/project.yml")).toBe(false);
    expect(included(".github/workflows/release.yml")).toBe(false);
    expect(included("release/server.ts")).toBe(false);
  });

  test("is named after the version, system and CPU", () => {
    expect(archiveName({ version: "1.2.3", os: "linux", arch: "arm64" })).toBe("ai-space-1.2.3-linux-arm64");
  });

  test("both installers are valid shell", async () => {
    for (const script of ["release/install.sh", "release/get.sh", "deploy/install.sh"]) {
      const p = Bun.spawn(["sh", "-n", script], { cwd: join(import.meta.dir, ".."), stderr: "pipe" });
      expect({ script, code: await p.exited }).toEqual({ script, code: 0 });
    }
  });
});

describe.skipIf(process.platform === "win32")("the installer's lock", () => {
  test("holds a second installer back, and not when its number belongs to a younger process", async () => {
    const root = await mkdtemp(join(tmpdir(), "ai-space-install-lock-"));
    const lock = join(root, "prefix", "install.lock");
    // An archive with nothing to install: past the lock, the script stops at its missing files.
    const install = async () => {
      const p = Bun.spawn(["bash", join(root, "src", "install.sh")], { env: { PATH: process.env.PATH, HOME: root, SPACE_HOME: join(root, "ws"), AI_SPACE_PREFIX: join(root, "prefix"), AI_SPACE_SKIP_SERVICE: "1" }, stdin: "ignore", stdout: "ignore", stderr: "pipe" });
      const err = await new Response(p.stderr).text();
      return { code: await p.exited, err };
    };
    const holder = Bun.spawn(["sleep", "60"]);
    try {
      await mkdir(join(root, "src"));
      await cp(join(import.meta.dir, "install.sh"), join(root, "src", "install.sh"));
      await Bun.write(join(root, "src", "RELEASE.json"), '{ "version": "0.0.1", "commit": "abc" }');
      await Bun.write(join(lock, "pid"), String(holder.pid));
      const held = await install();
      expect(held.err).toContain(`another ai-space installer (pid ${holder.pid})`);
      expect(held.code).toBe(1);
      const old = new Date(Date.now() - 3_600_000);
      await utimes(join(lock, "pid"), old, old);
      expect((await install()).err).not.toContain("another ai-space installer");
      expect(await Bun.file(join(lock, "pid")).exists()).toBe(false); // taken over, then released
    } finally {
      holder.kill();
      await rm(root, { recursive: true, force: true });
    }
  });
});

describe("the archive for another system or CPU", () => {
  test("takes Bun's build for that target, and the x64 one for Windows on arm64", () => {
    expect(bunAsset({ os: "macos", arch: "x64" })).toEqual({ asset: "bun-darwin-x64.zip", arch: "x64" });
    expect(bunAsset({ os: "macos", arch: "arm64" })).toEqual({ asset: "bun-darwin-aarch64.zip", arch: "arm64" });
    expect(bunAsset({ os: "linux", arch: "arm64" })).toEqual({ asset: "bun-linux-aarch64.zip", arch: "arm64" });
    expect(bunAsset({ os: "windows", arch: "x64" })).toEqual({ asset: "bun-windows-x64.zip", arch: "x64" });
    expect(bunAsset({ os: "windows", arch: "arm64" })).toEqual({ asset: "bun-windows-x64.zip", arch: "x64" });
    expect(runtimeBun("windows")).toBe(join("runtime", "bun.exe"));
    expect(runtimeBun("macos")).toBe(join("runtime", "bun"));
    expect(parseTarget(["--os", "macos", "--arch", "x64"])).toEqual({ os: "macos", arch: "x64" });
    expect(() => parseTarget(["--os", "freebsd"])).toThrow();
  });

  test("reads a checksum list", () => {
    const list = `${"a".repeat(64)}  bun-darwin-x64.zip\n${"B".repeat(64)} *bun-linux-x64.zip\r\n`;
    expect(sumOf(list, "bun-darwin-x64.zip")).toBe("a".repeat(64));
    expect(sumOf(list, "bun-linux-x64.zip")).toBe("b".repeat(64));
    expect(sumOf(list, "bun-windows-x64.zip")).toBeUndefined();
  });

  // A zip made here needs `zip`, which a Windows runner lacks; the download and check are the same there.
  test.skipIf(!Bun.which("zip") || !Bun.which("unzip"))("downloads Bun, unpacks it only when it matches the published SHA-256", async () => {
    const dir = await mkdtemp(join(tmpdir(), "space-fetch-bun-"));
    try {
      const rel = join(dir, "bun-v9.9.9");
      await mkdir(join(rel, "bun-darwin-x64"), { recursive: true });
      await Bun.write(join(rel, "bun-darwin-x64", "bun"), "#!/bin/sh\necho fake bun\n");
      await Bun.$`zip -q -r bun-darwin-x64.zip bun-darwin-x64`.cwd(rel).quiet();
      const zip = await Bun.file(join(rel, "bun-darwin-x64.zip")).bytes();
      const good = `${new Bun.CryptoHasher("sha256").update(zip).digest("hex")}  bun-darwin-x64.zip\n`;
      let sums = good;
      const asked: string[] = [];
      const server = Bun.serve({
        port: 0,
        hostname: "127.0.0.1",
        fetch: (req) => {
          const path = new URL(req.url).pathname;
          asked.push(path);
          if (path === "/bun-v9.9.9/SHASUMS256.txt") return new Response(sums);
          if (path.endsWith("/bun-darwin-x64.zip")) return new Response(zip);
          return new Response("no", { status: 404 });
        },
      });
      try {
        const base = `http://127.0.0.1:${server.port}`;
        const got = await fetchBun("v9.9.9", "macos", "x64", { base });
        expect(await Bun.file(got.path).text()).toContain("fake bun");
        expect(got.arch).toBe("x64");
        expect(asked).toEqual(["/bun-v9.9.9/SHASUMS256.txt", "/bun-v9.9.9/bun-darwin-x64.zip"]);
        await rm(got.dir, { recursive: true, force: true });
        sums = `${"0".repeat(64)}  bun-darwin-x64.zip\n`;
        await expect(fetchBun("9.9.9", "macos", "x64", { base })).rejects.toThrow(/is not the published/);
        sums = "";
        await expect(fetchBun("9.9.9", "macos", "x64", { base })).rejects.toThrow(/names no bun-darwin-x64.zip/);
        await expect(fetchBun("9.9.9", "linux", "x64", { base: `${base}/missing` })).rejects.toThrow(/HTTP 404/);
      } finally {
        server.stop(true);
      }
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("finds a native file a dependency would bring", async () => {
    const dir = await mkdtemp(join(tmpdir(), "space-native-"));
    try {
      await Bun.write(join(dir, "react", "index.js"), "");
      expect(await nativeFiles(dir)).toEqual([]);
      await Bun.write(join(dir, "addon", "build", "Release", "addon.node"), "");
      expect(await nativeFiles(dir)).toEqual([join(dir, "addon", "build", "Release", "addon.node")]);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("the production dependencies of this checkout are pure JavaScript, but for the folders a release leaves out", async () => {
    const root = join(import.meta.dir, "..");
    const deps = Object.keys(((await Bun.file(join(root, "package.json")).json()) as { dependencies: Record<string, string> }).dependencies);
    const leftOut = (p: string) => OPTIONAL_NATIVES.some((dir) => p.startsWith(join(root, "node_modules", dir)));
    for (const d of deps) expect({ d, native: (await nativeFiles(join(root, "node_modules", d))).filter((p) => !leftOut(p)) }).toEqual({ d, native: [] });
  });
});

describe("the release manifest", () => {
  test("hashes every artifact, and says which Mac build is unsigned", async () => {
    const dir = await mkdtemp(join(tmpdir(), "space-manifest-"));
    try {
      await Bun.write(join(dir, "ai-space-desktop-1.0.0-macos-arm64-unsigned.dmg"), "client");
      await Bun.write(join(dir, "ai-space-desktop-1.0.0-linux-x64.tar.gz"), "linux");
      await Bun.write(join(dir, "ai-space-desktop-1.0.0-windows-x64-unsigned.exe"), "windows");
      await Bun.write(join(dir, "install.sh"), "#!/bin/sh\n");
      await Bun.write(join(dir, "install.ps1"), "throw");
      await Bun.write(join(dir, "SHA256SUMS"), "stale");
      const list = await artifacts(dir);
      expect(list.map((a) => a.name)).toEqual(["ai-space-desktop-1.0.0-linux-x64.tar.gz", "ai-space-desktop-1.0.0-macos-arm64-unsigned.dmg", "ai-space-desktop-1.0.0-windows-x64-unsigned.exe", "install.ps1", "install.sh"]);
      expect(list[0]!.sha256).toBe(new Bun.CryptoHasher("sha256").update("linux").digest("hex"));
      expect(unexpected(list)).toEqual([]);
      expect(sums(list)).toBe(list.map((a) => `${a.sha256}  ${a.name}\n`).join(""));
      const text = notes({ product: "ai-space", version: "1.0.0", commit: "0123456789abcdef", created: "", artifacts: list });
      expect(text).toContain("AI Space 1.0.0, built from 0123456789ab");
      expect(text).toContain("**not signed**");
      expect(text).toContain("| `ai-space-desktop-1.0.0-linux-x64.tar.gz` | AI Space Desktop for Linux, unpacked");
      expect(text).toContain("| `ai-space-desktop-1.0.0-windows-x64-unsigned.exe` | AI Space Desktop for Windows 10 and 11: the installer");
      expect(text).toContain("| `ai-space-desktop-1.0.0-macos-arm64-unsigned.dmg` | AI Space Desktop for Mac, **not signed**");
      expect(text).not.toContain("| |");
      expect(text).toContain("| `install.sh` | The one-command Server install for Linux and macOS: `curl -fsSL https://ai-space.me/install.sh \\| bash`");
      expect(text).toContain("| `install.ps1` | The one-command Server install for Windows: `irm https://ai-space.me/install.ps1 \\| iex`");
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});

describe("stable download names", () => {
  test("drop the version (and -unsigned) from the published AI Space Desktop files and Server archives only", () => {
    expect(stableName("ai-space-desktop-0.3.0-macos-arm64-unsigned.dmg")).toBe("ai-space-desktop-macos-arm64.dmg");
    expect(stableName("ai-space-desktop-0.3.0-macos-arm64.dmg")).toBe("ai-space-desktop-macos-arm64.dmg");
    expect(stableName("ai-space-desktop-1.2.3-dev.abc1234-windows-x64.exe")).toBe("ai-space-desktop-windows-x64.exe");
    expect(stableName("ai-space-desktop-0.3.0-linux-x64.tar.gz")).toBe("ai-space-desktop-linux-x64.tar.gz");
    expect(stableName("ai-space-desktop-0.3.0-linux-arm64.AppImage")).toBe("ai-space-desktop-linux-arm64.AppImage");
    expect(stableName("ai-space-desktop-0.3.0-macos-x64-unsigned.zip")).toBe("ai-space-desktop-macos-x64.zip");
    // No Windows arm64 client.
    expect(stableName("ai-space-desktop-0.3.0-macos-x64-unsigned.zip.blockmap")).toBe("ai-space-desktop-macos-x64.zip.blockmap");
    expect(stableName("ai-space-desktop-0.3.0-macos-x64.dmg.blockmap")).toBeUndefined();
    expect(stableName("ai-space-desktop-0.3.0-windows-arm64-unsigned.exe")).toBeUndefined();
    expect(stableName("ai-space-desktop-electron-0.3.0-macos-arm64.dmg")).toBeUndefined();
    expect(stableName("ai-space-desktop-macos-arm64.dmg")).toBeUndefined();
    expect(stableName("ai-space-0.3.0-linux-x64.tar.gz")).toBe("ai-space-server-linux-x64.tar.gz");
    expect(stableName("ai-space-1.2.3-dev.abc1234-macos-arm64.tar.gz")).toBe("ai-space-server-macos-arm64.tar.gz");
    expect(stableName("ai-space-server-linux-x64.tar.gz")).toBeUndefined();
    expect(SERVER_ARCHIVE.test("ai-space-desktop-0.3.0-linux-x64.tar.gz")).toBe(false);
    expect(stableName("install.sh")).toBeUndefined();
  });

  test("are not files of the release: the manifest names them, SHA256SUMS does not, and a copy is refused", async () => {
    const dir = await mkdtemp(join(tmpdir(), "space-stable-"));
    try {
      await Bun.write(join(dir, "ai-space-desktop-1.0.0-macos-arm64-unsigned.dmg"), "mac");
      await Bun.write(join(dir, "ai-space-1.0.0-macos-arm64.tar.gz"), "server");
      await Bun.write(join(dir, "install.sh"), "#!/bin/sh\n");
      const list = await artifacts(dir);
      expect(list.map((a) => [a.name, a.stable])).toEqual([
        ["ai-space-1.0.0-macos-arm64.tar.gz", "ai-space-server-macos-arm64.tar.gz"],
        ["ai-space-desktop-1.0.0-macos-arm64-unsigned.dmg", "ai-space-desktop-macos-arm64.dmg"],
        ["install.sh", undefined],
      ]);
      expect(sums(list)).not.toContain("ai-space-desktop-macos-arm64.dmg");
      expect(unexpected(list)).toEqual([]);
      const text = notes({ product: "ai-space", version: "1.0.0", commit: "0123456789abcdef", created: "", artifacts: list });
      expect(text).toContain("| `ai-space-1.0.0-macos-arm64.tar.gz` | AI Space Server for a Mac (Apple silicon)");
      expect(text).toContain("https://bucket.ai-space.me/releases/latest/<name>");
      expect(text).not.toContain("| `ai-space-desktop-macos-arm64.dmg`");
      expect(text).not.toContain("| |");
      // The release job's manifest step refuses a stable copy, a Linux .zip, a Windows arm64 client or Server, and anything else.
      for (const n of ["ai-space-desktop-macos-arm64.dmg", "ai-space-server-macos-arm64.tar.gz", "ai-space-desktop-1.0.0-linux-arm64.zip", "ai-space-desktop-1.0.0-windows-arm64-unsigned.exe", "ai-space-1.0.0-windows-arm64.tar.gz", "ai-space-1.0.0-linux-x64.zip"]) await Bun.write(join(dir, n), "stray");
      expect(unexpected(await artifacts(dir))).toEqual(["ai-space-1.0.0-linux-x64.zip", "ai-space-1.0.0-windows-arm64.tar.gz", "ai-space-desktop-1.0.0-linux-arm64.zip", "ai-space-desktop-1.0.0-windows-arm64-unsigned.exe", "ai-space-desktop-macos-arm64.dmg", "ai-space-server-macos-arm64.tar.gz"]);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});

describe("the Electron client's files", () => {
  test("are AI Space Desktop's, named after the version, system and CPU", () => {
    const one = { version: "1.2.3", arch: "arm64" as const, signed: false };
    expect(electronFileName({ ...one, os: "macos", ext: ".dmg" })).toBe("ai-space-desktop-1.2.3-macos-arm64-unsigned.dmg");
    expect(electronFileName({ ...one, os: "macos", ext: ".dmg", signed: true })).toBe("ai-space-desktop-1.2.3-macos-arm64.dmg");
    expect(electronFileName({ ...one, arch: "x64", os: "windows", ext: ".exe" })).toBe("ai-space-desktop-1.2.3-windows-x64-unsigned.exe");
    expect(electronFileName({ ...one, arch: "x64", version: "1.2.3-dev.abc1234", os: "windows", ext: ".exe", signed: true })).toBe("ai-space-desktop-1.2.3-dev.abc1234-windows-x64.exe");
    // Linux has no signing to leave out.
    expect(electronFileName({ ...one, os: "linux", ext: ".AppImage" })).toBe("ai-space-desktop-1.2.3-linux-arm64.AppImage");
    expect(electronOs("darwin")).toBe("macos");
    expect(electronOs("win32")).toBe("windows");
    expect(() => electronOs("freebsd")).toThrow();
  });

  test("are a .dmg and a .zip per Mac, one Windows x64 installer, an AppImage and a tarball per Linux CPU", () => {
    expect(ELECTRON_KINDS).toEqual({ macos: [".dmg", ".zip", ".zip.blockmap"], windows: [".exe"], linux: [".AppImage", ".tar.gz"] });
    expect(ELECTRON_ARCHS).toEqual({ macos: ["arm64", "x64"], windows: ["x64"], linux: ["x64", "arm64"] });
  });

  test("are signed from the release's secrets, and a Mac identity needs notarization", () => {
    expect(signing("macos", {})).toEqual({ signed: false, env: {} });
    expect(signing("macos", { SIGN_IDENTITY: "-" }).signed).toBe(false);
    expect(() => signing("macos", { SIGN_IDENTITY: "Developer ID Application: A (T)" })).toThrow(/must be notarized/);
    const mac = signing("macos", { SIGN_IDENTITY: "Developer ID Application: A B (TEAM123)", APPLE_ID: "a@b", APPLE_TEAM_ID: "TEAM123", APPLE_APP_PASSWORD: "pw", RUNNER_TEMP: "/t" });
    expect(mac).toEqual({ signed: true, notarized: true, env: { CSC_NAME: "A B (TEAM123)", APPLE_ID: "a@b", APPLE_TEAM_ID: "TEAM123", APPLE_APP_SPECIFIC_PASSWORD: "pw", CSC_KEYCHAIN: join("/t", "release.keychain-db") } });
    // Without a Developer ID, a self-signed certificate: signed, and nothing to notarize.
    const sha1 = "AB".repeat(20);
    expect(signing("macos", { SELF_SIGN_SHA1: sha1, RUNNER_TEMP: "/t" })).toEqual({ signed: true, env: { SELF_SIGN_SHA1: sha1, SELF_SIGN_KEYCHAIN: join("/t", "release.keychain-db") } });
    expect(signing("macos", { SELF_SIGN_SHA1: sha1, SIGN_IDENTITY: "Developer ID Application: A B (TEAM123)", APPLE_ID: "a@b", APPLE_TEAM_ID: "TEAM123", APPLE_APP_PASSWORD: "pw" }).notarized).toBe(true);
    expect(() => signing("macos", { SELF_SIGN_SHA1: "AI Space" })).toThrow(/SHA-1/);
    expect(signedByOne("a.b", ["x", "y"])).toBe('identifier "a.b" and ((x) or (y))');
    expect(signing("windows", {}).signed).toBe(false);
    expect(signing("windows", { WIN_CSC_LINK: "base64" }).signed).toBe(true);
    expect(signing("linux", { SIGN_IDENTITY: "x" }).signed).toBe(false);
  });

  test("a whole release: every file once, each with its mirror name, nothing missing", async () => {
    const dir = await mkdtemp(join(tmpdir(), "space-electron-desktop-"));
    try {
      const files = [
        "ai-space-desktop-1.0.0-macos-arm64.dmg",
        "ai-space-desktop-1.0.0-macos-arm64.zip",
        "ai-space-desktop-1.0.0-macos-arm64.zip.blockmap",
        "ai-space-desktop-1.0.0-macos-x64.dmg",
        "ai-space-desktop-1.0.0-macos-x64.zip",
        "ai-space-desktop-1.0.0-macos-x64.zip.blockmap",
        "ai-space-desktop-1.0.0-windows-x64-unsigned.exe",
        "ai-space-desktop-1.0.0-linux-x64.AppImage",
        "ai-space-desktop-1.0.0-linux-x64.tar.gz",
        "ai-space-desktop-1.0.0-linux-arm64.AppImage",
        "ai-space-desktop-1.0.0-linux-arm64.tar.gz",
        ...["linux-x64", "linux-arm64", "macos-arm64", "macos-x64", "windows-x64"].map((t) => `ai-space-1.0.0-${t}.tar.gz`),
        "install.sh",
        "install.ps1",
      ];
      for (const n of files) await Bun.write(join(dir, n), n);
      const list = await artifacts(dir);
      expect(list.length).toBe(18);
      expect(missing(list)).toEqual([]);
      expect(unexpected(list)).toEqual([]);
      expect(list.map((a) => a.stable ?? a.name).sort()).toEqual([...RELEASE_FILES].sort());
      expect(missing(list.filter((a) => !a.name.includes("windows-x64-unsigned.exe")))).toEqual(["ai-space-desktop-windows-x64.exe"]);
      const text = notes({ product: "ai-space", version: "1.0.0", commit: "0123456789abcdef", created: "", artifacts: list }, true);
      expect(text).toContain("| `ai-space-desktop-1.0.0-macos-arm64.dmg` | AI Space Desktop for Mac: signed and notarized");
      // A self-signed certificate leaves the first launch of a download as it was.
      expect(notes({ product: "ai-space", version: "1.0.0", commit: "0123456789abcdef", created: "", artifacts: list })).toContain("| `ai-space-desktop-1.0.0-macos-arm64.dmg` | AI Space Desktop for Mac, **not signed** with a Developer ID");
      expect(text).toContain("| `ai-space-desktop-1.0.0-macos-arm64.zip` | AI Space Desktop for Mac as an archive");
      expect(text).toContain("| `ai-space-desktop-1.0.0-windows-x64-unsigned.exe` | AI Space Desktop for Windows 10 and 11: the installer, for the user without administrator rights, **not signed**");
      expect(text).toContain("| `ai-space-desktop-1.0.0-linux-x64.tar.gz` | AI Space Desktop for Linux, unpacked: unpack, then run `ai-space` in it");
      expect(text).toContain("| `ai-space-desktop-1.0.0-linux-x64.AppImage` | AI Space Desktop for Linux: one file");
      expect(text).not.toContain("GTK desktops");
      expect(text).not.toContain("| |");
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});

/** An asar as Electron writes it: a pickled JSON header, then the files' bytes. */
function asar(files: Record<string, string>): Uint8Array {
  const enc = new TextEncoder();
  const bodies = Object.values(files).map((t) => enc.encode(t));
  let offset = 0;
  const entries: Record<string, { size: number; offset: string }> = {};
  Object.keys(files).forEach((name, i) => {
    entries[name] = { size: bodies[i]!.byteLength, offset: String(offset) };
    offset += bodies[i]!.byteLength;
  });
  const json = enc.encode(JSON.stringify({ files: entries }));
  const padded = Math.ceil(json.byteLength / 4) * 4;
  const headerPickle = 8 + padded;
  const out = new Uint8Array(8 + headerPickle + offset);
  const v = new DataView(out.buffer);
  v.setUint32(0, 4, true);
  v.setUint32(4, headerPickle, true);
  v.setUint32(8, headerPickle - 4, true);
  v.setUint32(12, json.byteLength, true);
  out.set(json, 16);
  let at = 8 + headerPickle;
  for (const b of bodies) {
    out.set(b, at);
    at += b.byteLength;
  }
  return out;
}

describe("the Server inside a packaged client", () => {
  async function app(o: { client?: string; server?: string; sum?: string; extra?: boolean } = {}) {
    const dir = await mkdtemp(join(tmpdir(), "space-packaged-"));
    const res = join(dir, "linux-unpacked", "resources");
    const archive = "ai-space-1.2.3-linux-x64.tar.gz";
    await Bun.write(join(res, "space", archive), "the archive");
    const sum = o.sum ?? new Bun.CryptoHasher("sha256").update("the archive").digest("hex");
    await Bun.write(join(res, "space", "payload.json"), JSON.stringify({ product: "ai-space", version: o.server ?? "1.2.3", commit: "abc", os: "linux", arch: "x64", file: archive, sha256: sum, size: 11, bun: "1.3.0" }));
    if (o.extra) await Bun.write(join(res, "space", "ai-space-1.2.2-linux-x64.tar.gz"), "old");
    await Bun.write(join(res, "app.asar"), asar({ "dist.js": "x", "package.json": JSON.stringify({ name: "ai-space", version: o.client ?? "1.2.3" }) }));
    return { dir, res };
  }

  test("reads a file out of an asar", async () => {
    const dir = await mkdtemp(join(tmpdir(), "space-asar-"));
    try {
      await Bun.write(join(dir, "app.asar"), asar({ "a.txt": "first", "package.json": '{"version":"9"}' }));
      expect(new TextDecoder().decode(await readAsarFile(join(dir, "app.asar"), "package.json"))).toBe('{"version":"9"}');
      expect(await readAsarFile(join(dir, "app.asar"), "missing.json")).toBeUndefined();
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("matches payload.json, its SHA-256 and the client's version", async () => {
    const good = await app();
    try {
      expect(await packagedResources(good.dir)).toEqual([good.res]);
      expect(await checkPackagedPayload(good.res, { version: "1.2.3", os: "linux" })).toMatchObject({ version: "1.2.3", clientVersion: "1.2.3", os: "linux" });
      await expect(checkPackagedPayload(good.res, { os: "macos" })).rejects.toThrow(/for linux/);
    } finally {
      await rm(good.dir, { recursive: true, force: true });
    }
    for (const [o, why] of [
      [{ client: "1.2.4" }, /the client is 1.2.4/],
      [{ sum: "0".repeat(64) }, /SHA-256/],
      [{ extra: true }, /expected only/],
    ] as const) {
      const bad = await app(o);
      try {
        await expect(checkPackagedPayload(bad.res)).rejects.toThrow(why);
      } finally {
        await rm(bad.dir, { recursive: true, force: true });
      }
    }
  });
});

describe("the archive's installer without the background service", () => {
  // release/install.sh and deploy/install.sh are POSIX shell; install.ps1 has the same switch.
  test.skipIf(process.platform === "win32")("AI_SPACE_SKIP_SERVICE places the release, the workspace and the command, and registers nothing", async () => {
    const dir = await mkdtemp(join(tmpdir(), "space-skip-service-"));
    try {
      const repo = join(import.meta.dir, "..");
      const src = join(dir, "ai-space-9.9.9-linux-x64");
      await mkdir(join(src, "deploy"), { recursive: true });
      await mkdir(join(src, "runtime"), { recursive: true });
      await mkdir(join(src, "bin"), { recursive: true });
      await cp(join(repo, "release", "install.sh"), join(src, "install.sh"));
      await cp(join(repo, "deploy", "install.sh"), join(src, "deploy", "install.sh"));
      await Bun.write(join(src, "RELEASE.json"), JSON.stringify({ product: "ai-space", edition: "server", version: "9.9.9", commit: "abc123" }));
      await Bun.write(join(src, "bin", "space"), "#!/bin/sh\n");
      // A stand-in Bun: the workspace, init, and a mark if anything asks for the service.
      const marks = join(dir, "marks");
      await Bun.write(join(src, "runtime", "bun"), `#!/bin/sh\nshift\necho "$*" >> "${marks}"\ncase "$1 $2" in "service workspace") echo "$SPACE_HOME" ;; esac\nexit 0\n`);
      await chmod(join(src, "runtime", "bun"), 0o755);
      const home = join(dir, "home");
      const env = { PATH: "/usr/bin:/bin", HOME: home, AI_SPACE_PREFIX: join(home, "prefix"), SPACE_HOME: join(home, "ws"), AI_SPACE_SKIP_SERVICE: "1" };
      for (let i = 0; i < 2; i++) {
        const p = Bun.spawn(["bash", join(src, "install.sh")], { env, stdout: "pipe", stderr: "pipe" });
        const [out, err, code] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text(), p.exited]);
        expect({ code, err }).toEqual({ code: 0, err: "" });
        expect(out).toContain("ai-space 9.9.9 (abc123) in");
        expect(out).toContain("ai-space core: installed without its background service");
      }
      expect(await readlink(join(home, "prefix", "current"))).toBe("releases/9.9.9");
      expect(await readlink(join(home, ".local", "bin", "space"))).toBe(join(home, "prefix", "current", "bin", "space"));
      const asked = (await Bun.file(marks).text()).trim().split("\n");
      expect(asked).toEqual(["service workspace", "init", "service workspace", "init"]);

      // Older releases: the three newest stay, however slowly the shell writes. With the list of
      // them piped to `grep -q`, a match before the last line counted as none, and the release went.
      const releases = join(home, "prefix", "releases");
      for (const [i, version] of ["9.9.8", "9.9.7", "9.9.6"].entries()) {
        await mkdir(join(releases, version));
        const at = new Date(Date.now() - (i + 1) * 3_600_000);
        await utimes(join(releases, version), at, at);
      }
      const now = new Date();
      await utimes(join(releases, "9.9.9"), now, now);
      const slow = join(dir, "slow-printf.sh");
      await Bun.write(slow, `printf() {\n  if [ "$1" != '%s\\n' ]; then builtin printf "$@"; return; fi\n  builtin printf "$@" | while IFS= read -r line; do echo "$line"; sleep 0.1; done\n}\n`);
      const p = Bun.spawn(["bash", join(src, "install.sh")], { env: { ...env, BASH_ENV: slow }, stdout: "ignore", stderr: "pipe" });
      const [err, code] = await Promise.all([new Response(p.stderr).text(), p.exited]);
      expect({ code, err }).toEqual({ code: 0, err: "" });
      expect((await readdir(releases)).sort()).toEqual(["9.9.7", "9.9.8", "9.9.9"]);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});

describe.skipIf(process.platform !== "win32")("the Windows installer over another build of the same version", () => {
  test("brings the earlier build back when the new one does not come up, and drops it when it does", async () => {
    const dir = await mkdtemp(join(tmpdir(), "space-same-version-"));
    try {
      const prefix = join(dir, "prefix");
      const powershell = join(process.env.SystemRoot ?? "C:\\Windows", "System32", "WindowsPowerShell", "v1.0", "powershell.exe");
      // A release whose program only answers what the installer asks: this Bun and a stand-in index.ts.
      const install = async (commit: string, initExit: number) => {
        const src = join(dir, commit);
        await cp(join(import.meta.dir, "install.ps1"), join(src, "install.ps1"));
        await cp(process.execPath, join(src, "runtime", "bun.exe"));
        await Bun.write(join(src, "RELEASE.json"), JSON.stringify({ version: "9.9.9", commit, os: "windows" }));
        await Bun.write(join(src, "src", "index.ts"), `const [a, b] = process.argv.slice(2);\nif (a === "service" && b === "workspace") console.log(process.env.SPACE_HOME);\nelse if (a === "init") process.exit(${initExit});\nelse { console.log(JSON.stringify(process.argv.slice(2))); process.exit(7); }\n`);
        const p = Bun.spawn([powershell, "-NoProfile", "-ExecutionPolicy", "Bypass", "-File", join(src, "install.ps1")], {
          env: { ...process.env, AI_SPACE_PREFIX: prefix, SPACE_HOME: join(dir, "ws"), AI_SPACE_SKIP_SERVICE: "1", AI_SPACE_NO_PATH: "1" },
          stdout: "pipe",
          stderr: "pipe",
        });
        const [err, code] = await Promise.all([new Response(p.stderr).text(), p.exited, new Response(p.stdout).text()]);
        return { err, code, builds: await readdir(join(prefix, "releases")), runs: /"commit":"(\w+)"/.exec(await Bun.file(join(prefix, "current", "RELEASE.json")).text())?.[1] };
      };
      expect(await install("first", 0)).toEqual({ err: "", code: 0, builds: ["9.9.9"], runs: "first" });
      const broken = await install("broken", 1);
      expect(broken).toMatchObject({ code: 1, builds: ["9.9.9"], runs: "first" });
      expect(broken.err).toContain("the earlier build of 9.9.9 runs again");
      expect(await install("fixed", 0)).toEqual({ err: "", code: 0, builds: ["9.9.9"], runs: "fixed" });

      // The command it wrote: every word and the exit code as they are, and an empty word for none, since
      // `src/index.ts` without one is `start` (src/cli/main.ts).
      const space = async (...words: string[]) => {
        const p = Bun.spawn([join(prefix, "bin", "space.cmd"), ...words], { stdout: "pipe", stderr: "pipe" });
        const [out, code] = await Promise.all([new Response(p.stdout).text(), p.exited, new Response(p.stderr).text()]);
        return { got: JSON.parse(out) as unknown, code };
      };
      expect(await space()).toEqual({ got: [""], code: 7 });
      expect(await space("-p", "two words", "--json")).toEqual({ got: ["-p", "two words", "--json"], code: 7 });

      // What cmd.exe itself lets through a batch file: its own signs inside quotes.
      expect(await space("-p", "a & b | c > d")).toEqual({ got: ["-p", "a & b | c > d"], code: 7 });

      // PowerShell's own, where this machine lets scripts run: every word as it is, in both PowerShells.
      const { PSExecutionPolicyPreference: _, PSModulePath: __, ...env } = process.env;
      const policy = (await new Response(Bun.spawn([powershell, "-NoProfile", "-Command", "Get-ExecutionPolicy"], { env, stdout: "pipe" }).stdout).text()).trim();
      const ps1 = join(prefix, "bin", "space.ps1");
      expect({ policy, written: await Bun.file(ps1).exists() }).toEqual({ policy, written: ["RemoteSigned", "Unrestricted", "Bypass"].includes(policy) });
      if (await Bun.file(ps1).exists()) {
        const words = ["-p", "two words", "line one\nline \"two\"\n\nline four", "a&b|c>d<e^f", "%PATH% 100%", "$HOME `x`", 'say "hi"', 'C:\\a b\\', 'C:\\ab\\', '\\"', "", "it's", "--json", "--name=a b"];
        const literal = (w: string) => `'${w.replace(/'/g, "''")}'`;
        for (const shell of [powershell, Bun.which("pwsh")]) {
          if (!shell) continue;
          const run = async (line: string) => {
            const caller = join(dir, "caller.ps1");
            await Bun.write(caller, `$env:Path = ${literal(`${join(prefix, "bin")};`)} + $env:Path\n${line}\nexit $LASTEXITCODE\n`);
            const p = Bun.spawn([shell, "-NoProfile", "-ExecutionPolicy", "Bypass", "-File", caller], { env, stdout: "pipe", stderr: "pipe" });
            const [out, err, code] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text(), p.exited]);
            return { got: err || (JSON.parse(out) as unknown), code };
          };
          expect(await run(`space ${words.map(literal).join(" ")}`)).toEqual({ got: words, code: 7 });
          expect(await run("space ls a,b --json")).toEqual({ got: ["ls", "a,b", "--json"], code: 7 });
          expect(await run("space")).toEqual({ got: [""], code: 7 });
        }
      }
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  }, 120_000);
});

describe("the space command the Windows installer writes", () => {
  test("has a PowerShell one beside it only where scripts may run, or PowerShell would refuse it and not look further", async () => {
    const ps1 = (await Bun.file(join(import.meta.dir, "install.ps1")).text()).replace(/\r\n/g, "\n");
    const install = /^function Install-PowerShellCommand[\s\S]*?\n'@\n[\s\S]*?^}$/m.exec(ps1)![0];
    // Its own scope is -ExecutionPolicy Bypass; no policy set is Restricted on a desktop Windows.
    expect(install).toContain(`-ne 'Process'`);
    expect(install).toContain(`if (-not $policy -or @('RemoteSigned', 'Unrestricted', 'Bypass') -notcontains`);
    expect(install.indexOf("return\n")).toBeLessThan(install.indexOf("WriteAllText"));
    expect(/@'\n([\s\S]*?)\n'@/.exec(install)![1]).toMatch(/^[\x00-\x7f]*$/); // written as ASCII
  });

  /** What the command file was up to 0.6.x, which had no line after its command. */
  const OLD = '@echo off\r\nrem Written by the ai-space installer. Runs the release that current points at.\r\n"%~dp0..\\current\\runtime\\bun.exe" "%~dp0..\\current\\src\\index.ts" %*\r\n';

  test("goes on where cmd.exe stopped reading the file it replaces, during an upgrade", async () => {
    // The text as PowerShell makes it of the installer's own lines: '…' as it is, "…" with $run and `" in it.
    const ps1 = (await Bun.file(join(import.meta.dir, "install.ps1")).text()).replace(/\r\n/g, "\n");
    const run = /^ *\$run = '(.*)'$/m.exec(ps1)![1]!;
    const lines = /^ *\$shim = @\(\n([\s\S]*?)\n *\) -join "`r`n"$/m.exec(ps1)![1]!.split("\n").map((l) => l.trim());
    const shim = lines.map((l) => (l.startsWith("'") ? l.slice(1, -1) : l.slice(1, -1).replace("$run", () => run).replaceAll('`"', '"'))).join("\r\n");
    expect(shim).toMatch(/^[\x00-\x7f]*$/); // written as ASCII: a character is a byte

    const command = `${run} %*\r\n`;
    const stopped = OLD.indexOf(command) + command.length;
    expect(OLD).toContain(command);
    expect(stopped).toBe(161);
    expect(shim.slice(stopped).split("\r\n")).toEqual(["exit /b %errorlevel%", ":alone", `${run} ""`, ""]);
    // So it does when a later version replaces this one.
    expect(shim.indexOf(command) + command.length).toBe(stopped);
  });
});

describe("the release's names on each system", () => {
  test("the archive is named for its system, and the Windows one carries bun.exe", () => {
    expect(releaseOs("win32")).toBe("windows");
    expect(releaseOs("darwin")).toBe("macos");
    expect(releaseOs("linux")).toBe("linux");
    expect(archiveName({ version: "1.2.3", os: releaseOs("win32"), arch: "x64" })).toBe("ai-space-1.2.3-windows-x64");
    expect(runtimeBun("win32")).toBe(join("runtime", "bun.exe"));
    expect(runtimeBun("linux")).toBe(join("runtime", "bun"));
  });
});

describe("the one-command installers a release publishes", () => {
  const repo = join(import.meta.dir, "..");

  test("are what the release job copies to install.sh and install.ps1, beside the Server archives, and the manifest names them", async () => {
    const workflow = await Bun.file(join(repo, ".github", "workflows", "release.yml")).text();
    expect(workflow).toContain("cp release/get.sh dist/install.sh");
    expect(workflow).toContain("cp release/get.ps1 dist/install.ps1");
    expect(workflow).toContain('pattern: "{server,electron}-*"');
    expect(INSTALLERS).toEqual(["install.sh", "install.ps1"]);
  });

  test("each Server archive the release publishes is the payload its client job built", async () => {
    const workflow = await Bun.file(join(repo, ".github", "workflows", "release.yml")).text();
    for (const [os, dir] of [["linux", "linux"], ["macos", "mac"], ["windows", "win"]]) {
      expect(workflow).toContain(`name: server-${os}-\${{ matrix.arch }}`);
      expect(workflow).toContain(`path: desktop/electron/build/space/${dir}-\${{ matrix.arch }}/ai-space-*.tar.gz`);
    }
  });
});
