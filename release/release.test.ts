import { describe, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { addStableNames, artifacts, notes, stableName, sums } from "./manifest.ts";
import { electronFileName, electronOs, signing } from "./electron.ts";
import { archiveName, included } from "./server.ts";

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

describe("the release manifest", () => {
  test("hashes every artifact, and says which Mac build is unsigned", async () => {
    const dir = await mkdtemp(join(tmpdir(), "space-manifest-"));
    try {
      await Bun.write(join(dir, "ai-space-1.0.0-linux-x64.tar.gz"), "server");
      await Bun.write(join(dir, "ai-space-1.0.0-windows-x64.tar.gz"), "server for windows");
      await Bun.write(join(dir, "ai-space-desktop-1.0.0-macos-arm64-unsigned.dmg"), "client");
      await Bun.write(join(dir, "ai-space-desktop-1.0.0-linux-x64.tar.gz"), "linux");
      await Bun.write(join(dir, "ai-space-desktop-1.0.0-windows-x64-unsigned.exe"), "windows");
      await Bun.write(join(dir, "install.sh"), "#!/usr/bin/env bash\n");
      await Bun.write(join(dir, "SHA256SUMS"), "stale");
      const list = await artifacts(dir);
      expect(list.map((a) => a.name)).toEqual(["ai-space-1.0.0-linux-x64.tar.gz", "ai-space-1.0.0-windows-x64.tar.gz", "ai-space-desktop-1.0.0-linux-x64.tar.gz", "ai-space-desktop-1.0.0-macos-arm64-unsigned.dmg", "ai-space-desktop-1.0.0-windows-x64-unsigned.exe", "install.sh"]);
      expect(list[0]!.sha256).toBe(new Bun.CryptoHasher("sha256").update("server").digest("hex"));
      expect(sums(list)).toBe(list.map((a) => `${a.sha256}  ${a.name}\n`).join(""));
      const text = notes({ product: "ai-space", version: "1.0.0", commit: "0123456789abcdef", created: "", artifacts: list });
      expect(text).toContain("AI Space 1.0.0, built from 0123456789ab");
      expect(text).toContain("**not signed**");
      expect(text).toContain("| `ai-space-1.0.0-linux-x64.tar.gz` | AI Space (the service and its web panel) for Linux");
      expect(text).toContain("| `ai-space-1.0.0-windows-x64.tar.gz` | AI Space (the service and its web panel) for Windows");
      expect(text).toContain("<dir>\\install.ps1");
      expect(text).toContain("| `ai-space-desktop-1.0.0-linux-x64.tar.gz` | AI Space Desktop for Linux, unpacked");
      expect(text).toContain("| `ai-space-desktop-1.0.0-windows-x64-unsigned.exe` | AI Space Desktop for Windows 10 and 11: the installer");
      expect(text).toContain("| `ai-space-desktop-1.0.0-macos-arm64-unsigned.dmg` | AI Space Desktop for Mac, **not signed**");
      expect(text).not.toContain("| |");
      expect(text).toContain("bash <dir>/install.sh");
      expect(text).toContain("curl -fsSL https://ai-space.me/install.sh | bash");
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});

describe("stable download names", () => {
  test("drop the version (and -unsigned) from AI Space Desktop files only", () => {
    expect(stableName("ai-space-desktop-0.3.0-macos-arm64-unsigned.dmg")).toBe("ai-space-desktop-macos-arm64.dmg");
    expect(stableName("ai-space-desktop-0.3.0-macos-arm64.dmg")).toBe("ai-space-desktop-macos-arm64.dmg");
    expect(stableName("ai-space-desktop-1.2.3-dev.abc1234-windows-arm64.exe")).toBe("ai-space-desktop-windows-arm64.exe");
    expect(stableName("ai-space-desktop-0.3.0-linux-x64.tar.gz")).toBe("ai-space-desktop-linux-x64.tar.gz");
    expect(stableName("ai-space-desktop-0.3.0-linux-arm64.AppImage")).toBe("ai-space-desktop-linux-arm64.AppImage");
    expect(stableName("ai-space-desktop-0.3.0-macos-x64-unsigned.zip")).toBe("ai-space-desktop-macos-x64.zip");
    expect(stableName("ai-space-desktop-electron-0.3.0-macos-arm64.dmg")).toBeUndefined();
    expect(stableName("ai-space-desktop-macos-arm64.dmg")).toBeUndefined();
    expect(stableName("ai-space-0.3.0-linux-x64.tar.gz")).toBeUndefined();
    expect(stableName("install.sh")).toBeUndefined();
  });

  test("are copies listed in SHA256SUMS that the installers' Server patterns never pick", async () => {
    const dir = await mkdtemp(join(tmpdir(), "space-stable-"));
    try {
      await Bun.write(join(dir, "ai-space-1.0.0-macos-arm64.tar.gz"), "server");
      await Bun.write(join(dir, "ai-space-desktop-1.0.0-macos-arm64-unsigned.dmg"), "mac");
      await Bun.write(join(dir, "ai-space-desktop-1.0.0-windows-x64.exe"), "win");
      expect(await addStableNames(dir)).toEqual(["ai-space-desktop-macos-arm64.dmg", "ai-space-desktop-windows-x64.exe"]);
      expect(await Bun.file(join(dir, "ai-space-desktop-macos-arm64.dmg")).text()).toBe("mac");
      const list = await artifacts(dir);
      const text = notes({ product: "ai-space", version: "1.0.0", commit: "0123456789abcdef", created: "", artifacts: list });
      expect(text).toContain("| `ai-space-desktop-macos-arm64.dmg` | The same file as `ai-space-desktop-1.0.0-macos-arm64-unsigned.dmg`");
      expect(text).not.toContain("| |");
      // release/get.sh and get.ps1 look for ai-space-(server-)?<digit>…-<os>-<arch>.tar.gz
      const server = sums(list).split("\n").filter((l) => /  ai-space-(server-)?[0-9][^ ]*-[a-z]+-[a-z0-9]+\.tar\.gz$/.test(l));
      expect(server.map((l) => l.split("  ")[1])).toEqual(["ai-space-1.0.0-macos-arm64.tar.gz"]);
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
    expect(electronFileName({ ...one, os: "windows", ext: ".exe" })).toBe("ai-space-desktop-1.2.3-windows-arm64-unsigned.exe");
    expect(electronFileName({ ...one, version: "1.2.3-dev.abc1234", os: "windows", ext: ".exe", signed: true })).toBe("ai-space-desktop-1.2.3-dev.abc1234-windows-arm64.exe");
    // Linux has no signing to leave out.
    expect(electronFileName({ ...one, os: "linux", ext: ".AppImage" })).toBe("ai-space-desktop-1.2.3-linux-arm64.AppImage");
    expect(electronOs("darwin")).toBe("macos");
    expect(electronOs("win32")).toBe("windows");
    expect(() => electronOs("freebsd")).toThrow();
  });

  test("are signed from the release's secrets, and a Mac identity needs notarization", () => {
    expect(signing("macos", {})).toEqual({ signed: false, env: {} });
    expect(signing("macos", { SIGN_IDENTITY: "-" }).signed).toBe(false);
    expect(() => signing("macos", { SIGN_IDENTITY: "Developer ID Application: A (T)" })).toThrow(/must be notarized/);
    const mac = signing("macos", { SIGN_IDENTITY: "Developer ID Application: A B (TEAM123)", APPLE_ID: "a@b", APPLE_TEAM_ID: "TEAM123", APPLE_APP_PASSWORD: "pw", RUNNER_TEMP: "/t" });
    expect(mac).toEqual({ signed: true, env: { CSC_NAME: "A B (TEAM123)", APPLE_ID: "a@b", APPLE_TEAM_ID: "TEAM123", APPLE_APP_SPECIFIC_PASSWORD: "pw", CSC_KEYCHAIN: join("/t", "release.keychain-db") } });
    expect(signing("windows", {}).signed).toBe(false);
    expect(signing("windows", { WIN_CSC_LINK: "base64" }).signed).toBe(true);
    expect(signing("linux", { SIGN_IDENTITY: "x" }).signed).toBe(false);
  });

  test("get the stable names the download links use", async () => {
    const dir = await mkdtemp(join(tmpdir(), "space-electron-desktop-"));
    try {
      const files = ["ai-space-1.0.0-linux-x64.tar.gz", "ai-space-desktop-1.0.0-macos-arm64.dmg", "ai-space-desktop-1.0.0-macos-arm64.zip", "ai-space-desktop-1.0.0-macos-x64.dmg", "ai-space-desktop-1.0.0-macos-x64.zip", "ai-space-desktop-1.0.0-windows-x64-unsigned.exe", "ai-space-desktop-1.0.0-windows-arm64-unsigned.exe", "ai-space-desktop-1.0.0-linux-x64.AppImage", "ai-space-desktop-1.0.0-linux-x64.tar.gz", "ai-space-desktop-1.0.0-linux-arm64.AppImage", "ai-space-desktop-1.0.0-linux-arm64.tar.gz"];
      for (const n of files) await Bun.write(join(dir, n), n);
      expect(await addStableNames(dir)).toEqual([
        "ai-space-desktop-linux-arm64.AppImage",
        "ai-space-desktop-linux-arm64.tar.gz",
        "ai-space-desktop-linux-x64.AppImage",
        "ai-space-desktop-linux-x64.tar.gz",
        "ai-space-desktop-macos-arm64.dmg",
        "ai-space-desktop-macos-arm64.zip",
        "ai-space-desktop-macos-x64.dmg",
        "ai-space-desktop-macos-x64.zip",
        "ai-space-desktop-windows-arm64.exe",
        "ai-space-desktop-windows-x64.exe",
      ]);
      const list = await artifacts(dir);
      const text = notes({ product: "ai-space", version: "1.0.0", commit: "0123456789abcdef", created: "", artifacts: list });
      expect(text).toContain("| `ai-space-desktop-1.0.0-macos-arm64.dmg` | AI Space Desktop for Mac: signed and notarized");
      expect(text).toContain("| `ai-space-desktop-1.0.0-windows-x64-unsigned.exe` | AI Space Desktop for Windows 10 and 11: the installer, for the user without administrator rights, **not signed**");
      expect(text).toContain("| `ai-space-desktop-1.0.0-linux-x64.tar.gz` | AI Space Desktop for Linux, unpacked: unpack, then run `ai-space` in it");
      expect(text).toContain("| `ai-space-desktop-1.0.0-linux-x64.AppImage` | AI Space Desktop for Linux: one file");
      expect(text).toContain("| `ai-space-desktop-windows-x64.exe` | The same file as `ai-space-desktop-1.0.0-windows-x64-unsigned.exe`");
      expect(text).not.toContain("GTK desktops");
      expect(text).not.toContain("| |");
      // The installers still find only the Server archive.
      const server = sums(list).split("\n").filter((l) => /  ai-space-(server-)?[0-9][^ ]*-[a-z]+-[a-z0-9]+\.tar\.gz$/.test(l));
      expect(server.map((l) => l.split("  ")[1])).toEqual(["ai-space-1.0.0-linux-x64.tar.gz"]);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});
