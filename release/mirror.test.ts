import { describe, expect, test } from "bun:test";
import { join } from "node:path";
import { LAST, LATEST_CACHE, deletions, isTag, latestName, latestPlan, ordered, typeOf } from "./mirror.ts";
import { RELEASE_FILES } from "./manifest.ts";

/** A release as release.yml publishes it from now on: every file once, under its versioned name. */
const RELEASE = [
  "install.ps1",
  "SHA256SUMS",
  "ai-space-desktop-0.5.0-macos-arm64.dmg",
  "ai-space-desktop-0.5.0-macos-x64.dmg",
  "ai-space-desktop-0.5.0-windows-x64-unsigned.exe",
  "ai-space-desktop-0.5.0-linux-x64.AppImage",
  "ai-space-desktop-0.5.0-linux-x64.tar.gz",
  "ai-space-desktop-0.5.0-linux-arm64.AppImage",
  "ai-space-desktop-0.5.0-linux-arm64.tar.gz",
  "manifest.json",
  ...["linux-x64", "linux-arm64", "macos-arm64", "macos-x64", "windows-x64"].map((t) => `ai-space-0.5.0-${t}.tar.gz`),
  "install.sh",
];

describe("the R2 mirror", () => {
  test("uploads and copies the big files first, then SHA256SUMS and manifest.json, the installers last", () => {
    const o = ordered(RELEASE);
    expect(o.length).toBe(RELEASE.length);
    expect(o.slice(-4)).toEqual(LAST);
    expect(LAST).toEqual(["SHA256SUMS", "manifest.json", "install.sh", "install.ps1"]);
    expect(o.slice(0, -4).every((n) => /\.(dmg|exe|AppImage|tar\.gz)$/.test(n))).toBe(true);
  });

  test("latest/ holds the big files under the names without the version, the rest under their own", () => {
    const plan = latestPlan(RELEASE);
    expect(plan.map((c) => c.to).sort()).toEqual([...RELEASE_FILES.filter((n) => !LAST.includes(n)), ...LAST].sort());
    expect(plan).toContainEqual({ from: "ai-space-desktop-0.5.0-windows-x64-unsigned.exe", to: "ai-space-desktop-windows-x64.exe" });
    expect(plan).toContainEqual({ from: "ai-space-0.5.0-macos-arm64.tar.gz", to: "ai-space-server-macos-arm64.tar.gz" });
    expect(plan.slice(-4)).toEqual(LAST.map((n) => ({ from: n, to: n })));
    expect(latestName("SHA256SUMS")).toBe("SHA256SUMS");
  });

  test("a release up to 0.4.1, which carried the names without the version too, is copied once per name", () => {
    const old = ["ai-space-desktop-0.4.1-macos-arm64-unsigned.zip", "ai-space-desktop-macos-arm64.zip", "ai-space-desktop-0.4.1-windows-arm64-unsigned.exe", "ai-space-desktop-windows-arm64.exe", "ai-space-0.4.1-linux-x64.tar.gz", "ai-space-server-linux-x64.tar.gz", "SHA256SUMS"];
    const plan = latestPlan(old);
    expect(plan.map((c) => c.to)).toEqual(["ai-space-server-linux-x64.tar.gz", "ai-space-desktop-macos-arm64.zip", "ai-space-desktop-windows-arm64.exe", "SHA256SUMS"]);
  });

  test("removes latest/'s files of an older release and every other version, nothing else", () => {
    const plan = latestPlan(RELEASE);
    const keys = [
      "releases/latest/ai-space-desktop-macos-arm64.dmg",
      "releases/latest/ai-space-desktop-macos-arm64.zip",
      "releases/latest/ai-space-desktop-windows-arm64.exe",
      "releases/latest/ai-space-0.4.1-linux-x64.tar.gz",
      "releases/latest/SHA256SUMS",
      "releases/v0.5.0/ai-space-0.5.0-linux-x64.tar.gz",
      "releases/v0.4.1/ai-space-0.4.1-linux-x64.tar.gz",
      "releases/v0.4.1/SHA256SUMS",
      "releases/v0.5.0-dev.1/x",
      "releases/index.html",
      "other/file",
    ];
    expect(deletions("v0.5.0", plan, keys)).toEqual([
      "releases/latest/ai-space-desktop-macos-arm64.zip",
      "releases/latest/ai-space-desktop-windows-arm64.exe",
      "releases/latest/ai-space-0.4.1-linux-x64.tar.gz",
      "releases/v0.4.1/ai-space-0.4.1-linux-x64.tar.gz",
      "releases/v0.4.1/SHA256SUMS",
      "releases/v0.5.0-dev.1/x",
    ]);
  });

  test("serves each file with its type, and latest/ with a short cache", () => {
    expect(typeOf("ai-space-0.5.0-linux-x64.tar.gz")).toBe("application/gzip");
    expect(typeOf("ai-space-desktop-macos-arm64.dmg")).toBe("application/x-apple-diskimage");
    expect(typeOf("ai-space-desktop-windows-x64.exe")).toBe("application/vnd.microsoft.portable-executable");
    expect(typeOf("ai-space-desktop-linux-x64.AppImage")).toBe("application/vnd.appimage");
    expect(typeOf("manifest.json")).toBe("application/json");
    expect(typeOf("install.sh")).toBe("text/x-shellscript; charset=utf-8");
    expect(typeOf("install.ps1")).toBe("text/plain; charset=utf-8");
    expect(typeOf("SHA256SUMS")).toBe("text/plain; charset=utf-8");
    expect(LATEST_CACHE).toBe("public, max-age=300");
  });

  test("takes a release tag only", () => {
    expect(isTag("v0.4.1")).toBe(true);
    expect(isTag("v1.0.0-rc.1")).toBe(true);
    expect(isTag("0.4.1")).toBe(false);
    expect(isTag("v0.4")).toBe(false);
    expect(isTag(undefined)).toBe(false);
  });

  test("runs from GitHub when a release is published, or by hand, in the release environment", async () => {
    const workflow = await Bun.file(join(import.meta.dir, "..", ".github", "workflows", "mirror.yml")).text();
    expect(workflow).toContain("types: [published]");
    expect(workflow).toContain("workflow_dispatch:");
    expect(workflow).toContain("environment: release");
    expect(workflow).toContain("bun release/mirror.ts");
    for (const k of ["R2_ACCOUNT_ID", "R2_BUCKET", "R2_ACCESS_KEY_ID", "R2_SECRET_ACCESS_KEY"]) expect(workflow).toContain(`${k}: \${{ secrets.${k} }}`);
  });
});
