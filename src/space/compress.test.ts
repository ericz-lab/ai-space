import { expect, test } from "bun:test";
import { accepts, gzipped, packReads } from "./compress.ts";
import { json } from "./http.ts";

const ask = (headers: Record<string, string> = {}, method = "GET") => new Request("http://space.test/api/x", { method, headers: { "accept-encoding": "gzip, br", ...headers } });
const long = { ok: true, text: "the same words again ".repeat(200) };
const form = (r: Response) => [r.headers.get("content-encoding"), r.headers.get("vary")];

test("a client takes an encoding it names, unless it gives it no weight", () => {
  const takes = (value: string) => [accepts(ask({ "accept-encoding": value }), "gzip"), accepts(ask({ "accept-encoding": value }), "br")];
  expect(takes("gzip, deflate, br, zstd")).toEqual([true, true]);
  expect(takes("GZIP;q=0.5, br;q=0")).toEqual([true, false]);
  expect(takes("br;q=0.000")).toEqual([false, false]);
  expect(takes("x-gzip")).toEqual([false, false]);
  expect(takes("")).toEqual([false, false]);
});

test("a long JSON answer goes gzipped, and says what it was chosen by", async () => {
  const r = await gzipped(ask(), json(long, { headers: { "content-length": "1", vary: "Origin" } }));
  expect(form(r)).toEqual(["gzip", "Origin, Accept-Encoding"]);
  expect(r.headers.get("content-length")).toBeNull();
  expect(r.headers.get("content-type")).toBe("application/json; charset=utf-8");
  const bytes = new Uint8Array(await r.arrayBuffer());
  expect(bytes.byteLength).toBeLessThan(400);
  expect(JSON.parse(new TextDecoder().decode(Bun.gunzipSync(bytes)))).toEqual(long);
  // Beside the event loop, the same.
  const huge = { ok: true, text: "x".repeat(200_000) };
  expect(JSON.parse(new TextDecoder().decode(Bun.gunzipSync(new Uint8Array(await (await gzipped(ask(), json(huge))).arrayBuffer()))))).toEqual(huge);
});

test("whoever does not take it, asks for a part, or was sent by another site gets it as it is", async () => {
  for (const req of [ask({ "accept-encoding": "identity" }), ask({ range: "bytes=0-9" }), ask({ "sec-fetch-site": "cross-site" }), ask({ "sec-fetch-site": "same-site" }), ask({}, "HEAD")]) {
    const r = await gzipped(req, json(long));
    expect(form(r)).toEqual([null, "Accept-Encoding"]);
    expect(await r.json()).toEqual(long);
  }
  expect(form(await gzipped(ask({ "sec-fetch-site": "same-origin" }), json(long)))[0]).toBe("gzip");
});

test("a short answer, a refusal, another kind and a packed one are left alone", async () => {
  expect(form(await gzipped(ask(), json({ ok: true })))[0]).toBeNull();
  expect((await gzipped(ask(), json(long, 500))).status).toBe(500);
  for (const res of [json(long, 404), new Response(null, { status: 304 }), new Response("x".repeat(5000), { headers: { "content-type": "text/event-stream" } }), new Response("x", { headers: { "content-type": "application/json", "content-encoding": "br" } }), new Response("x".repeat(5000), { status: 206, headers: { "content-type": "application/json" } })]) expect(await gzipped(ask(), res)).toBe(res);
});

test("only the reads that are named are packed, and a name that is gone is said", async () => {
  const routes = { "/api/list": { GET: () => json(long), POST: () => json(long) }, "/api/other": { GET: () => json(long) } };
  const packed = packReads(routes, ["/api/list"]);
  expect(packed["/api/other"]).toBe(routes["/api/other"]);
  expect(packed["/api/list"].POST).toBe(routes["/api/list"].POST);
  const read: (req: Request) => Response | Promise<Response> = packed["/api/list"].GET;
  expect((await read(ask())).headers.get("content-encoding")).toBe("gzip");
  expect(() => packReads(routes, ["/api/gone"])).toThrow("/api/gone");
});
