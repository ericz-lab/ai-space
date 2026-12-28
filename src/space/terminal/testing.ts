// Test helpers of the terminal: a page's socket and the requests around it.

/** A page's end of a terminal session, as text. */
export type Client = {
  ws: WebSocket;
  out: () => string;
  controls: Record<string, unknown>[];
  send: (text: string) => void;
  waitFor: (re: RegExp, ms?: number) => Promise<string>;
  waitControl: (type: string, ms?: number) => Promise<Record<string, unknown>>;
  /** The connection breaks: no close frame, as when a phone suspends the app or loses its network. */
  cut: () => void;
  closed: Promise<{ code: number; reason: string }>;
};

export function connect(url: string): Client {
  const ws = new WebSocket(url);
  ws.binaryType = "arraybuffer";
  let out = "";
  const controls: Record<string, unknown>[] = [];
  const dec = new TextDecoder();
  ws.onmessage = (e) => {
    if (typeof e.data === "string") controls.push(JSON.parse(e.data) as Record<string, unknown>);
    else out += dec.decode(new Uint8Array(e.data as ArrayBuffer), { stream: true });
  };
  const closed = new Promise<{ code: number; reason: string }>((res) => (ws.onclose = (e) => res({ code: e.code, reason: e.reason })));
  const until = async <T>(probe: () => T | undefined, ms: number, what: string): Promise<T> => {
    const t0 = Date.now();
    for (;;) {
      const v = probe();
      if (v !== undefined) return v;
      if (Date.now() - t0 > ms) throw new Error(`timeout waiting for ${what}; output so far: ${JSON.stringify(out)} controls: ${JSON.stringify(controls)}`);
      await Bun.sleep(20);
    }
  };
  return {
    ws,
    out: () => out,
    controls,
    send: (text) => ws.send(new TextEncoder().encode(text)),
    waitFor: (re, ms = 5000) => until(() => (re.test(out) ? out : undefined), ms, String(re)),
    waitControl: (type, ms = 5000) => until(() => controls.find((c) => c.type === type), ms, `control ${type}`),
    cut: () => (ws as unknown as { terminate(): void }).terminate(),
    closed,
  };
}

export const j = async (r: Response) => (await r.json()) as Record<string, unknown> & { ok: boolean; error?: string; ticket?: string; id?: string };
export const post = (base: string, path: string, body: unknown = {}, headers: Record<string, string> = {}) =>
  fetch(base + path, { method: "POST", headers: { "content-type": "application/json", ...headers }, body: JSON.stringify(body) });
export const wsUrl = (base: string, path: string, ticket: string) => `${base.replace(/^http/, "ws")}${path}?ticket=${encodeURIComponent(ticket)}`;
