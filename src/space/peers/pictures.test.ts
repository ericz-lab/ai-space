import { describe, expect, test } from "bun:test";
import { createPeerRoutes } from "./api.ts";
import { PeerClient } from "./client.ts";
import type { PeerHub } from "./hub.ts";
import type { LayoutStore } from "../panel/layout.ts";
import type { AppRegistry } from "../panel/registry.ts";

const PNG = new Uint8Array(4096).map((_, i) => i % 251);

/** A body that sends half of the picture, then fails, as a link dropping mid-transfer does. */
function cutShort(): Response {
  let sent = false;
  const body = new ReadableStream<Uint8Array>({
    pull(c) {
      if (!sent) { sent = true; c.enqueue(PNG.slice(0, 2048)); return; }
      c.error(new Error("connection reset"));
    },
  });
  return new Response(body, { headers: { "content-type": "image/png" } });
}

function routesAnswering(answer: (path: string) => Response) {
  const seen: string[] = [];
  const hub = { get: (name: string) => (name === "box" ? { name: "box", forward: async (_req: Request, path: string) => (seen.push(path), answer(path)) } : undefined) } as unknown as PeerHub;
  return { seen, routes: createPeerRoutes({ hub, layout: {} as LayoutStore, registry: {} as AppRegistry }) };
}

async function get(routes: ReturnType<typeof createPeerRoutes>, key: string, params: Record<string, string>, path: string) {
  const handler = (routes[key] as Record<string, (req: unknown, server: unknown) => Promise<Response>>).GET!;
  return handler(Object.assign(new Request(`http://hub${path}`), { params }), undefined);
}

const ICON = "/api/peers/:peer/apps/:app/icon";
const AVATAR = "/api/peers/:peer/agents/:app/:agent/avatar";

describe("a peer's icons and avatars arrive whole or not at all", () => {
  test("a whole picture is relayed with its length", async () => {
    const { routes, seen } = routesAnswering(() => new Response(PNG, { headers: { "content-type": "image/png" } }));
    const res = await get(routes, ICON, { peer: "box", app: "ai-draw" }, "/api/peers/box/apps/ai-draw/icon?v=2");
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toBe("image/png");
    expect(res.headers.get("content-length")).toBe(String(PNG.byteLength));
    expect(new Uint8Array(await res.arrayBuffer())).toEqual(PNG);
    expect(seen).toEqual(["/api/peer/apps/ai-draw/icon?v=2"]);
  });

  test("a picture the link cuts short is a 502, not a shorter 200", async () => {
    const { routes } = routesAnswering(cutShort);
    for (const [key, params, path] of [
      [ICON, { peer: "box", app: "ai-draw" }, "/api/peers/box/apps/ai-draw/icon"],
      [AVATAR, { peer: "box", app: "ai-draw", agent: "painter" }, "/api/peers/box/agents/ai-draw/painter/avatar"],
    ] as const) {
      const res = await get(routes, key, params, path);
      expect(res.status).toBe(502);
      expect((await res.json()).error).toContain("connection reset");
    }
  });

  test("fewer bytes than the peer declared is a 502", async () => {
    // A peer whose connection closes after the first 100 of 4096 bytes, through the real client.
    const head = "HTTP/1.1 200 OK\r\ncontent-type: image/png\r\ncontent-length: 4096\r\n\r\n";
    const peer = Bun.listen({ hostname: "127.0.0.1", port: 0, socket: { data(s) { s.write(head); s.write(PNG.slice(0, 100)); s.end(); } } });
    try {
      const client = new PeerClient({ name: "box", url: `http://127.0.0.1:${peer.port}`, token: "t", headers: {}, refreshMs: 30_000 }, {});
      const hub = { get: () => client } as unknown as PeerHub;
      const routes = createPeerRoutes({ hub, layout: {} as LayoutStore, registry: {} as AppRegistry });
      const res = await get(routes, ICON, { peer: "box", app: "ai-draw" }, "/api/peers/box/apps/ai-draw/icon");
      expect(res.status).toBe(502);
      expect((await res.json()).error).toContain("peer box unreachable");
    } finally {
      peer.stop(true);
    }
  });

  test("the peer's own errors and an unknown peer keep their status", async () => {
    const { routes } = routesAnswering(() => Response.json({ ok: false, error: "no icon" }, { status: 404 }));
    expect((await get(routes, ICON, { peer: "box", app: "x" }, "/api/peers/box/apps/x/icon")).status).toBe(404);
    expect((await get(routes, ICON, { peer: "nobody", app: "x" }, "/api/peers/nobody/apps/x/icon")).status).toBe(404);
  });
});

