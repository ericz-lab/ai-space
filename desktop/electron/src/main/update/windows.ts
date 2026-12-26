/**
 * The Windows client's update (docs/electron-desktop.md#updates): the release's own installer (NSIS,
 * for the user, no administrator), run silently once the client has quit, into the folder the client is
 * in. A signed client takes only an installer of the same publisher. An installer replaces the files in
 * place, so there is no version before to put back.
 */
import { mkdir, rename, rm, stat } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import { type Copy, type Pending, samePublisher } from "../../core/update.ts";
import { NotOurs } from "./errors.ts";
import { type HandOver, type Installer, leave, mayWrite, run, type Staged } from "./installer.ts";
import type { Records } from "./record.ts";

export type WindowsOptions = { packaged: boolean; version: string; program: string; /** The client's cache folder: an installer waits there. */ cache: string; run?: typeof run };

const ASK = "$ErrorActionPreference='Stop'; foreach ($p in $env:AI_SPACE_OWN, $env:AI_SPACE_NEXT) { $s = Get-AuthenticodeSignature -LiteralPath $p; \"$($s.Status)|$($s.SignerCertificate.Subject)\" }";

/** electron-builder's installer, told that it updates: silent, over the folder it finds in the registry, and starting the client again when asked. */
export const installerArgs = (restart: boolean): string[] => ["--updated", "/S", ...(restart ? ["--force-run"] : [])];

export class WindowsInstaller implements Installer {
  readonly stage: string;
  /** The installer, and what it unpacks. */
  readonly room = 4;
  private readonly home: string;

  constructor(private readonly o: WindowsOptions) {
    this.home = dirname(o.program);
    this.stage = join(o.cache, "update");
  }

  async copy(): Promise<Copy> {
    const name = basename(this.o.program).replace(/\.exe$/i, "");
    const installed = !!(await stat(join(this.home, `Uninstall ${name}.exe`)).catch(() => null));
    return { packaged: this.o.packaged, version: this.o.version, platform: "win32", path: this.home, appImage: false, installed, writable: await mayWrite(this.home) };
  }

  /** The names say `-unsigned` until there is a certificate; a signed client's own is asked in `prepare`. */
  private async sign(next: string): Promise<boolean> {
    const powershell = join(process.env.SystemRoot ?? "C:\\Windows", "System32", "WindowsPowerShell", "v1.0", "powershell.exe");
    const r = await (this.o.run ?? run)(powershell, ["-NoProfile", "-NonInteractive", "-Command", ASK], { env: { ...process.env, AI_SPACE_OWN: this.o.program, AI_SPACE_NEXT: next } });
    return r.code === 0 && samePublisher(r.out);
  }

  async signed(): Promise<boolean> {
    return false;
  }

  private at(version: string): string {
    return join(this.stage, version, "install.exe");
  }

  async prepare(file: string, version: string): Promise<Staged> {
    const path = this.at(version);
    await rm(dirname(path), { recursive: true, force: true });
    await mkdir(dirname(path), { recursive: true });
    await rename(file, path);
    if (await this.sign(path)) return { version, path };
    await rm(dirname(path), { recursive: true, force: true }).catch(() => {});
    throw new NotOurs("signer", "not signed by the publisher of the running client");
  }

  async found(version: string): Promise<Staged | null> {
    const path = this.at(version);
    return (await stat(path).catch(() => null))?.isFile() && (await this.sign(path)) ? { version, path } : null;
  }

  pending(from: string, staged: Staged): Pending {
    return { from, to: staged.version, installed: this.home, previous: "", starts: 0 };
  }

  handOver(staged: Staged, _records: Records, o: HandOver): void {
    leave(staged.path, installerArgs(o.restart));
  }
}
