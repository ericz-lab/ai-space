import { afterEach, beforeEach, expect, test } from "bun:test";
import { join } from "node:path";
import { openingPath } from "./develop/develop-api.ts";
import { askedEarly, fetchEarly } from "./early.ts";
import { TURNS } from "./shell/talk-part.ts";

/** index.html's own script, run over a page at `href`. */
const html = await Bun.file(join(import.meta.dir, "index.html")).text();
const script = html.match(/<script id="early">([\s\S]*?)<\/script>/)![1]!;
const real = { fetch: globalThis.fetch, window: Object.getOwnPropertyDescriptor(globalThis, "window") };

let asked: { path: string; signal: AbortSignal | undefined; answer: (r: Response) => void }[] = [];
function open(href: string, page: { userAgent?: string; host?: string } = {}) {
  const url = new URL(href, "http://space.test");
  const root = { dataset: page.host ? { panelHost: page.host } : {} };
  new Function("window", "location", "navigator", "document", script)(globalThis, url, { userAgent: page.userAgent ?? "Safari" }, { documentElement: root });
  return asked.map((a) => a.path);
}

beforeEach(() => {
  asked = [];
  Object.defineProperty(globalThis, "window", { configurable: true, value: globalThis });
  globalThis.fetch = ((path: string, init?: RequestInit) =>
    new Promise<Response>((answer, reject) => {
      asked.push({ path, signal: init?.signal ?? undefined, answer });
      init?.signal?.addEventListener("abort", () => reject(new DOMException("gone", "AbortError")));
    })) as unknown as typeof fetch;
});
afterEach(() => {
  globalThis.fetch = real.fetch;
  delete globalThis.window.__early;
  if (real.window) Object.defineProperty(globalThis, "window", real.window);
  else Reflect.deleteProperty(globalThis, "window");
});

const LISTS = ["/api/auth/session", "/api/interface", "/api/conversations"];

test("the page asks for what it shows first before its script is here, the address's conversation too", () => {
  expect(open("/#/talk/box%2F12-ab")).toEqual([...LISTS, openingPath("box/12-ab", TURNS)]);
});

test("another page asks for no conversation, and the old panel for nothing", () => {
  expect(open("/#/app/ledger")).toEqual(LISTS);
  asked = [];
  expect(open("/classic")).toEqual([]);
  expect(open("/", { userAgent: "AISpaceMobile/1" })).toEqual([]);
  expect(open("/", { host: "desktop" })).toEqual([]);
  expect(open("/next", { userAgent: "AISpaceMobile/1" })).toEqual(LISTS);
});

test("an answer on its way is taken once", async () => {
  open("/");
  expect(askedEarly("/api/conversations")).toBeNumber();
  const first = fetchEarly("/api/conversations");
  expect(asked).toHaveLength(3);
  asked[2]!.answer(Response.json({ ok: true, n: 1 }));
  expect(await (await first).json()).toEqual({ ok: true, n: 1 });
  expect(askedEarly("/api/conversations")).toBeUndefined();
  void fetchEarly("/api/conversations").catch(() => {});
  expect(asked).toHaveLength(4);
});

test("a refusal, from before the person signed in, is asked again; one let go of is not", async () => {
  open("/");
  const again = fetchEarly("/api/interface");
  asked[1]!.answer(new Response("{}", { status: 401 }));
  while (asked.length < 4) await Bun.sleep(1);
  asked[3]!.answer(Response.json({ ok: true }));
  expect((await again).status).toBe(200);

  const ctrl = new AbortController();
  const left = fetchEarly("/api/conversations", { signal: ctrl.signal }).catch((e: Error) => e.name);
  ctrl.abort();
  expect(await left).toBe("AbortError");
  expect([asked[2]!.signal?.aborted, asked.length]).toEqual([true, 4]);
});
