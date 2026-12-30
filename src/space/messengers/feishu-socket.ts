import { decode, fieldsOrNull, lenient, number, object, string } from "../decode.ts";
import { openSocket } from "../proxy-env.ts";
import { CONTROL, DATA, type Frame, decodeFrame, encodeFrame, headerOf } from "./feishu-frame.ts";
import type { Connection } from "./types.ts";

/**
 * Feishu's long connection (docs/messengers.md#connection): ask for an address with the app's id and secret, open it,
 * ping it, and answer each event once it is kept. It comes back by itself after a break, as Feishu's own SDK does.
 */

export type FeishuSocketOptions = {
  appId: string;
  appSecret: string;
  /** `https://open.feishu.cn`, or a stand-in. */
  api: string;
  /** Keeps one event. A throw has Feishu send it again. */
  onEvent: (event: unknown) => void;
  onState: (c: Connection) => void;
  /** Seconds and milliseconds a test makes shorter. */
  joinMs?: number;
  refusedMs?: number;
  log?: (line: string) => void;
};

const ENDPOINT = "/callback/ws/endpoint";
const ENDPOINT_MS = 15_000;
/** Parts of a split event are joined within this. */
const JOIN_MS = 10_000;
/** After a refusal nothing changes by itself soon: the app's settings have to. */
const REFUSED_MS = 60_000;
/** The endpoint's codes for an app it does not take. */
const REFUSED = new Set([403, 514]);

const timing = object({ PingInterval: lenient(number), ReconnectInterval: lenient(number), ReconnectNonce: lenient(number) });
const endpoint = object({ code: number, msg: lenient(string), data: lenient(object({ URL: string, ClientConfig: lenient(timing) })) });

export class FeishuSocket {
  private ws: WebSocket | undefined;
  /** Raised by each start and stop: what an older one still waits for is let go. */
  private turn = 0;
  private readonly timers = new Set<ReturnType<typeof setTimeout>>();
  private readonly parts = new Map<string, { sum: number; got: Map<number, Uint8Array>; timer: ReturnType<typeof setTimeout> }>();
  /** Seconds, as Feishu gives them. */
  private pingS = 120;
  private againS = 120;
  private nonceS = 30;

  constructor(private readonly o: FeishuSocketOptions) {}

  start(): void {
    this.stop();
    const turn = this.turn;
    this.o.onState({ state: "connecting" });
    void this.connect(turn);
  }

  stop(): void {
    this.turn++;
    for (const t of this.timers) clearTimeout(t);
    this.timers.clear();
    for (const p of this.parts.values()) clearTimeout(p.timer);
    this.parts.clear();
    this.ws?.close();
    this.ws = undefined;
  }

  private later(turn: number, ms: number, fn: () => void): void {
    const t = setTimeout(() => {
      this.timers.delete(t);
      if (turn === this.turn) fn();
    }, ms);
    this.timers.add(t);
  }

  private async connect(turn: number): Promise<void> {
    let url: string;
    try {
      const r = await fetch(this.o.api + ENDPOINT, { method: "POST", headers: { "content-type": "application/json", locale: "zh" }, body: JSON.stringify({ AppID: this.o.appId, AppSecret: this.o.appSecret }), signal: AbortSignal.timeout(ENDPOINT_MS) });
      const text = await r.text();
      if (turn !== this.turn) return;
      const a = decode(text, endpoint, "Feishu's answer");
      if (REFUSED.has(a.code)) {
        this.o.onState({ state: "refused", problem: `${a.msg || "refused"} (${a.code})` });
        return this.later(turn, this.o.refusedMs ?? REFUSED_MS, () => void this.connect(turn));
      }
      if (a.code !== 0 || !a.data) throw new Error(`${a.msg || "no address"} (${a.code})`);
      this.retime(a.data.ClientConfig);
      url = a.data.URL;
      // The address carries the connection's ticket: only an encrypted one, except to a stand-in reached the same way.
      if (!url.startsWith(this.o.api.startsWith("https:") ? "wss:" : "ws")) throw new Error("the address is not an encrypted one");
    } catch (e) {
      if (turn !== this.turn) return;
      this.o.onState({ state: "offline", problem: (e as Error).message });
      return this.later(turn, this.againS * 1000, () => void this.connect(turn));
    }
    this.open(turn, url);
  }

