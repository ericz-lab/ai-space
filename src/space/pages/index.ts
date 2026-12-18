/**
 * W-Pages, built in (docs/pages.md): static pages published on this machine, each at its own address,
 * with versions and rollback, kinds, comments, and a conversation that changes a page. Its tables are
 * in the Space's database (`pages_*`), its files under `<workspace>/data/pages/`, its routes on the
 * Server's port, and the published pages on a second listener of their own, on loopback only.
 */
import type { Database } from "bun:sqlite";
import { apiRoutes } from "./api.ts";
import { type AgentRouteTable, inProcessFetch, spaceClient } from "./agents.ts";
import { Conversations } from "./chat.ts";
import { type Config, loadConfig } from "./config.ts";
import { DiskObjects } from "./objects.ts";
import { machinesHandler, type PagesPeers, peerPreview, peerPreviewHandler } from "./peers.ts";
import { previewRoutes } from "./preview.ts";
import { siteHandler } from "./sites.ts";
import { Store } from "./store.ts";

export type PagesOptions = {
  db: Database;
  /** `<workspace>/data`. */
  data: string;
  /** The Server's port: the pages listener defaults to it + 3. */
  serverPort: number;
  env?: Record<string, string | undefined>;
  /** The agents' route table (agents/api.ts), called in process as the owner. */
  agentRoutes: AgentRouteTable;
  /** The other machines whose pages are shown here (peers/hub.ts). */
  peers?: PagesPeers;
  log?: (line: string) => void;
};

export class Pages {
  readonly config: Config;
  readonly store: Store;
  readonly chat: Conversations;
  readonly routes: ReturnType<typeof apiRoutes>;
  /** What a hub may read of these pages, for peers/serve.ts: the read routes above, and the preview. */
  readonly peerRoutes: ReturnType<typeof apiRoutes>;
  private server: ReturnType<typeof Bun.serve> | null = null;
  private readonly log: (line: string) => void;
  private readonly explicitPort: boolean;
  private readonly explicitUrl: boolean;

  constructor(opts: PagesOptions) {
    const env = opts.env ?? process.env;
    this.log = opts.log ?? ((l) => console.log(l));
    this.config = loadConfig(opts.data, opts.serverPort, env);
    this.explicitPort = Boolean(env.SPACE_PAGES_PORT?.trim());
    this.explicitUrl = Boolean(env.SPACE_PAGES_PUBLIC_URL?.trim());
    this.store = new Store(opts.db, new DiskObjects(this.config.objectsDir), this.config);
    const space = spaceClient("http://space.local", "", inProcessFetch(opts.agentRoutes));
    this.chat = new Conversations({ store: this.store, config: this.config, space });
    this.routes = {
      ...apiRoutes({ store: this.store, config: this.config, chat: this.chat, wpagesData: `${opts.data}/wpages` }),
      ...previewRoutes({ store: this.store, ...(opts.peers ? { peer: peerPreview(opts.peers) } : {}) }),
      "/api/pages/machines": { GET: machinesHandler(opts.peers) },
    };
    this.peerRoutes = { ...this.routes, "/api/peer/pages/preview/*": { GET: peerPreviewHandler(this.store) } };
  }

  /**
   * The pages listener on 127.0.0.1, and the turns that were going when the Server stopped attached
   * again. The default port taken by something else: any free port, and the addresses follow it.
   */
  start(): void {
    const n = this.chat.resume();
    if (n) this.log(`[pages] attaching again to ${n} running conversation turn(s)`);
    const port = this.config.sitePort;
    if (port === null) {
      this.log("[pages] SPACE_PAGES_PORT=off: published pages are not served");
      return;
    }
    const fetch = siteHandler(this.store, this.config);
    try {
      this.server = Bun.serve({ hostname: "127.0.0.1", port, fetch });
    } catch (e) {
      if (this.explicitPort) {
        this.log(`[pages] cannot listen on 127.0.0.1:${port} (SPACE_PAGES_PORT): ${(e as Error).message}; published pages are not served`);
        return;
      }
      this.server = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch });
      this.log(`[pages] 127.0.0.1:${port} is taken; pages are served on :${this.server.port} until it is free (set SPACE_PAGES_PORT to keep one)`);
    }
    this.config.sitePort = this.server.port ?? port;
    if (!this.explicitUrl) this.config.publicUrl = `http://127.0.0.1:${this.config.sitePort}`;
  }

  stop(): void {
    void this.server?.stop(true);
    this.server = null;
  }
}
