import { afterEach, describe, expect, test } from "bun:test";
import { type FakeMode, type FakeSpace, startFakeSpace } from "../../dev/fake-space.ts";
import { agentBase, applyEvent, followTargets } from "./approvals.ts";
import { normalizeBaseUrl, parseEnvPort, resolveConnection } from "./connection.ts";
import { OrdersService } from "./orders.ts";
import { problemFromError, problemFromStatus, SpaceClient } from "./space-client.ts";
import { SseParser } from "./sse.ts";
import { asAnswers, isId, isKey } from "./validate.ts";
import type { Approval, Topic } from "../shared/types.ts";

describe("connection", () => {
  test("SPACE_PORT from a .env", () => {
    expect(parseEnvPort("A=1\nSPACE_PORT=8711\n")).toBe(8711);
    expect(parseEnvPort('export SPACE_PORT="9000" # here')).toBe(9000);
    expect(parseEnvPort("SPACE_PORT=8711 # comment")).toBe(8711);
    expect(parseEnvPort("SPACE_PORT=abc")).toBeUndefined();
    expect(parseEnvPort("SPACE_PORT=70000")).toBeUndefined();
    expect(parseEnvPort("")).toBeUndefined();
  });
  test("base URLs", () => {
    expect(normalizeBaseUrl("https://space.example.com/")).toBe("https://space.example.com");
    expect(normalizeBaseUrl("http://127.0.0.1:8700")).toBe("http://127.0.0.1:8700");
    expect(normalizeBaseUrl("ftp://x")).toBeNull();
    expect(normalizeBaseUrl("https://u:p@x")).toBeNull();
    expect(normalizeBaseUrl("nope")).toBeNull();
  });
  test("this machine's Space: port from SPACE_HOME/.env, the operator token read at call time", async () => {
    const files: Record<string, string> = { "/sh/.env": "SPACE_PORT=8711\n", "/sh/run/operator-token": "tok-1\n" };
    const c = await resolveConnection({ env: { SPACE_HOME: "/sh" }, homedir: "/home/x", readText: async (p) => files[p] });
    expect(c).toMatchObject({ baseUrl: "http://127.0.0.1:8711", local: true });
    expect(await c.bearer()).toBe("tok-1");
    files["/sh/run/operator-token"] = "tok-2";
    expect(await c.bearer()).toBe("tok-2");
    delete files["/sh/run/operator-token"];
    expect(await c.bearer()).toBeUndefined();
  });
  test("defaults: ~/.ai-space and port 8700", async () => {
    const seen: string[] = [];
    const c = await resolveConnection({ env: {}, homedir: "/home/x", readText: async (p) => (seen.push(p), undefined) });
    expect(c.baseUrl).toBe("http://127.0.0.1:8700");
    expect(seen).toEqual(["/home/x/.ai-space/.env"]);
  });
  test("AI_SPACE_URL names another Space; the operator token is never sent there", async () => {
    const c = await resolveConnection({ env: { AI_SPACE_URL: "https://space.example.com", SPACE_HOME: "/sh" }, homedir: "/h", readText: async () => "secret" });
    expect(c).toMatchObject({ baseUrl: "https://space.example.com", local: false });
    expect(await c.bearer()).toBeUndefined();
    const d = await resolveConnection({ env: { AI_SPACE_URL: "http://127.0.0.1:9", AI_SPACE_TOKEN: "spd_x" }, homedir: "/h", readText: async () => undefined });
    expect(d.local).toBe(true);
    expect(await d.bearer()).toBe("spd_x");
  });
});

describe("problems", () => {
  test("statuses in the screens' words", () => {
    expect(problemFromStatus(401, { ok: false, error: "unauthorized" }).kind).toBe("signin");
    expect(problemFromStatus(200, { ok: false, error: "sign-in required" }).kind).toBe("signin");
    expect(problemFromStatus(403, {}).kind).toBe("signin");
    expect(problemFromStatus(404, {}, { orders: true }).kind).toBe("unsupported");
    expect(problemFromStatus(404, { error: "unknown topic 9" })).toMatchObject({ kind: "gone", message: "unknown topic 9" });
    expect(problemFromStatus(500, { error: "database is locked" })).toMatchObject({ kind: "error", message: "database is locked" });
    expect(problemFromStatus(502, "x")).toMatchObject({ kind: "error", message: "HTTP 502" });
  });
  test("a failed connection: not found here, offline elsewhere", () => {
    const e = Object.assign(new TypeError("fetch failed"), { cause: { code: "ECONNREFUSED" } });
    expect(problemFromError(e, true)).toMatchObject({ kind: "not-found", message: "ECONNREFUSED" });
    expect(problemFromError(e, false).kind).toBe("offline");
    expect(problemFromError(Object.assign(new Error("t"), { name: "TimeoutError" }), false).kind).toBe("offline");
  });
});

