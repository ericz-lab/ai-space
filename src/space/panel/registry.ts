import { join } from "node:path";
import type { Manifest } from "../manifest/manifest.ts";

/**
 * The apps ai-space currently knows: every manifest that passed validation on
 * boot or on a later sync, keyed by app name. The panel reads its lists from
 * here; the scheduler, storage and notify services keep their own state and
 * are synced by the entry point when a manifest changes.
 */

export type RegisteredApp = {
  manifest: Manifest;
  /**
   * True when the directory holds nothing but the manifest and its assets:
   * no service and no git repository. Such apps are owned by the panel (it
   * created them from a link) and may be deleted from it.
   */
  manifestOnly: boolean;
  registeredAt: number;
  /**
   * The loopback form of a public `url` (router/app-url.ts `loopbackUrl`), for a viewer at this machine
   * (docs/router.md#a-viewer-on-this-machine). `manifest.url` stays the public one: whatever is stored,
   * sent to another machine or routed uses that.
   */
  localUrl?: string;
  /**
   * For an app that declares an assistant, on a Space whose direct origin can sign a browser in: the panel's open entry
   * (view.ts `openUrl`) for the path of `localUrl`, which a viewer at this machine is given instead, so the page opens on
   * the direct origin with the assistant (docs/router.md#a-viewer-at-this-machine). Unset, the viewer gets `localUrl`.
   */
  localOpen?: string;
};

/**
 * The manifest a viewer sees the app through: with `url` swapped for its local form when `local` and it has one. `open`
 * false keeps the loopback address where a link must be a resource (a card's image) or a page to frame (the Preview tab).
 */
export function manifestFor(entry: RegisteredApp, local: boolean, open = true): Manifest {
  const url = local ? (open && entry.localOpen) || entry.localUrl : undefined;
  return url ? { ...entry.manifest, url } : entry.manifest;
}

export class AppRegistry {
  private readonly apps = new Map<string, RegisteredApp>();

  async set(manifest: Manifest, opts: { localUrl?: string; localOpen?: string } = {}): Promise<RegisteredApp> {
    const manifestOnly = manifest.spec !== 2 && !manifest.service && !(await isDir(join(manifest.dir, ".git")));
    const entry: RegisteredApp = { manifest, manifestOnly, registeredAt: Date.now(), ...(opts.localUrl ? { localUrl: opts.localUrl } : {}), ...(opts.localUrl && opts.localOpen ? { localOpen: opts.localOpen } : {}) };
    this.apps.set(manifest.app, entry);
    return entry;
  }

  remove(app: string): boolean {
    return this.apps.delete(app);
  }

  get(app: string): RegisteredApp | undefined {
    return this.apps.get(app);
  }

  /** Sorted by app name. */
  list(): RegisteredApp[] {
    return [...this.apps.values()].sort((a, b) => a.manifest.app.localeCompare(b.manifest.app));
  }
}

async function isDir(path: string): Promise<boolean> {
  try {
    const { stat } = await import("node:fs/promises");
    return (await stat(path)).isDirectory();
  } catch {
    return false;
  }
}
