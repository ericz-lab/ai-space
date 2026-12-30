import { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";
import type { BoardNews } from "../dashboards/types.ts";
import { createComponentRoutes } from "./api.ts";
import { lookQuery, readFrameMessage, readLook } from "./bridge.ts";
import { frameDocument } from "./frame.ts";
import { ComponentService, MAX_BYTES } from "./service.ts";
import { ComponentStore } from "./store.ts";
import { type ComponentView, SHOW_RE, showLine } from "./types.ts";

const AGENTS: Record<string, { agent: string; runId: string }> = { srt_a: { agent: "space/engineer", runId: "r1" }, srt_b: { agent: "space/director", runId: "r2" } };
type Answer = { ok: boolean; error?: string; component: ComponentView; html: string; htmlVersion: number; versions: { version: number }[]; state: unknown; rev: number };

function components() {
  const news: BoardNews[] = [];
  const forgotten: string[] = [];
  const service = new ComponentService({ store: new ComponentStore(new Database(":memory:")), tell: (x) => news.push(x), forget: (ref) => forgotten.push(ref), conversationOf: (run) => (run === "r1" ? "conv1" : null) });
  const routes = createComponentRoutes({ service, runCaller: (t) => AGENTS[t], owner: async () => undefined });
  const send = (method: "GET" | "POST" | "PATCH" | "PUT" | "DELETE", path: string, body?: unknown, token?: string) => {
    const [, , , id = "", tail] = path.split("?")[0]!.split("/");
    const req = new Request(`http://space.test${path}`, { method, headers: token ? { authorization: `Bearer ${token}` } : {}, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
    return routes[id ? `/api/components/:id${tail ? `/${tail}` : ""}` : "/api/components"]![method]!(Object.assign(req, { params: { id } }));
  };
  const call = async (...a: Parameters<typeof send>) => {
    const r = await send(...a);
    return { status: r.status, body: (await r.json()) as Answer };
  };
  return { news, forgotten, send, call };
}

describe("components", () => {
  test("a turn makes one, bound to its agent and conversation; another agent may not change it, the person may", async () => {
    const { call, news } = components();
    const made = await call("POST", "/api/components", { title: "Gems", html: "<p>1</p>" }, "srt_a");
    expect(made.status).toBe(201);
    expect(made.body.component).toMatchObject({ version: 1, agent: "space/engineer", conversationId: "conv1" });
    const id = made.body.component.id;
    expect((await call("PATCH", `/api/components/${id}`, { html: "<p>x</p>" }, "srt_b")).status).toBe(403);
    expect((await call("DELETE", `/api/components/${id}`, undefined, "srt_b")).status).toBe(403);
    expect((await call("PATCH", `/api/components/${id}`, { title: "My gems" })).body.component).toMatchObject({ title: "My gems", version: 1 });
    expect((await call("PATCH", `/api/components/${id}`, { html: "<p>2</p>" }, "srt_a")).body.component.version).toBe(2);
    expect(news.at(-1)).toEqual({ type: "component", id, version: 2 });
  });

  test("the last twenty versions stay, and an older one is gone", async () => {
    const { call } = components();
    const id = (await call("POST", "/api/components", { title: "T", html: "v1" })).body.component.id;
    for (let v = 2; v <= 23; v++) await call("PATCH", `/api/components/${id}`, { html: `v${v}` });
    const now = await call("GET", `/api/components/${id}?html=1`);
    expect(now.body).toMatchObject({ html: "v23", htmlVersion: 23 });
    expect(now.body.versions.map((v) => v.version)).toEqual(Array.from({ length: 20 }, (_, i) => 23 - i));
    expect((await call("GET", `/api/components/${id}?html=1&version=4`)).body.html).toBe("v4");
    expect((await call("GET", `/api/components/${id}?html=1&version=3`)).status).toBe(404);
  });

  test("the state is the person's: read, written with a revision, told with the page that wrote it, and at most 1 MiB", async () => {
    const { call, news } = components();
    const id = (await call("POST", "/api/components", { title: "T", html: "x" })).body.component.id;
    expect((await call("GET", `/api/components/${id}/state`)).body).toMatchObject({ state: null, rev: 0 });
    expect((await call("PUT", `/api/components/${id}/state`, { state: { done: [1] }, by: "page1" })).body.rev).toBe(1);
    expect(news.at(-1)).toEqual({ type: "state", id, rev: 1, by: "page1" });
    expect((await call("GET", `/api/components/${id}/state`)).body.state).toEqual({ done: [1] });
    expect((await call("GET", `/api/components/${id}/state`, undefined, "srt_a")).status).toBe(403);
    expect((await call("PUT", `/api/components/${id}/state`, { state: "x".repeat(MAX_BYTES) })).status).toBe(413);
    expect((await call("POST", "/api/components", { title: "T", html: "x".repeat(MAX_BYTES + 1) })).status).toBe(413);
  });

  test("the frame has no origin and no network, and neither the HTML nor the state can break out of it", async () => {
    const { call, send } = components();
    const id = (await call("POST", "/api/components", { title: "T", html: '<p title="a">&amp;</p></iframe><script>steal()</script>' })).body.component.id;
    await call("PUT", `/api/components/${id}/state`, { state: "</script><script>alert(1)</script>" });
    expect((await send("GET", `/api/components/${id}/frame`, undefined, "srt_a")).status).toBe(403);
    const res = await send("GET", `/api/components/${id}/frame?lang=zh&scheme=dark&text=%23fff&accent=red%3B%7D%3C%2Fstyle%3E`);
    const csp = res.headers.get("content-security-policy")!;
    expect(csp).toContain("sandbox allow-scripts allow-forms;");
    expect(csp).toContain("default-src 'none'");
    expect(csp).toContain("frame-src 'none'");
    expect(csp).not.toMatch(/allow-same-origin|https?:|connect-src/);
    const text = await res.text();
    // The page carries the policy too: the desktop client replaces the header on every page of a Space.
    expect(text.indexOf(`content="${csp.replace("sandbox allow-scripts allow-forms; ", "")}"`)).toBeGreaterThan(0);
    expect(text.indexOf("Content-Security-Policy")).toBeLessThan(text.indexOf("<style"));
    // Everything of the component is inside one attribute: the outer page holds no script and one frame.
    const outer = text.replace(/srcdoc="[^"]*"/, "srcdoc");
    expect(outer).not.toContain("script>");
    expect(outer.match(/<iframe/g)).toHaveLength(1);
    const inner = text.match(/srcdoc="([^"]*)"/)![1]!.replaceAll("&quot;", '"').replaceAll("&amp;", "&");
    expect(inner).toContain("--text:#fff");
    expect(inner).not.toContain("--accent:red");
    expect(inner).not.toContain("<script>alert(1)");
    expect(inner.endsWith('<p title="a">&amp;</p></iframe><script>steal()</script>')).toBe(true);
  });

  test("a deleted component leaves the dashboards and tells the pages", async () => {
    const { call, news, forgotten } = components();
    const id = (await call("POST", "/api/components", { title: "T", html: "x" })).body.component.id;
    expect((await call("DELETE", `/api/components/${id}`)).status).toBe(200);
    expect(forgotten).toEqual([`component:${id}`]);
    expect(news.at(-1)).toEqual({ type: "component", id, version: null });
    expect((await call("GET", `/api/components/${id}`)).status).toBe(404);
  });
});

describe("the bridge's shapes", () => {
  test("only the known messages pass, with their limits", () => {
    expect(readFrameMessage({ space: 1, type: "send", text: " Add these " })).toEqual({ type: "send", text: "Add these" });
    expect(readFrameMessage({ space: 1, type: "state" })).toEqual({ type: "state", state: null });
    expect(readFrameMessage({ space: 1, type: "key", key: "k", code: "KeyQ" })).toEqual({ type: "key", key: "k" });
    expect(readFrameMessage({ space: 1, type: "open", url: "https://example.com" })).toEqual({ type: "open", url: "https://example.com/" });
    for (const url of ["/#/all", "javascript:alert(1)", "mailto:a@b.c", "file:///etc/hosts", `https://example.com/${"x".repeat(2000)}`]) expect(readFrameMessage({ space: 1, type: "open", url })).toBeNull();
    for (const bad of [null, "x", { space: 1, type: "key", key: "j" }, { space: 1, type: "key" }, { type: "state", state: 1 }, { space: 1, type: "open", url: "x" }, { space: 1, type: "send", text: "" }, { space: 1, type: "send", text: "x".repeat(4001) }, { space: 1, type: "height", height: "9" }, { space: 1, type: "height", height: -1 }]) expect(readFrameMessage(bad)).toBeNull();
  });

  test("the look survives the address, and what is not a colour does not", () => {
    const look = { lang: "zh", scheme: "dark", vars: { "--text": "rgba(255, 255, 255, 0.9)", "--muted": "#abc" } } as const;
    expect(readLook(new URLSearchParams(lookQuery(look)))).toEqual(look);
    expect(readLook(new URLSearchParams("text=red;}body{&muted=url(x:y)"))).toEqual({ lang: "en", scheme: "light", vars: {} });
  });

  test("a printed line is what the conversation looks for", () => {
    expect([showLine("component", "a1b2"), showLine("widget", "mac/todo/today")].map((l) => SHOW_RE.exec(l)?.slice(1))).toEqual([["component", "a1b2"], ["widget", "mac/todo/today"]]);
    expect(SHOW_RE.test(`ok ${showLine("component", "a1b2")}`)).toBe(false);
  });
});

describe("a link in a component", () => {
  /** Runs the frame's own script on stand-ins, and clicks a link as a browser does: every handler, then what the script put off. */
  async function click(href: string, over: { taken?: boolean; button?: number } = {}) {
    const srcdoc = /srcdoc="([^"]*)"/.exec(frameDocument({ html: "", state: "null", rev: 0 }, { lang: "en", scheme: "light", vars: {} }))![1]!.replaceAll("&quot;", '"').replaceAll("&amp;", "&");
    const script = /<script>([\s\S]*?)<\/script>/.exec(srcdoc)![1]!;
    class Element {
      target = "";
      matches = (selector: string) => selector.split(", ").includes("a");
      getAttribute = (name: string) => (name === "href" ? href : null);
      setAttribute = (name: "target", value: string) => void (this[name] = value);
    }
    const told: { type: string; url?: string }[] = [];
    const heard: [string, (e: unknown) => void, unknown][] = [];
    const window = { parent: { parent: { postMessage: (m: { type: string }) => told.push(m) } }, addEventListener() {} };
    const document = { baseURI: "https://space.test/api/components/a1/frame", documentElement: { getBoundingClientRect: () => ({ height: 1 }) } };
    const location = { hash: "" };
    new Function("window", "document", "location", "Element", "ResizeObserver", "addEventListener", script)(window, document, location, Element, class { observe() {} }, (type: string, fn: (e: unknown) => void, capture: unknown) => heard.push([type, fn, capture]));
    const link = new Element();
    const e = { button: over.button ?? 0, defaultPrevented: false, composedPath: () => [{}, link] };
    // Before the component's own handlers, which may stop the event on its way.
    for (const [type, fn, capture] of heard) if (type === "click" && capture === true) fn(e);
    e.defaultPrevented = !!over.taken;
    await Bun.sleep(2);
    return { target: link.target, asked: told.filter((m) => m.type === "open").map((m) => m.url), hash: location.hash };
  }

  test("is asked of the page and never followed, so the component stays", async () => {
    expect(await click("https://example.com/a?b=1")).toEqual({ target: "_blank", asked: ["https://example.com/a?b=1"], hash: "" });
    expect(await click("/p/report/")).toEqual({ target: "_blank", asked: ["https://space.test/p/report/"], hash: "" });
  });

  test("to a part of the component shows the part", async () => {
    expect(await click("#end")).toEqual({ target: "_blank", asked: [], hash: "#end" });
  });

  test("whose click the component took is the component's", async () => {
    expect(await click("https://example.com/", { taken: true })).toEqual({ target: "_blank", asked: [], hash: "" });
  });
});
