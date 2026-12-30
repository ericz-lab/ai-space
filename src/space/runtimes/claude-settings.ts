import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

/**
 * The `--settings` of a Claude Code process on the built-in model gateway, as a file: they hold the
 * token issued for that process, and an argument is readable by every user of the machine (`ps`). One
 * file per process, 0600 in a 0700 directory of the Space's `run/`, there for as long as the process
 * runs; what a Server that was killed left behind goes at the next boot, when its tokens are dead too.
 */
export class ClaudeSettingsFiles {
  private ready: string | undefined;

  /** `dir` is this Space's own; without one (tests, small tools) a fresh temporary directory serves. */
  constructor(private readonly dir?: string) {}

  write(settings: string): { path: string; remove(): void } {
    // Made again when it is gone: `run/` may be cleaned under a running Server.
    if (this.dir) mkdirSync(this.dir, { recursive: true, mode: 0o700 });
    this.ready ??= this.dir ?? mkdtempSync(join(tmpdir(), "ai-space-claude-settings-"));
    chmodSync(this.ready, 0o700);
    const path = join(this.ready, `${crypto.randomUUID()}.json`);
    writeFileSync(path, settings, { mode: 0o600, flag: "wx" });
    return { path, remove: () => rmSync(path, { force: true }) };
  }

  /** At boot, before the first process starts. */
  sweep(): void {
    if (this.dir) rmSync(this.dir, { recursive: true, force: true });
  }
}
