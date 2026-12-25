import { expect, test } from "bun:test";
import { type Change, DEFAULT_INTERFACE, type InterfacePatch, type InterfaceView, type Look } from "../../space/interface/types.ts";
import type { KV } from "../storage.ts";
import { INTERFACE_KEY } from "../theme.ts";
import { InterfaceStore, asksPlain } from "./interface-data.ts";
import { patched } from "./interface-rules.ts";

const memory = (data: Record<string, string> = {}): KV & { data: Record<string, string> } => ({
  data,
  getItem: (k) => data[k] ?? null,
  setItem: (k, v) => void (data[k] = v),
  removeItem: (k) => void delete data[k],
});
const json = (body: unknown, status = 200) => Response.json(body, { status });

/** The Server as far as the page sees it: one document, its version, and who changed it. */
class Fake {
  view: InterfaceView = { ok: true, interface: DEFAULT_INTERFACE, rail: [], rev: 1, changes: [] };
  sent: string[] = [];
  before: (() => void) | null = null;
  private clock = 100;
  private was: InterfaceView["interface"][] = [];
  change(patch: InterfacePatch, by: string | null, what: Change["what"] = ["text"]) {
    this.was.unshift(this.view.interface);
    this.view = { ...this.view, interface: patched(this.view.interface, patch), rev: this.view.rev + 1, changes: [{ at: ++this.clock, by, what }, ...this.view.changes] };
  }
  fetch = async (path: string, init: RequestInit = {}): Promise<Response> => {
    const { method = "GET", body } = init;
    this.sent.push(`${method} ${path}`);
    this.before?.();
    this.before = null;
    const patch = typeof body === "string" ? (JSON.parse(body) as InterfacePatch) : {};
    if (patch.base !== undefined && patch.base !== this.view.rev) return json({ ok: false, error: "changed since", view: this.view }, 409);
    if (method === "PATCH") this.change(patch, null);
    if (path.endsWith("/undo")) {
      if (!this.was.length) return json({ ok: false, error: "there is no change to undo" }, 409);
      this.view = { ...this.view, interface: this.was.shift()!, rev: this.view.rev + 1, changes: this.view.changes.slice(1) };
    }
    return json(this.view);
  };
}

const settled = () => new Promise((r) => setTimeout(r, 5));
function open(server: { fetch: Fake["fetch"] } = new Fake(), kv = memory()) {
  const painted: Look[] = [];
  const store = new InterfaceStore({ fetch: server.fetch, kv: () => kv, paint: (l) => void painted.push(l) });
  store.start(false);
  return { store, painted, kv };
}

test("what was read last is drawn before the Server answers", async () => {
  const server = new Fake();
  server.change({ look: { text: "large" } }, null);
  const { store, kv } = open(server);
  await store.load();
  const next = open(server, kv);
  expect(next.store.get().now.look.text).toBe("large");
  expect(next.painted.at(-1)?.text).toBe("large");
  expect(server.sent).toHaveLength(1);
});

test("a Server without the route leaves the defaults and says nothing", async () => {
  const kv = memory({ [INTERFACE_KEY]: JSON.stringify(new Fake().view) });
  const { store } = open({ fetch: async () => json({ ok: false, error: "not found" }, 404) }, kv);
  await store.load();
  expect(store.get()).toMatchObject({ now: DEFAULT_INTERFACE, view: null, failed: null, notice: null });
  expect(kv.data[INTERFACE_KEY]).toBeUndefined();
});

test("a Server that cannot be reached leaves what was drawn", async () => {
  const kept = { ...new Fake().view, interface: patched(DEFAULT_INTERFACE, { look: { text: "huge" } }) };
  const { store } = open({ fetch: async () => Promise.reject(new Error("offline")) }, memory({ [INTERFACE_KEY]: JSON.stringify(kept) }));
  await store.load();
  expect(store.get().now.look.text).toBe("huge");
});

test("a change shows at once and is made again when the document was changed meanwhile", async () => {
  const server = new Fake();
  const { store } = open(server);
  await store.load();
  server.before = () => server.change({ layout: { railSide: "right" } }, "space/director", ["rail"]);
  store.change((now) => ({ layout: { recent: now.layout.railSide === "right" ? 5 : 9 } }));
  expect(store.get().now.layout.recent).toBe(9);
  await settled();
  expect(server.view.interface.layout).toMatchObject({ railSide: "right", recent: 5 });
  expect(store.get().now).toEqual(server.view.interface);
  // The person's own change is the newest, so Undo would take that back: the agent's is not told of.
  expect(store.get().notice).toBeNull();
});

test("a refused change goes away and says why", async () => {
  const server = new Fake();
  const { store } = open({ fetch: async (path, init) => (init?.method === "PATCH" ? json({ ok: false, error: "layout.title: too long" }, 400) : server.fetch(path, init)) });
  await store.load();
  store.change(() => ({ layout: { title: "x" } }));
  expect(store.get().now.layout.title).toBe("x");
  await settled();
  expect(store.get()).toMatchObject({ now: DEFAULT_INTERFACE, failed: "layout.title: too long" });
});

test("an agent's change is told of, and Undo takes that one back or, when there is a newer one, names it first", async () => {
  const server = new Fake();
  const { store } = open(server);
  server.change({ look: { density: "roomy" } }, "space/old");
  await store.load();
  expect(store.get().notice).toBeNull();
  server.change({ look: { text: "large" } }, "space/director");
  store.heard(server.view.rev);
  await settled();
  expect(store.get().notice?.by).toBe("space/director");
  server.change({ look: { text: "huge" } }, "space/designer");
  await store.undo();
  expect(server.view.interface.look.text).toBe("huge");
  expect(store.get().notice?.by).toBe("space/designer");
  await store.undo();
  expect(store.get()).toMatchObject({ notice: null, now: { look: { text: "large" } } });
});

test("a notice goes when the person's own change is on top of it", async () => {
  const server = new Fake();
  const { store } = open(server);
  await store.load();
  server.change({ look: { text: "large" } }, "space/director");
  store.heard(server.view.rev);
  await settled();
  store.change(() => ({ look: { density: "compact" } }));
  await settled();
  expect(store.get().notice).toBeNull();
});

test("the page asked for without the document draws the defaults and still knows it", async () => {
  expect([asksPlain("?interface=default"), asksPlain("?interface=x"), asksPlain("")]).toEqual([true, false, false]);
  const server = new Fake();
  server.change({ look: { text: "huge" } }, "space/director");
  const kv = memory();
  const store = new InterfaceStore({ fetch: server.fetch, kv: () => kv, paint: () => {} });
  store.start(true);
  await store.load();
  expect(store.get()).toMatchObject({ now: DEFAULT_INTERFACE, plain: "asked", notice: null });
  expect(store.get().doc.look.text).toBe("huge");
});

test("a document that broke the page is left out from then on", async () => {
  const server = new Fake();
  server.change({ look: { text: "huge" } }, null);
  const { store } = open(server);
  await store.load();
  store.broken();
  await store.load();
  expect(store.get()).toMatchObject({ now: DEFAULT_INTERFACE, plain: "broken" });
});
