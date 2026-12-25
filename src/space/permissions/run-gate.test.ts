import { describe, expect, test } from "bun:test";
import { bearer, isOwner } from "../auth/caller.ts";
import { type Handler, error, json } from "../http.ts";
import { type RunRules, openToRuns, turnEnded } from "./run-gate.ts";

/** An owner's routes open to a turn under a switch (docs/permissions.md#switches). */

describe("owner routes open to a turn", () => {
  const RULES: RunRules = { "/x": { POST: { needs: "apps", ask: (req) => (req.headers.has("bad") ? error(404, "no such app") : { title: "Install Notes" }) } } };
  function gate(answer: "ok" | "off") {
    const done: string[] = [];
    const h = (name: string): Handler => (req) => (done.push(`${name} owner=${isOwner(req)} ended=${turnEnded(req)}`), json({ ok: true }));
    let live = true;
    const asked: unknown[] = [];
    const table = openToRuns({ "/x": { GET: h("get"), POST: h("post") }, "/y": { GET: h("y") } }, RULES, {
      tokens: { callerOf: (t) => (t === "srt_live" && live ? { agent: "notes/librarian", runId: "r1", level: "ask" } : t.startsWith("srt_") ? "stale" : undefined) },
      allow: async (run, name, ask) => (asked.push([run, name, ask]), answer === "ok" ? { ok: true } : { ok: false, reason: "off", error: "no" }),
      projectOf: () => 7,
      owner: async (req) => (bearer(req) === "op" ? undefined : error(401, "unauthorized")),
    });
    const call = async (method: string, token: string, headers: Record<string, string> = {}) => (await table["/x"]![method]!(Object.assign(new Request("http://x/x", { method, headers: { authorization: `Bearer ${token}`, ...headers } }), { params: {} }))).status;
    return { table, call, done, asked, end: () => (live = false) };
  }

  test("only the routes a rule names are opened, and a turn passes as the owner once its switch lets it", async () => {
    const g = gate("ok");
    expect(Object.keys(g.table)).toEqual(["/x"]);
    expect(await g.call("POST", "srt_live")).toBe(200);
    expect(g.asked).toEqual([[{ agent: "notes/librarian", runId: "r1", project: 7 }, "apps", { title: "Install Notes" }]]);
    expect(g.done).toEqual(["post owner=true ended=false"]);
    // Another method of the same route stays the owner's.
    expect(await g.call("GET", "srt_live")).toBe(403);
    expect(await g.call("GET", "op")).toBe(200);
    expect(await g.call("POST", "srt_live", { bad: "1" })).toBe(404);
    expect(g.asked).toHaveLength(1);
  });

  test("a switch that is off, a turn that ended and a stranger do nothing; the owner is not asked", async () => {
    const g = gate("off");
    expect(await g.call("POST", "srt_live")).toBe(403);
    g.end();
    expect(await g.call("POST", "srt_live")).toBe(401);
    expect(await g.call("POST", "srt_old")).toBe(401);
    expect(await g.call("POST", "other")).toBe(401);
    expect(g.done).toEqual([]);
    expect(await g.call("POST", "op")).toBe(200);
    expect(g.done).toEqual(["post owner=false ended=false"]);
  });
});
