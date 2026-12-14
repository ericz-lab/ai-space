/**
 * Where releases are published and what a Server archive is called (docs/release.md): one copy for
 * the release builds (`release/server.ts`, `manifest.ts`, `mirror.ts`) and `space upgrade`
 * (src/cli/service.ts), which may not import `release/`. It imports nothing.
 *
 * `release/get.sh` and `release/get.ps1` keep their own copies of the repository and the mirror:
 * they run before Bun is there. `release-names.test.ts` checks that they still agree.
 */

/** The GitHub repository whose releases these are. */
export const RELEASE_REPO = "ericz-lab/ai-space";
/** The host of the R2 mirror. */
export const MIRROR_HOST = "bucket.ai-space.me";
/** The mirror of the releases: `latest/` and `v<version>/`. */
export const RELEASE_MIRROR = `https://${MIRROR_HOST}/releases`;

/** The system in an archive's name and RELEASE.json: `linux`, `macos` or `windows`, from Node's platform. */
export const releaseOs = (platform: string = process.platform): string => (platform === "darwin" ? "macos" : platform === "win32" ? "windows" : platform);

/** A Server archive's name without `.tar.gz`, which is also its top directory: `ai-space-<version>-<os>-<arch>`. */
export function serverArchiveStem(version: string, os: string, arch: string): string {
  return `ai-space-${version}-${os}-${arch}`;
}

/** A Server archive's file name; groups 1 to 3 are the version, the system and the CPU. */
export const SERVER_ARCHIVE = /^ai-space-(\d[^-]*(?:-[0-9A-Za-z.]+)?)-(macos|windows|linux)-(x64|arm64)\.tar\.gz$/;
