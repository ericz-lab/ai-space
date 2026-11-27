/**
 * The client's own log, `<logs>/main.log` (Settings → 高级 → 打开日志文件夹): the key's
 * registration, the hook, speech and send failures, with their kind and status only. Never a
 * credential, never what the person said. Kept under 1 MB: past it the file starts again (the old
 * one is kept once as main.old.log). No Electron here.
 */
import { appendFile, mkdir, rename, stat } from "node:fs/promises";
import { join } from "node:path";

const MAX_BYTES = 1024 * 1024;

export class FileLog {
  private queue: Promise<void> = Promise.resolve();
  constructor(readonly dir: string) {}

  get file() {
    return join(this.dir, "main.log");
  }

  line(text: string): void {
    const entry = `${new Date().toISOString()} ${text.replace(/[\r\n]+/g, " ").slice(0, 500)}\n`;
    this.queue = this.queue
      .then(async () => {
        await mkdir(this.dir, { recursive: true });
        const size = await stat(this.file).then((s) => s.size).catch(() => 0);
        if (size > MAX_BYTES) await rename(this.file, join(this.dir, "main.old.log")).catch(() => {});
        await appendFile(this.file, entry);
      })
      .catch(() => {});
  }
}
