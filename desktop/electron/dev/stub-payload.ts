/**
 * A stand-in for the Server the client carries, for the screenshots and driven flows: a payload
 * folder (payload.json + a tar.gz, as release/server.ts lays it out) whose `runtime/bun` answers
 * `space service info --json` with the file `$AI_SPACE_SHOT_INFO` names, and whose `install.sh`
 * prints the real installer's first step line and then waits; and an installed release's program
 * directory with the same stub (`stubRelease`). Nothing in it installs or starts anything.
 * POSIX shells only (the screenshots run on macOS and Linux).
 */
import { chmod, mkdir, mkdtemp, rm } from "node:fs/promises";
import { join } from "node:path";
import release from "../../../package.json";

/**
 * `bun` of a release tree. `space service start` writes a line to the file `$AI_SPACE_SHOT_START` names
 * (the harness then brings the fake Space up, or not) and fails as launchd does with
 * `$AI_SPACE_SHOT_START_FAILS`.
 */
const STUB_BUN = `#!/bin/sh
case "$*" in
  *"service start"*)
    [ -n "$AI_SPACE_SHOT_START_FAILS" ] && { echo "Bootstrap failed: 5: Input/output error" >&2; exit 1; }
    echo start >> "$AI_SPACE_SHOT_START"
    echo '{"ok":true}' ;;
  *) cat "$AI_SPACE_SHOT_INFO" ;;
esac
`;

async function writeBun(tree: string): Promise<void> {
  await mkdir(join(tree, "runtime"), { recursive: true });
  await Bun.write(join(tree, "runtime", "bun"), STUB_BUN);
  await chmod(join(tree, "runtime", "bun"), 0o755);
}

/** A release's program directory, as far as the client runs it: `<prefix>/current/runtime/bun`. */
export async function stubRelease(prefix: string): Promise<void> {
  await writeBun(join(prefix, "current"));
}

export async function stubPayload(dir: string, o: { version?: string; install?: string } = {}): Promise<string> {
  const version = o.version ?? release.version;
  const name = `ai-space-${version}-macos-arm64`;
  const stage = await mkdtemp(join(dir, "stage-"));
  const tree = join(stage, name);
  await writeBun(tree);
  await Bun.write(join(tree, "RELEASE.json"), JSON.stringify({ product: "ai-space", version, commit: "shot" }));
  await Bun.write(join(tree, "install.sh"), o.install ?? `#!/bin/bash\necho "ai-space ${version} (shot) in $HOME/.local/share/ai-space/releases/${version}"\nsleep 8\nexit 1\n`);
  const out = join(dir, "payload");
  await mkdir(out, { recursive: true });
  const file = `${name}.tar.gz`;
  await Bun.$`tar -czf ${join(out, file)} -C ${stage} ${name}`.quiet();
  await rm(stage, { recursive: true, force: true });
  const bytes = await Bun.file(join(out, file)).bytes();
  await Bun.write(join(out, "payload.json"), JSON.stringify({ product: "ai-space", version, commit: "shot", os: "macos", arch: "arm64", file, sha256: new Bun.CryptoHasher("sha256").update(bytes).digest("hex"), size: bytes.byteLength, bun: Bun.version }));
  return out;
}