  private open(turn: number, url: string): void {
    const service = Number(new URL(url).searchParams.get("service_id")) || 0;
    const ws = openSocket(url);
    ws.binaryType = "arraybuffer";
    this.ws = ws;
    let heard = Date.now();
    let over = false;
    const lost = (why: string) => {
      if (over || turn !== this.turn) return;
      over = true;
      ws.close();
      this.o.onState({ state: "offline", problem: why });
      // Not every client of Feishu's at the same moment.
      this.later(turn, Math.random() * this.nonceS * 1000, () => void this.connect(turn));
    };
    const ping = () => {
      if (over) return;
      if (Date.now() - heard > this.pingS * 2500) return lost("Feishu did not answer");
      ws.send(encodeFrame({ seq: 0n, log: 0n, service, method: CONTROL, headers: [["type", "ping"]] }));
      this.later(turn, this.pingS * 1000, ping);
    };
    ws.onopen = () => {
      if (turn !== this.turn) return ws.close();
      heard = Date.now();
      this.o.onState({ state: "ready" });
      ping();
    };
    ws.onmessage = (m: MessageEvent<unknown>) => {
      if (turn !== this.turn || !(m.data instanceof ArrayBuffer)) return;
      heard = Date.now();
      try {
        this.frame(ws, decodeFrame(new Uint8Array(m.data)));
      } catch (e) {
        this.log((e as Error).message);
      }
    };
    ws.onclose = (e) => lost(`the connection closed (${e.code})`);
    ws.onerror = () => lost("the connection broke");
  }

  private frame(ws: WebSocket, f: Frame): void {
    if (f.method === CONTROL) {
      if (headerOf(f, "type") === "pong" && f.payload?.length) this.retime(decode(new TextDecoder().decode(f.payload), timing, "Feishu's pong"));
      return;
    }
    if (f.method !== DATA) return;
    const payload = this.join(f);
    if (!payload) return;
    const began = Date.now();
    let code = 200;
    if (headerOf(f, "type") === "event") {
      let event: unknown;
      try {
        event = fieldsOrNull(JSON.parse(new TextDecoder().decode(payload)));
      } catch {
        // Sent again it would be no better.
        this.log("an event that is not JSON was dropped");
      }
      try {
        if (event) this.o.onEvent(event);
      } catch (e) {
        code = 500;
        this.log(`an event could not be kept: ${(e as Error).message}`);
      }
    }
    ws.send(encodeFrame({ ...f, headers: [...f.headers, ["biz_rt", String(Date.now() - began)]], payload: new TextEncoder().encode(JSON.stringify({ code })) }));
  }

  /** The event's bytes once all of its parts are here. */
  private join(f: Frame): Uint8Array | undefined {
    const part = f.payload ?? new Uint8Array();
    const sum = Number(headerOf(f, "sum") ?? 1), seq = Number(headerOf(f, "seq") ?? 0), id = headerOf(f, "message_id") ?? "";
    if (sum === 1) return part;
    if (!Number.isInteger(sum) || sum < 1 || sum > 1000 || !Number.isInteger(seq) || seq < 0 || seq >= sum || !id) return undefined;
    let p = this.parts.get(id);
    if (!p) this.parts.set(id, (p = { sum, got: new Map(), timer: setTimeout(() => this.parts.delete(id), this.o.joinMs ?? JOIN_MS) }));
    if (p.sum !== sum) return undefined;
    p.got.set(seq, part);
    if (p.got.size < sum) return undefined;
    clearTimeout(p.timer);
    this.parts.delete(id);
    return Buffer.concat([...p.got].sort(([a], [b]) => a - b).map(([, b]) => b));
  }

  private retime(c: { PingInterval?: number | undefined; ReconnectInterval?: number | undefined; ReconnectNonce?: number | undefined } | undefined): void {
    if (c?.PingInterval && c.PingInterval > 0) this.pingS = c.PingInterval;
    if (c?.ReconnectInterval && c.ReconnectInterval > 0) this.againS = c.ReconnectInterval;
    if (c?.ReconnectNonce !== undefined && c.ReconnectNonce >= 0) this.nonceS = c.ReconnectNonce;
  }

  private log(line: string): void {
    (this.o.log ?? ((l: string) => console.log(`[feishu] ${l}`)))(line);
  }
}