describe("events", () => {
  test("SSE lines across chunks, seqs not repeated after a reconnect", () => {
    const p = new SseParser();
    expect(p.push('id: 1\ndata: {"type":"a"}\n\nid: 2\nda')).toEqual([{ type: "a" }]);
    expect(p.push('ta: {"type":"b"}\n\n: heartbeat\n')).toEqual([{ type: "b" }]);
    p.reset();
    expect(p.push('id: 2\ndata: {"type":"b"}\n\nid: 3\ndata: {"type":"c"}\n\ndata: nope\n')).toEqual([{ type: "c" }]);
    expect(p.lastSeq).toBe(3);
  });
  test("approvals opened and resolved", () => {
    const open = new Map<string, Approval>();
    const target = { id: "/api/agents/space/director:run", topicId: 7, delegate: false };
    expect(applyEvent(open, { type: "approval_request", id: "r1", tool: "Bash", title: "Run it?", questions: [{ id: "q", question: "Which?", options: [{ label: "A" }], multiSelect: false }] }, target)).toBe(true);
    expect(open.get("r1")).toMatchObject({ key: "/api/agents/space/director:run#r1", topicId: 7, title: "Run it?", questions: [{ id: "q", question: "Which?", options: [{ label: "A", description: "" }] }] });
    expect(applyEvent(open, { type: "approval_request", id: "r1" }, target)).toBe(false);
    expect(applyEvent(open, { type: "assistant" }, target)).toBe(false);
    expect(applyEvent(open, { type: "approval_resolved", id: "r1", decision: "allow" }, target)).toBe(true);
    expect(open.size).toBe(0);
  });
  test("which runs are followed: the Director's of a needs-you topic, and its waiting delegates'", () => {
    const tp = (over: Partial<Topic>): Topic => ({ id: 1, title: "t", sessionId: "s", runId: "run-1", state: "needs-you", summary: "", createdAt: "", lastActiveAt: "", archived: false, ...over });
    const delegations = [
      { id: 1, state: "waiting", to: { agent: "space/engineer", role: "engineer", title: "Engineer", machine: "", runId: "d-1" } },
      { id: 2, state: "waiting", to: { agent: "david/space/engineer", role: "e2", title: "E2", machine: "david", runId: "d-2" } },
      { id: 3, state: "done", to: { agent: "space/engineer", role: "engineer", title: "Engineer", machine: "", runId: "d-3" } },
    ];
    expect(followTargets([tp({ delegations })]).map((t) => `${t.base}:${t.runId}:${t.delegate}`)).toEqual([
      "/api/agents/space/director:run-1:false",
      "/api/agents/space/engineer:d-1:true",
      "/api/peers/david/agents/space/engineer:d-2:true",
    ]);
    expect(followTargets([tp({ state: "working" }), tp({ runId: null }), tp({ archived: true })])).toEqual([]);
    expect(agentBase("nope")).toBeNull();
  });
});

describe("validation of what the page sends", () => {
  test("ids, keys, answers", () => {
    expect(isId(3)).toBe(true);
    for (const v of [0, -1, 1.5, "3", Number.NaN, 2 ** 40]) expect(isId(v)).toBe(false);
    expect(isKey("a#b")).toBe(true);
    expect(isKey("")).toBe(false);
    expect(isKey("x".repeat(600))).toBe(false);
    expect(asAnswers(undefined)).toBeUndefined();
    expect(asAnswers({ q: ["A"] })).toEqual({ q: ["A"] });
    expect(asAnswers({ q: "A" })).toBe(false);
    expect(asAnswers([["A"]])).toBe(false);
    expect(asAnswers({ q: [1] })).toBe(false);
  });
});

