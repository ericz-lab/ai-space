import { randomBytes } from "node:crypto";
import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import type { Server, ServerWebSocket } from "bun";
import { decode, type Fields, fields, fieldsOrNull } from "../decode.ts";
import { bridgeScript } from "./bridge.ts";

/** ego lite, the browser under the tasks: one `ego-browser nodejs` per task, talking back over a loopback socket (docs/browser.md#ego). */

/** `SPACE_BROWSER_EGO`, then the search path, then where ego installs it (a service's path often lacks that). */
export function findEgo(env: Record<string, string | undefined>): string | undefined {
  const set = env.SPACE_BROWSER_EGO?.trim();
  if (set) return existsSync(set) ? set : undefined;
  const usual = join(env.HOME || homedir(), ".local/bin/ego-browser");
  return Bun.which("ego-browser", { PATH: env.PATH ?? "" }) ?? (existsSync(usual) ? usual : undefined);
}

export type Profile = { id: string; name: string; isDefault: boolean };
type Pending = { resolve: (v: Fields) => void; reject: (e: Error) => void };
type Socket = { ego: EgoPage };

/** None of the Space's tokens reach the browser's scripts. */
const scriptEnv = (env: Record<string, string | undefined>) =>
  Object.fromEntries(["HOME", "PATH", "LANG", "TMPDIR", "USER", "DISPLAY", "WAYLAND_DISPLAY", "XDG_RUNTIME_DIR"].flatMap((k) => (env[k] ? [[k, env[k]]] : [])));

const START_MS = 40_000;
const CALL_MS = 45_000;

export async function egoProfiles(binary: string, env: Record<string, string | undefined>): Promise<Profile[]> {
  const mark = "space-profiles:";
  const proc = Bun.spawn([binary, "nodejs"], { stdin: Buffer.from(`console.log(${JSON.stringify(mark)} + JSON.stringify(await profiles()));`), stdout: "pipe", stderr: "pipe", env: scriptEnv(env) });
  const timer = setTimeout(() => proc.kill(), START_MS);
  // ego prints a script's output on stderr.
  const out = (await new Response(proc.stdout).text()) + (await new Response(proc.stderr).text());
  clearTimeout(timer);
  const line = out.split("\n").find((l) => l.startsWith(mark));
  if (!line) throw new Error(`ego did not answer: ${out.trim().slice(-200)}`);
  const list = decode(`{"list":${line.slice(mark.length)}}`, fields, "ego's profiles").list;
  return (Array.isArray(list) ? list : []).flatMap((raw) => {
    const p = fieldsOrNull(raw);
    return p && typeof p.id === "string" ? [{ id: p.id, name: String(p.name ?? p.id), isDefault: p.isDefault === true }] : [];
  });
}

/** Where the scripts call back: one loopback listener, a random path per task. */
export class EgoDoor {
  private server?: Server<Socket>;
  private readonly waiting = new Map<string, EgoPage>();

  expect(ego: EgoPage): string {
    this.server ??= Bun.serve<Socket>({
      port: 0,
      hostname: "127.0.0.1",
      fetch: (req, server) => {
        const key = new URL(req.url).pathname.slice(1);
        const waiting = this.waiting.get(key);
        this.waiting.delete(key);
        return waiting && server.upgrade(req, { data: { ego: waiting } }) ? undefined : new Response("not found", { status: 404 });
      },
      websocket: {
        open: (ws) => ws.data.ego.connected(ws),
        message: (ws, m) => ws.data.ego.receive(String(m)),
        close: (ws) => ws.data.ego.closed("the browser closed"),
      },
    });
    const key = randomBytes(24).toString("hex");
    this.waiting.set(key, ego);
    return `ws://127.0.0.1:${this.server.port}/${key}`;
  }

  stop(): void {
    void this.server?.stop(true);
    this.server = undefined;
  }
}

export class EgoPage {
  private ws?: ServerWebSocket<Socket>;
  private next = 1;
  private readonly pending = new Map<number, Pending>();
  private started?: Pending;
  private proc?: Bun.Subprocess;
  private over = false;

  private constructor(private readonly on: { event: (e: Fields) => void; close: () => void }) {}

  static async open(o: { binary: string; env: Record<string, string | undefined>; door: EgoDoor; name: string; profile: string; event: (e: Fields) => void; close: () => void }): Promise<EgoPage> {
    const ego = new EgoPage(o);
    const script = bridgeScript({ socket: o.door.expect(ego), name: o.name, profile: o.profile });
    // A group of its own: a signal to the Server's whole group would end the script before it closes its space.
    const proc = Bun.spawn([o.binary, "nodejs"], { stdin: Buffer.from(script), stdout: "ignore", stderr: "pipe", env: scriptEnv(o.env), detached: true });
    ego.proc = proc;
    let said = "";
    void proc.stderr.pipeTo(new WritableStream({ write: (chunk) => { said = (said + Buffer.from(chunk).toString()).slice(-600); } })).catch(() => undefined);
    void proc.exited.then(() => ego.closed(`ego ended: ${said.trim().slice(-300) || "no reason given"}`));
    const timer = setTimeout(() => ego.closed("ego did not start in time"), START_MS);
    try {
      await new Promise<Fields>((resolve, reject) => { ego.started = { resolve, reject }; });
    } catch (e) {
      proc.kill();
      throw e;
    } finally {
      clearTimeout(timer);
    }
    return ego;
  }

  call(op: string, m: Fields = {}): Promise<Fields> {
    if (this.over || !this.ws) return Promise.reject(new Error("the browser closed"));
    const id = this.next++;
    this.ws.send(JSON.stringify({ ...m, id, op }));
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`${op}: no answer from the browser`));
      }, CALL_MS);
      const done = <T>(f: (v: T) => void) => (v: T) => { clearTimeout(timer); f(v); };
      this.pending.set(id, { resolve: done(resolve), reject: done(reject) });
    });
  }

  cdp(method: string, params: Fields = {}): Promise<Fields> {
    return this.call("cdp", { method, params });
  }

  /** The script ends the space by itself once its socket is gone. */
  async close(): Promise<void> {
    this.over = true;
    this.ws?.close();
    if (this.proc && !(await Promise.race([this.proc.exited.then(() => true), Bun.sleep(8000).then(() => false)]))) this.proc.kill();
  }

  /** @internal */
  connected(ws: ServerWebSocket<Socket>): void {
    this.ws = ws;
    this.started?.resolve({});
  }

  /** @internal */
  receive(text: string): void {
    const m = decode(text, fields, "the browser's message");
    if (typeof m.event === "string") return this.on.event(m);
    const p = this.pending.get(Number(m.id));
    this.pending.delete(Number(m.id));
    if (typeof m.error === "string") p?.reject(new Error(m.error));
    else p?.resolve(fieldsOrNull(m.value) ?? {});
  }

  /** @internal */
  closed(why: string): void {
    this.started?.reject(new Error(why));
    for (const p of this.pending.values()) p.reject(new Error(why));
    this.pending.clear();
    if (this.over) return;
    this.over = true;
    this.on.close();
  }
}
