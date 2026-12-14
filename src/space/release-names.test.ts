import { expect, test } from "bun:test";
import { join } from "node:path";
import { MIRROR_HOST, RELEASE_MIRROR, RELEASE_REPO, SERVER_ARCHIVE, releaseOs, serverArchiveStem } from "./release-names.ts";

const RELEASE = join(import.meta.dir, "..", "..", "release");

test("an archive's name is the one the release manifest recognises", () => {
  for (const os of ["linux", "macos", "windows"]) {
    for (const arch of ["x64", "arm64"]) {
      for (const version of ["1.2.3", "0.4.13-dev.1"]) {
        const m = SERVER_ARCHIVE.exec(`${serverArchiveStem(version, os, arch)}.tar.gz`);
        expect(m?.slice(1)).toEqual([version, os, arch]);
      }
    }
  }
  expect(SERVER_ARCHIVE.test("ai-space-desktop-0.3.0-linux-x64.tar.gz")).toBe(false);
  expect(SERVER_ARCHIVE.test("ai-space-1.2.3-freebsd-x64.tar.gz")).toBe(false);
});

test("the system as an archive names it", () => {
  expect([releaseOs("darwin"), releaseOs("win32"), releaseOs("linux")]).toEqual(["macos", "windows", "linux"]);
});

// get.sh and get.ps1 run before Bun is there, so they keep copies of their own.
test("the one-command installers name the same repository and mirror", async () => {
  expect(RELEASE_MIRROR).toBe(`https://${MIRROR_HOST}/releases`);
  const sh = await Bun.file(join(RELEASE, "get.sh")).text();
  expect(sh).toContain(`\nREPO="${RELEASE_REPO}"\n`);
  expect(sh).toContain(`\nMIRROR="${RELEASE_MIRROR}"\n`);
  const ps1 = await Bun.file(join(RELEASE, "get.ps1")).text();
  expect(ps1).toContain(`$repo = '${RELEASE_REPO}'`);
  expect(ps1).toContain(`$mirror = '${RELEASE_MIRROR}'`);
});
