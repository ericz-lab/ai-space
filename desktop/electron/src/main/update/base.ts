/**
 * The last archive an update came as, kept with its block map in the client's cache folder, so the next
 * one fetches only what is new since (docs/electron-desktop.md#updates). Losing it costs a whole download.
 */
import { copyFile, mkdir, readFile, rename, rm, stat } from "node:fs/promises";
import { join } from "node:path";
import { type Blocks, bytesOf, readBlocks } from "../../core/blockmap.ts";
import { needRoom } from "./installer.ts";

export class Base {
  readonly file: string;
  private readonly map: string;

  constructor(private readonly dir: string) {
    this.file = join(dir, "base");
    this.map = join(dir, "base.blockmap");
  }

  /** Its blocks, when both are there and of one size. */
  async blocks(): Promise<Blocks | null> {
    try {
      const b = readBlocks(await readFile(this.map));
      return b && (await stat(this.file)).size === bytesOf(b) ? b : null;
    } catch {
      return null;
    }
  }

  /** Takes over a downloaded archive and its map. The map comes last: without one the file is not looked at. */
  async keep(file: string, map: string): Promise<void> {
    try {
      await this.drop();
      await mkdir(this.dir, { recursive: true });
      await rename(file, this.file).catch(async () => {
        // Another volume than the client's.
        await needRoom(this.dir, (await stat(file)).size * 2);
        await copyFile(file, this.file);
      });
      await copyFile(map, this.map);
    } catch {
      await this.drop();
    }
  }

  private async drop(): Promise<void> {
    for (const f of [this.map, this.file]) await rm(f, { force: true }).catch(() => {});
  }
}