describe("against a stand-in Space", () => {
  let fake: FakeSpace | null = null;
  afterEach(() => {
    fake?.stop();
    fake = null;
  });
  const service = (mode: FakeMode, bearer?: string) => {
    fake = startFakeSpace({ mode });
    const client = new SpaceClient({ baseUrl: fake.url, bearer: async () => bearer, local: true });
    let changes = 0;
    const s = new OrdersService(client, () => changes++);
    return { s, client, changes: () => changes };
  };
  const until = async (fn: () => boolean) => {
    for (let i = 0; i < 100 && !fn(); i++) await Bun.sleep(20);
  };

  test("the list, and the approvals its needs-you topics wait on", async () => {
    const { s } = service("full", "tok");
    const r = await s.list();
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.data.map((i) => i.topic.id)).toEqual([11, 12, 13, 14, 15, 16, 17]);
    await until(() => s.approvals.approvalsOf(11).length > 0 && s.approvals.approvalsOf(16).length > 0);
    const again = await s.list({ said: true });
    if (!again.ok) throw new Error("list");
    const eleven = again.data.find((i) => i.topic.id === 11)!;
    expect(eleven.approvals[0]).toMatchObject({ requestId: "req-1", title: "要发给 3 个人，确认吗？", delegate: false });
    expect(eleven.said).toBe("把这周的周报发给项目组的三个人");
    expect(again.data.find((i) => i.topic.id === 16)!.approvals[0]!.questions?.[0]?.question).toBe("会议定在哪天？");
    s.stopAll();
  });

  test("answering goes to the run's approval route with a bearer and no Origin", async () => {
    const { s } = service("full", "tok");
    await s.list();
    await until(() => s.approvals.approvalsOf(11).length > 0);
    const key = s.approvals.approvalsOf(11)[0]!.key;
    expect(await s.answer(key, "allow")).toEqual({ ok: true, data: true });
    expect(fake!.calls.at(-1)).toMatchObject({ method: "POST", path: "/api/agents/space/director/runs/run-11/approvals/req-1", body: { decision: "allow" }, auth: "Bearer tok", origin: null });
    expect(s.approvals.approvalsOf(11)).toEqual([]);
    expect((await s.answer(key, "deny")).ok).toBe(false); // no longer open
    expect((await s.answer("unknown", "deny")).ok).toBe(false);
    s.stopAll();
  });

  test("a write without a bearer carries the Space's Origin", async () => {
    const { s } = service("full");
    expect(await s.resend(15)).toEqual({ ok: true, data: true });
    expect(fake!.calls.at(-1)).toMatchObject({ method: "POST", path: "/api/orders/150/resend", auth: null, origin: fake!.url });
    s.stopAll();
  });

  const ctx = { lang: "zh" as const, apps: async () => ({}), members: async () => ({}) };
  test("the thread: what was said, then the Director's last reply, status line out", async () => {
    const { s } = service("full", "tok");
    const d = await s.detail(13, ctx);
    if (!d.ok) throw new Error("detail");
    const said = d.data.items.find((i) => i.kind === "said");
    expect(said && said.kind === "said" && said.text).toBe("把桌面上的截图整理到一个文件夹");
    const reply = d.data.items.findLast((i) => i.kind === "reply");
    expect(reply && reply.kind === "reply" && reply.text).toBe("整理好了：桌面上的 24 张截图都在「截图 11 月」文件夹里。\n\n- 按日期命名\n- 重复的 3 张放进了「重复」子文件夹");
    expect(d.data.resend).toBe(130);
    const w = await s.detail(12, ctx); // working, no transcript: no reply, a working line
    expect(w.ok && w.data.items.some((i) => i.kind === "reply")).toBe(false);
    expect(w.ok && w.data.items.at(-1)?.kind).toBe("working");
    expect(await s.detail(999, ctx)).toMatchObject({ ok: false, problem: { kind: "gone" } });
    s.stopAll();
  });

  test("delete: archive the topic, then delete its orders", async () => {
    const { s } = service("full", "tok");
    expect(await s.remove(13)).toEqual({ ok: true, data: true });
    expect(fake!.calls.map((c) => `${c.method} ${c.path}`)).toEqual(["PATCH /api/orders/topics/13", "DELETE /api/orders/130"]);
    expect(fake!.calls[0]!.body).toEqual({ archived: true });
    const r = await s.list();
    expect(r.ok && r.data.some((i) => i.topic.id === 13)).toBe(false);
    s.stopAll();
  });

  test("each kind of trouble", async () => {
    expect(await service("signin").s.list()).toMatchObject({ ok: false, problem: { kind: "signin" } });
    fake!.stop();
    expect(await service("unsupported", "tok").s.list()).toMatchObject({ ok: false, problem: { kind: "unsupported" } });
    fake!.stop();
    expect(await service("error", "tok").s.list()).toMatchObject({ ok: false, problem: { kind: "error", message: "database is locked" } });
    fake!.stop();
    expect(await service("not-a-space").s.list()).toMatchObject({ ok: false, problem: { kind: "not-a-space" } });
    fake!.stop();
    expect(await service("empty", "tok").s.list()).toEqual({ ok: true, data: [] });
    const gone = new OrdersService(new SpaceClient({ baseUrl: "http://127.0.0.1:9", bearer: async () => undefined, local: true }), () => {});
    expect(await gone.list()).toMatchObject({ ok: false, problem: { kind: "not-found" } });
  });

  test("identify: only ai-space counts", async () => {
    const { client } = service("full");
    expect(await client.identify()).toEqual({ ok: true, data: { product: "ai-space", version: "0.0.0-fake" } });
    fake!.stop();
    const other = service("not-a-space");
    expect(await other.client.identify()).toMatchObject({ ok: false, problem: { kind: "not-a-space" } });
  });

  test("only API paths are called", async () => {
    const { client } = service("full");
    await expect(client.json("GET", "/etc/passwd")).rejects.toThrow("not an API path");
  });
});
