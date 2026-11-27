/**
 * The connection the client works with now, and the services built on it. The connection is
 * resolved again before each list call (a file read), so a Space that starts later or moves to
 * another port is found without restarting the client. No Electron here.
 */
import { readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { type Connection, type ConnectionSource, resolveConnection } from "./connection.ts";
import { OrdersService } from "./orders.ts";
import { type FetchLike, SpaceClient } from "./space-client.ts";
import { RunWatch } from "./watch.ts";

export const envSource =
  (env: Record<string, string | undefined> = process.env): ConnectionSource =>
  () =>
    resolveConnection({ env, homedir: homedir(), readText: (p) => readFile(p, "utf8").catch(() => undefined) });

export class SpaceSession {
  private current: { connection: Connection; client: SpaceClient; orders: OrdersService; watch: RunWatch } | null = null;
  private watching = false;

  constructor(
    private readonly source: ConnectionSource,
    private readonly onChange: () => void,
    private readonly fetchImpl: FetchLike = fetch,
  ) {}

  /** The services for the connection the source names now; rebuilt when it changed. */
  async get(): Promise<{ connection: Connection; orders: OrdersService }> {
    const connection = await this.source();
    if (!this.current || this.current.connection.baseUrl !== connection.baseUrl) {
      this.current?.orders.stop();
      this.current?.watch.stop();
      const client = new SpaceClient(connection, this.fetchImpl);
      this.current = { connection, client, orders: new OrdersService(client, this.onChange), watch: new RunWatch(client, this.onChange) };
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

  stop(): void {
    this.current?.orders.stop();
    this.current?.watch.stop();
    this.current = null;
  }
}
