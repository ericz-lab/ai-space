/**
 * The connection the client works with now, and the services built on it. The connection is
 * resolved again before each list call (a file read), so a Space that starts later or moves to
 * another port is found without restarting the client. No Electron here.
 */
import { readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { type Connection, type ConnectionSource, resolveConnection } from "./connection.ts";
import { CatalogService } from "./catalog.ts";
import { OrdersService } from "./orders.ts";
import { type FetchLike, SpaceClient } from "./space-client.ts";
import { TeamService } from "./team.ts";
import { RunWatch } from "./watch.ts";

export const envSource =
  (env: Record<string, string | undefined> = process.env): ConnectionSource =>
  () =>
    resolveConnection({ env, homedir: homedir(), readText: (p) => readFile(p, "utf8").catch(() => undefined) });

/**
 * The Space Settings → 设备 names: this computer's (the environment's, as phase 1), or a remote one
 * with its device credential, decrypted only for the request that carries it. `AI_SPACE_URL` in the
 * environment still wins (development, the fake Space).
 */
export function settingsSource(o: {
  env?: Record<string, string | undefined>;
  space: () => { kind: "local" } | { kind: "remote"; url: string; credential?: string };
  decrypt: (sealed: string) => string | undefined;
  local?: ConnectionSource;
}): ConnectionSource {
  const env = o.env ?? process.env;
  const local = o.local ?? envSource(env);
  return async () => {
    if (env.AI_SPACE_URL) return local();
    const s = o.space();
    if (s.kind !== "remote") return local();
    const host = new URL(s.url).hostname;
    const sealed = s.credential;
    return { baseUrl: s.url, bearer: async () => (sealed ? o.decrypt(sealed) : undefined), local: host === "127.0.0.1" || host === "localhost" || host === "[::1]" };
  };
}

export type Services = { connection: Connection; client: SpaceClient; orders: OrdersService; catalog: CatalogService; team: TeamService; watch: RunWatch };

export class SpaceSession {
  private current: Services | null = null;
  private watching = false;

  constructor(
    private readonly source: ConnectionSource,
    private readonly onChange: () => void,
    private readonly fetchImpl: FetchLike = fetch,
  ) {}

  /** The services for the connection the source names now; rebuilt when it changed. */
  async get(): Promise<Services> {
    const connection = await this.source();
    if (!this.current || this.current.connection.baseUrl !== connection.baseUrl) {
      this.current?.orders.stopAll();
      this.current?.watch.stop();
      const client = new SpaceClient(connection, this.fetchImpl);
      this.current = { connection, client, orders: new OrdersService(client, this.onChange), catalog: new CatalogService(client), team: new TeamService(client), watch: new RunWatch(client, this.onChange) };
      if (this.watching) this.current.watch.start();
    }
    return this.current;
  }

  /** Follow the Space's run news while a window shows it. */
  setWatching(on: boolean): void {
    this.watching = on;
    if (on) this.current?.watch.start();
    else this.current?.watch.stop();
  }

  /** Forget the services (the Space or its credential changed): the next call builds them again. */
  reset(): void {
    this.stop();
  }

  stop(): void {
    this.current?.orders.stopAll();
    this.current?.watch.stop();
    this.current = null;
  }
}