// Bun matches the route on the raw path but resolves dot segments in req.url (verified on Bun 1.3).
describe("a path whose dot segments leave the route is not forwarded", () => {
  test("the app proxy, a forwarded route and a picture refuse an escaped path", async () => {
    const { routes, seen } = routesAnswering(() => Response.json({ ok: true }));
    const up = "/%2e%2e".repeat(7);
    for (const [key, params, path] of [
      ["/api/peers/:peer/apps/:app/proxy/*", { peer: "box", app: "a" }, `/api/peers/box/apps/a/proxy/api${up}/api/peer/terminal`],
      ["/api/peers/:peer/apps/:app/proxy/*", { peer: "box", app: "a" }, "/api/peers/box/apps/a/proxy/api/%2e%2e/%2e%2e/%2e%2e/%2e%2e/agents/space/assistant/sessions"],
      ["/api/peers/:peer/apps/:app/proxy/*", { peer: "box", app: "a" }, "/api/peers/box/apps/a/proxy/board"],
      ["/api/peers/:peer/tasks/:id/runs", { peer: "box", id: ".." }, "/api/peers/box/tasks/%2e%2e/runs"],
      [ICON, { peer: "box", app: ".." }, "/api/peers/box/apps/%2e%2e/icon"],
    ] as const) {
      expect((await get(routes, key, params, path)).status).toBe(404);
    }
    expect(seen).toEqual([]);
    expect((await get(routes, "/api/peers/:peer/apps/:app/proxy/*", { peer: "box", app: "a" }, "/api/peers/box/apps/a/proxy/api/latest?n=1")).status).toBe(200);
    expect(seen).toEqual(["/api/peer/apps/a/proxy/api/latest?n=1"]);
  });
});

describe("a photo an agent's reply shows, from a peer on a slow link", () => {
  const PHOTO = "/api/peers/:peer/agents/:app/:agent/sessions/:sid/image";
  const params = { peer: "box", app: "space", agent: "assistant", sid: "s1" };
  const path = "/api/peers/box/agents/space/assistant/sessions/s1/image?path=%2Ftmp%2Fa.png";
  /** A hub whose one peer sends `pieces` of the photo, one every `everyMs`, then ends (or falls silent). */
  async function hubOf(pieces: number, everyMs: number, silent = false) {
    const peer = Bun.serve({
      port: 0,
      fetch: () => {
        let n = 0;
        const size = PNG.byteLength / 8;
        const body = new ReadableStream<Uint8Array>({
          async pull(c) {
            if (n === pieces) return silent ? new Promise(() => {}) : c.close();
            await Bun.sleep(everyMs);
            c.enqueue(PNG.slice(n * size, ++n * size));
          },
        });
        return new Response(body, { headers: { "content-type": "image/png", "cache-control": "private, max-age=300" } });
      },
    });
    return { peer, client: new PeerClient({ name: "box", url: `http://127.0.0.1:${peer.port}`, token: "t", headers: {}, refreshMs: 30_000 }, {}) };
  }

  test("one that takes longer than the limit on silence comes whole", async () => {
    const { peer, client } = await hubOf(8, 40);
    try {
      const res = await client.forward(new Request(`http://hub${path}`), "/x", { timeoutMs: 200, keepsCache: true });
      const from = performance.now();
      expect(new Uint8Array(await res.arrayBuffer())).toEqual(PNG);
      expect(performance.now() - from).toBeGreaterThan(200);
      expect(res.headers.get("cache-control")).toBe("private, max-age=300");
    } finally {
      peer.stop(true);
    }
  });

  test("a peer that falls silent half way breaks the answer off", async () => {
    const { peer, client } = await hubOf(4, 1, true);
    try {
      const res = await client.forward(new Request(`http://hub${path}`), "/x", { timeoutMs: 100 });
      expect(res.headers.get("cache-control")).toBe("no-store");
      await expect(res.arrayBuffer()).rejects.toThrow("timed out");
    } finally {
      peer.stop(true);
    }
  });

  test("a reader that takes its time is no silence of the peer's", async () => {
    const { peer, client } = await hubOf(8, 1);
    try {
      const reader = (await client.forward(new Request(`http://hub${path}`), "/x", { timeoutMs: 60 })).body!.getReader();
      let got = 0;
      for (let r = await reader.read(); !r.done; r = await reader.read()) {
        got += r.value.byteLength;
        await Bun.sleep(80);
      }
      expect(got).toBe(PNG.byteLength);
    } finally {
      peer.stop(true);
    }
  });

  test("a browser sees one the link cut as failed, not as a shorter photo", async () => {
    const { routes } = routesAnswering(cutShort);
    const hub = Bun.serve({ port: 0, fetch: () => get(routes, PHOTO, params, path) });
    try {
      await expect(fetch(hub.url).then((res) => res.arrayBuffer())).rejects.toThrow();
    } finally {
      hub.stop(true);
    }
  });
});

