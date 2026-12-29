import { decode, fields, fieldsOrNull, type Fields } from "../decode.ts";

/**
 * A small Chrome DevTools Protocol client: one browser socket, flat sessions (docs/browser.md).
 * The skills carry their own (`skills/app-fix/cdp.ts`): a skill is self-contained, and the Server imports none.
 */

type Pending = { resolve: (v: Fields) => void; reject: (e: Error) => void; timer: ReturnType<typeof setTimeout>; method: string };
export type CdpEvent = { method: string; params: Fields; sessionId?: string };

const CALL_TIMEOUT_MS = 30_000;

export class Cdp {
  private next = 1;
  private readonly pending = new Map<number, Pending>();
  private readonly listeners = new Set<(e: CdpEvent) => void>();
  private open = true;

  private constructor(private readonly ws: WebSocket, onClose: () => void) {
    ws.onmessage = (m) => this.receive(String(m.data));
    ws.onclose = () => {
      this.open = false;
      for (const p of this.pending.values()) {
        clearTimeout(p.timer);
        p.reject(new Error(`${p.method}: the browser closed`));
      }
      this.pending.clear();
      onClose();
    };
  }

  static connect(url: string, onClose: () => void, timeoutMs = 10_000): Promise<Cdp> {
    return new Promise((resolve, reject) => {
      const ws = new WebSocket(url);
      const timer = setTimeout(() => {
        ws.close();
        reject(new Error("the browser did not answer in time"));
      }, timeoutMs);
      ws.onopen = () => {
        clearTimeout(timer);
        resolve(new Cdp(ws, onClose));
      };
      ws.onerror = () => {
        clearTimeout(timer);
        reject(new Error("could not reach the browser"));
      };
    });
  }

  on(listener: (e: CdpEvent) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  send(method: string, params: Fields = {}, sessionId?: string): Promise<Fields> {
    if (!this.open) return Promise.reject(new Error(`${method}: the browser closed`));
    const id = this.next++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`${method}: no answer from the browser`));
      }, CALL_TIMEOUT_MS);
      this.pending.set(id, { resolve, reject, timer, method });
      this.ws.send(JSON.stringify({ id, method, params, ...(sessionId ? { sessionId } : {}) }));
    });
  }

  private receive(text: string): void {
    const msg = decode(text, fields, "the browser's message");
    if (typeof msg.id === "number") {
      const p = this.pending.get(msg.id);
      if (!p) return;
      this.pending.delete(msg.id);
      clearTimeout(p.timer);
      const err = fieldsOrNull(msg.error);
      if (err) p.reject(new Error(`${p.method}: ${String(err.message)}`));
      else p.resolve(fieldsOrNull(msg.result) ?? {});
    } else if (typeof msg.method === "string") {
      const e: CdpEvent = { method: msg.method, params: fieldsOrNull(msg.params) ?? {}, ...(typeof msg.sessionId === "string" ? { sessionId: msg.sessionId } : {}) };
      for (const l of this.listeners) l(e);
    }
  }
}
