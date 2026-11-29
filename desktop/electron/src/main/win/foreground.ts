/**
 * Windows: runs native/win32/foreground.ps1 (copied to dist/native/win32 by build.ts) while a hold
 * key is on, and reports when an elevated window comes to the front (src/shared/win-foreground.ts):
 * the key hook cannot see the keys then. PowerShell 5.1 is part of every Windows 10 and 11; the
 * script compiles a few lines of C# for the system calls it reads, so nothing native ships with
 * the client. It stops when the keys go off or the client quits (its standard input closes).
 */
import { type ChildProcess, spawn } from "node:child_process";
import { join } from "node:path";
import { ElevationWatch, parseForegroundLine } from "../../shared/win-foreground.ts";

export type ForegroundEvents = {
  /** An elevated window is in front (`blocked`), or no longer; `notify` the first time for that process. */
  onChange: (blocked: { pid: number; exe: string } | null, notify: boolean) => void;
  log: (line: string) => void;
};

export class ForegroundWatch {
  private p: ChildProcess | null = null;
  private readonly watch = new ElevationWatch();

  constructor(
    private readonly distDir: string,
    private readonly e: ForegroundEvents,
  ) {}

  get blocked() {
    return this.watch.blocked;
  }
  get elevatedSelf() {
    return this.watch.elevatedSelf;
  }
  get running() {
    return !!this.p;
  }

  start(): void {
    if (this.p || process.platform !== "win32") return;
    // In a package the folder is unpacked beside app.asar (package.ts): PowerShell cannot read inside it.
    const script = join(this.distDir, "native", "win32", "foreground.ps1").replace(/app\.asar([\\/])/, "app.asar.unpacked$1");
    const p = spawn("powershell.exe", ["-NoLogo", "-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-File", script], { stdio: ["pipe", "pipe", "pipe"], windowsHide: true });
    this.p = p;
    let rest = "";
    p.stdout?.on("data", (b: Buffer) => {
      const lines = (rest + b.toString("utf8")).split(/\r?\n/);
      rest = lines.pop() ?? "";
      for (const line of lines) {
        const l = parseForegroundLine(line);
        if (!l) continue;
        if (l.kind === "self") this.e.log(`voice: this client runs ${l.elevated ? "elevated" : "not elevated"}`);
        const r = this.watch.feed(l, process.pid);
        if (r.changed) this.e.onChange(this.watch.blocked, r.notify);
      }
    });
    p.stderr?.on("data", (b: Buffer) => this.e.log(`voice: foreground watch: ${b.toString("utf8").trim().slice(0, 300)}`));
    p.on("error", (err) => this.e.log(`voice: the foreground watch did not start: ${err.message}`));
    p.on("exit", (code) => {
      if (this.p === p) this.p = null;
      if (code) this.e.log(`voice: the foreground watch ended (${code})`);
    });
  }

  stop(): void {
    const p = this.p;
    this.p = null;
    if (!p) return;
    p.stdin?.end();
    setTimeout(() => {
      if (p.exitCode === null) p.kill();
    }, 1500).unref?.();
  }
}