describe("a file a peer's agent linked, to save", () => {
  const FILE = "/api/peers/:peer/agents/:app/:agent/sessions/:sid/file";
  const params = { peer: "box", app: "space", agent: "assistant", sid: "s1" };
  const path = "/api/peers/box/agents/space/assistant/sessions/s1/file?path=%2Fw%2Fa.html";
  /** The hub's route over a real client whose peer answers so. */
  async function through(answer: (req: Request) => Response, headers: Record<string, string> = {}) {
    const peer = Bun.serve({ port: 0, fetch: answer });
    const client = new PeerClient({ name: "box", url: `http://127.0.0.1:${peer.port}`, token: "t", headers: {}, refreshMs: 30_000 }, {});
    const routes = createPeerRoutes({ hub: { get: () => client } as unknown as PeerHub, layout: {} as LayoutStore, registry: {} as AppRegistry });
    try {
      const handler = (routes[FILE] as Record<string, (req: unknown, server: unknown) => Promise<Response>>).GET!;
      const r = await handler(Object.assign(new Request(`http://hub${path}`, { headers }), { params }), undefined);
      return { status: r.status, headers: r.headers, text: await r.text() };
    } finally {
      peer.stop(true);
    }
  }
  const attachment = { "content-disposition": 'attachment; filename="a.html"' };

  test("the part asked for comes through, and nothing the peer says makes it a page here", async () => {
    let asked: string | null = null;
    const r = await through((req) => {
      asked = req.headers.get("range");
      return new Response("la", { status: 206, headers: { ...attachment, "content-type": "text/html", "content-range": "bytes 1-2/4", "accept-ranges": "bytes" } });
    }, { range: "bytes=1-2" });
    expect(asked as string | null).toBe("bytes=1-2");
    expect([r.status, r.text, r.headers.get("content-range"), r.headers.get("content-disposition")]).toEqual([206, "la", "bytes 1-2/4", attachment["content-disposition"]]);
    expect([r.headers.get("content-type"), r.headers.get("x-content-type-options")]).toEqual(["application/octet-stream", "nosniff"]);
  });

  test("a part of a version only the peer can tell is not asked for: the whole file comes", async () => {
    let asked: string | null = "";
    await through((req) => ((asked = req.headers.get("range")), new Response("lala", { headers: attachment })), { range: "bytes=1-2", "if-range": '"v1"' });
    expect(asked).toBeNull();
  });

  test("its refusal keeps its reason; a page of an older Server is an error, not a file", async () => {
    const gone = await through(() => Response.json({ ok: false, error: "x", reason: "gone" }, { status: 404 }));
    expect([gone.status, JSON.parse(gone.text).reason]).toEqual([404, "gone"]);
    const old = await through(() => new Response("<script>", { headers: { "content-type": "text/html" } }));
    expect([old.status, old.headers.get("content-type")]).toEqual([404, "application/json; charset=utf-8"]);
    expect((await through(() => new Response("<script>", { status: 502, headers: { "content-type": "text/html" } }))).text).not.toContain("<script>");
  });
});
