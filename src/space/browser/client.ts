import { randomBytes } from "node:crypto";
import type { ServerWebSocket } from "bun";
import { decode, type Fields, fields, fieldsOrNull } from "../decode.ts";
import type { WsAttachment, WsData } from "../terminal/service.ts";
import type { Profile } from "./ego.ts";
import type { Page, PageEvents } from "./page.ts";

/**
 * The desktop client on this computer as the browser under the tasks (docs/browser.md#in-the-client).
 * It connects here by itself (GET /api/browser/engine, a person's client only) and one socket carries
 * every task: `{ id, op, task, … }` down, `{ id, value | error }` and `{ event, task, … }` up. A socket's
 * message holds at most 1 MiB (terminal/api.ts), so a longer one, a screenshot, comes as `{ part, last }`s.
 */

const CALL_MS = 45_000;
const MAX_MESSAGE = 40_000_000;

type Socket = ServerWebSocket<WsData>;
type Pending = { task: string; resolve: (v: Fields) => void; reject: (e: Error) => void };

export class ClientDoor {
  private ws?: Socket;
  private next = 1;
  private parts = "";
  private readonly pending = new Map<number, Pending>();
  private readonly pages = new Map<string, PageEvents>();

  get connected(): boolean {
    return this.ws?.readyState === 1;
  }

  /** One client's socket. A later one replaces it, and the pages of the one before are gone. */
  attachment(): WsAttachment {
    return {
      open: (ws) => {
        const before = this.ws;
        if (before) this.lost("another client took over");
        this.ws = ws;
        this.parts = "";
        before?.close(4000, "another client took over");
      },
      message: (ws, raw) => {
        if (ws === this.ws && typeof raw === "string") this.receive(raw);
      },
      close: (ws) => {
        if (ws !== this.ws) return;
        this.ws = undefined;
        this.lost("the client closed");
      },
    };
  }

  /** The profiles of the client's browser, each with its own sign-ins. */
  async profiles(): Promise<Profile[]> {
    const { profiles } = await this.call("", "profiles", {});
    return (Array.isArray(profiles) ? profiles : []).flatMap((raw) => {
      const p = fieldsOrNull(raw);
      return p ? [{ id: String(p.id), name: String(p.name), isDefault: p.isDefault === true }] : [];
    });
  }

  /** `account` names a profile, or nothing for the one the person keeps for agents; the answer says which it is. */
  async open(o: { name: string; account: string } & PageEvents): Promise<{ page: Page; account: string }> {
    const task = randomBytes(8).toString("hex");
    this.pages.set(task, { event: o.event, close: o.close });
    let account = "";
    try {
      account = String((await this.call(task, "open", { name: o.name, account: o.account })).account ?? "");
    } catch (e) {
      this.pages.delete(task);
      throw e;
    }
    const call = (op: string, m: Fields = {}) => this.call(task, op, m);
    const page: Page = {
      call,
      cdp: (method, params = {}) => call("cdp", { method, params }),
      control: (who, reason) => void call("control", { who, reason }).catch(() => undefined),
      close: async () => {
        if (this.pages.delete(task)) await call("close").catch(() => undefined);
      },
    };
    return { page, account };
  }

  stop(): void {
    this.ws?.close(1001, "ai-space stopped");
  }

  private call(task: string, op: string, m: Fields): Promise<Fields> {
    const ws = this.ws;
    if (ws?.readyState !== 1) return Promise.reject(new Error("the AI Space client is not running on this computer, or its browser is off"));
    const id = this.next++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`${op}: no answer from the client's browser`));
      }, CALL_MS);
      this.pending.set(id, { task, resolve: (v) => (clearTimeout(timer), resolve(v)), reject: (e) => (clearTimeout(timer), reject(e)) });
      ws.send(JSON.stringify({ ...m, id, op, task }));
    });
  }

  private receive(raw: string): void {
    let m: Fields;
    try {
      m = decode(raw, fields, "the client's message");
    } catch {
      return;
    }
    if (typeof m.part === "string") {
      if (this.parts.length + m.part.length > MAX_MESSAGE) return this.ws?.close(4009, "message too long");
      this.parts += m.part;
      if (m.last !== true) return;
      const whole = this.parts;
      this.parts = "";
      return this.receive(whole);
    }
    if (typeof m.event === "string") {
      const task = String(m.task);
      const page = this.pages.get(task);
      if (m.event !== "closed") return page?.event(m);
      this.pages.delete(task);
      for (const [id, p] of this.pending) if (p.task === task) this.pending.delete(id), p.reject(new Error("the page was closed"));
      return page?.close();
    }
    const p = this.pending.get(Number(m.id));
    this.pending.delete(Number(m.id));
    if (typeof m.error === "string") p?.reject(new Error(m.error));
    else p?.resolve(fieldsOrNull(m.value) ?? {});
  }

  private lost(why: string): void {
    for (const p of this.pending.values()) p.reject(new Error(why));
    this.pending.clear();
    const pages = [...this.pages.values()];
    this.pages.clear();
    for (const p of pages) p.close();
  }
}
