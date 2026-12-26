/**
 * The Linux client's update, for a client that runs from an AppImage (docs/electron-desktop.md#updates):
 * the new file made executable beside it, started once unseen, and renamed over it by
 * native/posix/swap.sh once the client has quit. The unpacked tarball is not touched: it says that a newer
 * version is there, with the link.
 */
import { chmod, mkdir, rename, stat } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import type { Copy, Pending } from "../../core/update.ts";
import { discard, type HandOver, type Installer, leave, mayWrite, PATIENCE, probe, type Staged, stageOf, swapArgs } from "./installer.ts";
import type { Records } from "./record.ts";

export type AppImageOptions = { packaged: boolean; version: string; /** `$APPIMAGE`: the file that runs; absent for the tarball. */ file?: string; program: string; script: string; env?: NodeJS.ProcessEnv };

/** The environment without what the running AppImage put there: the next one sets its own. */
export function outerEnv(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const { APPIMAGE: _a, APPDIR: dir, ARGV0: _b, OWD: _c, ...rest } = env;
  if (!dir) return rest;
  // Its own folders in front of the search paths (AppRun) are of a mount that goes with it.
  for (const k of ["PATH", "XDG_DATA_DIRS", "LD_LIBRARY_PATH", "GSETTINGS_SCHEMA_DIR"]) {
    const kept = rest[k]?.split(":").filter((p) => p && !p.startsWith(dir)).join(":");
    if (kept) rest[k] = kept;
    else delete rest[k];
  }
  return rest;
}

export class AppImageInstaller implements Installer {
  readonly stage: string;
  readonly room = 1.1;
  private readonly path: string;
  private readonly env: NodeJS.ProcessEnv;

  constructor(private readonly o: AppImageOptions) {
    this.path = o.file ?? o.program;
    this.stage = stageOf(this.path);
    this.env = outerEnv(o.env ?? process.env);
  }

  async copy(): Promise<Copy> {
    return { packaged: this.o.packaged, version: this.o.version, platform: "linux", path: this.path, appImage: !!this.o.file, installed: true, writable: await mayWrite(dirname(this.path)) };
  }

  /** Linux has no signature of a team: the release's SHA-256 is what a file is checked against. */
  async team(): Promise<boolean> {
    return false;
  }

  private at(version: string): string {
    return join(this.stage, version, basename(this.path));
  }

  async prepare(file: string, version: string): Promise<Staged> {
    const path = this.at(version);
    await discard(dirname(path));
    try {
      await mkdir(dirname(path), { recursive: true });
      await rename(file, path);
      await chmod(path, 0o755);
      await probe(path, version, this.env);
      return { version, path };
    } catch (e) {
      await discard(dirname(path));
      throw e;
    }
  }

  async found(version: string): Promise<Staged | null> {
    const path = this.at(version);
    return (await stat(path).catch(() => null))?.isFile() ? { version, path } : null;
  }

  pending(from: string, staged: Staged): Pending {
    return { from, to: staged.version, installed: this.path, previous: join(this.stage, "previous"), starts: 0 };
  }

  handOver(staged: Staged, records: Records, o: HandOver): void {
    this.swap(staged.path, join(this.stage, "previous"), records, o, PATIENCE);
  }

  undo(p: Pending, records: Records, o: HandOver): void {
    this.swap(p.previous, join(this.stage, "failed"), records, o, 0);
  }

  private swap(next: string, previous: string, records: Records, o: HandOver, patience: number): void {
    const args = o.hidden ? [...o.args, "--hidden"] : o.args;
    leave("/bin/sh", swapArgs({ script: records.begin(this.o.script), pid: o.pid, installed: this.path, next, previous, records, patience, launch: o.restart ? "exec" : "none", args }), this.env);
  }
}
