import { describe, expect, test } from "bun:test";
import { error, json } from "./http.ts";

/** Status, headers and body bytes of an answer, to compare two answers whole. */
async function bytes(res: Response) {
  return { status: res.status, headers: [...res.headers.entries()], body: await res.text() };
}

/** The copies every service's routes held before this module, kept here as the reference. */
const compact = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" } });
const pretty = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body, null, 2), { status, headers: { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" } });

const BODY = { ok: true, items: [{ id: "a", n: 1 }], note: "ünïcode ✓", none: null };

describe("json", () => {
  test("answers 200 with the body compact, JSON with charset, not cached", async () => {
    const res = json(BODY);
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toBe("application/json; charset=utf-8");
    expect(res.headers.get("cache-control")).toBe("no-store");
    expect(await res.text()).toBe(JSON.stringify(BODY));
  });

  test("is byte for byte the copy it replaces, by status or by options", async () => {
    expect(await bytes(json(BODY))).toEqual(await bytes(compact(BODY)));
    expect(await bytes(json(BODY, 201))).toEqual(await bytes(compact(BODY, 201)));
    expect(await bytes(json(BODY, { status: 404 }))).toEqual(await bytes(compact(BODY, 404)));
    expect(await bytes(json(BODY, { pretty: true }))).toEqual(await bytes(pretty(BODY)));
    expect(await bytes(json(BODY, { status: 409, pretty: true }))).toEqual(await bytes(pretty(BODY, 409)));
  });

  test("headers add to the defaults and replace one of the same name", async () => {
    const res = json(BODY, { headers: { "x-extra": "1", "cache-control": "private" } });
    expect(res.headers.get("x-extra")).toBe("1");
    expect(res.headers.get("cache-control")).toBe("private");
    expect(res.headers.get("content-type")).toBe("application/json; charset=utf-8");
    // The defaults are not changed for the next answer.
    expect(json(BODY).headers.get("cache-control")).toBe("no-store");
  });

  test("serializes what JSON.stringify does: arrays, strings, null", async () => {
    expect(await json([1, 2]).text()).toBe("[1,2]");
    expect(await json("text").text()).toBe('"text"');
    expect(await json(null).text()).toBe("null");
  });
});

describe("error", () => {
  test("answers { ok: false, error } with the status", async () => {
    const res = error(404, "no such thing");
    expect(res.status).toBe(404);
    expect(await res.text()).toBe('{"ok":false,"error":"no such thing"}');
    expect(await bytes(error(400, "bad"))).toEqual(await bytes(compact({ ok: false, error: "bad" }, 400)));
  });

  test("takes the same options as json, the status its own", async () => {
    expect(await bytes(error(409, "taken", { pretty: true }))).toEqual(await bytes(pretty({ ok: false, error: "taken" }, 409)));
  });
});
