import { afterEach, describe, expect, test } from "bun:test";
import { type FakeSpace, startFakeSpace } from "../../dev/fake-space.ts";
import type { LiveTurn } from "../shared/thread.ts";
import { applyLiveEvent } from "./live-runs.ts";
import { OrdersService } from "./orders.ts";
import { sendOrder } from "./send.ts";
import { SpaceClient } from "./space-client.ts";
import { TeamService } from "./team.ts";
import { asFollowUp, asStopTarget } from "./validate.ts";

const PNG_B64 = "iVBORw0KGgoAAAANSUhEUgAAAAIAAAACCAYAAABytg0kAAAAFklEQVR4nGNk+M/AwMDAxMDAwMDAAAAQHQEDJ5o0TQAAAABJRU5ErkJggg==";

describe("the live turn", () => {
  test("tool calls and words from the stream; an error marks the last call", () => {
    const turn: LiveTurn = { runId: "r", calls: [], text: "" };
    expect(applyLiveEvent(turn, { type: "assistant", message: { content: [{ type: "tool_use", name: "Read", input: { file_path: "/a/b.md" } }] } })).toBe(true);
    applyLiveEvent(turn, { type: "user", message: { content: [{ type: "tool_result", is_error: true }] } });
    expect(applyLiveEvent(turn, { type: "assistant", message: { content: [{ type: "text", text: "好了" }] } })).toBe(true);
    expect(applyLiveEvent(turn, { type: "approval_request" })).toBe(false);
    expect(turn).toEqual({ runId: "r", calls: [{ name: "Read", input: "/a/b.md", failed: true }], text: "好了" });
  });
});

describe("what the page sends for the thread", () => {
  test("stop targets", () => {
    expect(asStopTarget({ kind: "run", runId: "run-12" })).toEqual({ kind: "run", runId: "run-12" });
    expect(asStopTarget({ kind: "run", runId: "../x" })).toBeNull();
    expect(asStopTarget({ kind: "delegation", id: 3 })).toEqual({ kind: "delegation", id: 3 });
    expect(asStopTarget({ kind: "delegation", id: -1 })).toBeNull();
  });
  test("a follow-up: words, a UUID, a picture whose bytes say what it is", () => {
    const id = "6f1f7a52-6d8b-4a9e-9b0e-0c1f2a3b4c5d";
    expect(asFollowUp({ topicId: 12, text: "好", id })).toEqual({ topicId: 12, text: "好", id });
    expect(asFollowUp({ topicId: 12, text: " ", id })).toBeNull();
    expect(asFollowUp({ topicId: 12, text: "好", id: "x" })).toBeNull();
    expect(asFollowUp({ topicId: 12, text: "好", id, image: { mime: "image/png", data: PNG_B64 } })).toMatchObject({ image: { mime: "image/png" } });
    expect(asFollowUp({ topicId: 12, text: "好", id, image: { mime: "image/jpeg", data: PNG_B64 } })).toBeNull(); // claims JPEG, is a PNG
    expect(asFollowUp({ topicId: 12, text: "好", id, image: { mime: "image/png", data: btoa("GIF89a") } })).toBeNull();
  });
});

describe("the thread on a stand-in Space", () => {
  let fake: FakeSpace | null = null;
  afterEach(() => {
    fake?.stop();
    fake = null;
  });
  const setup = () => {
    fake = startFakeSpace({ mode: "full" });
    const client = new SpaceClient({ baseUrl: fake.url, bearer: async () => "tok", local: true });
    return { client, orders: new OrdersService(client, () => {}), team: new TeamService(client) };
  };
  const ctx = { lang: "zh" as const, apps: async () => ({ calendar: "日历" }), members: async () => ({ engineer: "工程师", designer: "设计师" }) };

  test("several turns, two helpers, the live turn and its stop", async () => {
    const { orders } = setup();
    let r = await orders.detail(12, ctx);
    for (let i = 0; i < 50 && r.ok && !r.data.items.some((x) => x.kind === "working" && x.step?.kind === "read"); i++) {
      await Bun.sleep(20);
      r = await orders.detail(12, ctx);
    }
    if (!r.ok) throw new Error("detail");
    const kinds = r.data.items.map((i) => i.key);
    expect(kinds).toEqual(["o-120", "w-0", "r-0", "d-31", "w-1", "r-1", "o-121", "w-2", "r-2", "d-32", "working"]);
    const w0 = r.data.items[1]!;
    expect(w0.kind === "worked" && w0.steps).toEqual([
      { kind: "read", name: "出差预算.xlsx" },
      { kind: "edit", name: "行程-周五.docx" },
      { kind: "web-search", name: "杭州 滨江 酒店" },
      { kind: "web-open", name: "12306.cn" },
      { kind: "command", n: 2 },
      { kind: "app", name: "日历" },
    ]);
    expect(w0.kind === "worked" && [w0.more, w0.endedAt! - w0.startedAt!]).toEqual([2, 160_000]);
    expect(r.data.items.find((i) => i.key === "d-31")).toMatchObject({ state: "done", title: "工程师", open: true });
    expect(r.data.items.find((i) => i.key === "d-32")).toMatchObject({ state: "running", title: "设计师", body: "在滨江找两家能开发票的酒店" });
    expect(r.data.items.find((i) => i.key === "o-121")).toMatchObject({ image: true, voice: false });
    expect(r.data.items.at(-1)).toMatchObject({ kind: "working", step: { kind: "read", name: "酒店候选.md" }, stop: { kind: "run", runId: "run-12" } });
    // nothing technical: no tool names, paths or JSON in what the page gets
    const json = JSON.stringify(r.data.items);
    for (const bad of ["Bash", "TodoWrite", "/Users/", "space delegate", "curl", "〔"]) expect(json).not.toContain(bad);
    expect(await orders.stop({ kind: "run", runId: "run-12" })).toEqual({ ok: true, data: true });
    expect(await orders.stop({ kind: "delegation", id: 32 })).toEqual({ ok: true, data: true });
    expect(fake!.calls.slice(-2).map((c) => c.path)).toEqual(["/api/agents/space/director/runs/run-12/stop", "/api/delegations/32/stop"]);
    orders.stopAll();
  });

  test("a question without an approval ends with its question; a failed order that never started says so", async () => {
    const { orders } = setup();
    const q = await orders.detail(18, ctx);
    expect(q.ok && q.data.items.at(-1)).toMatchObject({ kind: "reply", text: "滨江有两家离客户公司近：一家 ¥520，一家 ¥680。要哪家？" });
    const f = await orders.detail(19, ctx);
    expect(f.ok && f.data.items.map((i) => i.kind)).toEqual(["said", "note"]);
    const turn = await orders.detail(15, ctx); // a failed turn: its words say why
    expect(turn.ok && turn.data.items.filter((i) => i.kind === "reply").map((i) => i.kind === "reply" && i.text)).toEqual(["网银要先登录，我进不去。"]);
    orders.stopAll();
  });

  test("the working row on Home carries its current step", async () => {
    const { orders } = setup();
    await orders.list({ said: true, apps: ctx.apps });
    let row;
    for (let i = 0; i < 50 && !row?.step; i++) {
      await Bun.sleep(20);
      const r = await orders.list({ said: true, apps: ctx.apps });
      row = r.ok ? r.data.find((x) => x.topic.id === 12) : undefined;
    }
    expect(row?.step).toEqual({ kind: "read", name: "酒店候选.md" });
    expect(row?.said).toBe("准备周五去杭州出差：查票、订酒店、把行程发我");
    orders.stopAll();
  });

  test("a follow-up with a picture goes to the topic", async () => {
    const { client } = setup();
    const r = await sendOrder(client, { text: "这张图", id: "6f1f7a52-6d8b-4a9e-9b0e-0c1f2a3b4c5d", via: "type", topic: 13, image: { mediaType: "image/png", data: PNG_B64 } });
    expect(r.ok).toBe(true);
    expect(fake!.calls.at(-1)).toMatchObject({ method: "POST", path: "/api/orders", body: { text: "这张图", topic: 13, via: "type", image: { mediaType: "image/png", data: PNG_B64 } } });
  });

  test("permission and model: read, changed one field at a time, checked against the list", async () => {
    const { team } = setup();
    const v = await team.get();
    expect(v.ok && v.data).toMatchObject({ permission: "edit", model: "claude/advanced" });
    expect(v.ok && v.data?.options.length).toBe(8);
    const full = await team.set({ permission: "full" });
    expect(full.ok && full.data.permission).toBe("full");
    expect(fake!.calls.at(-1)).toMatchObject({ method: "PUT", path: "/api/team", body: { members: [{ role: "director", permission: "full" }] } });
    expect((await team.set({ model: "codex/advanced" })).ok).toBe(false); // unavailable: never sent
    expect(fake!.calls.at(-1)!.body).toEqual({ members: [{ role: "director", permission: "full" }] });
    const def = await team.set({ model: null });
    expect(def.ok && def.data.model).toBeNull();
    expect(await team.titles("zh")).toMatchObject({ director: "总管", engineer: "工程师" });
  });

  test("a Space without a team route: no pills", async () => {
    fake = startFakeSpace({ mode: "full" });
    const client = new SpaceClient({ baseUrl: fake.url, bearer: async () => "tok", local: true });
    // An unknown route answers 404 like an older Space's /api/team.
    const t = new TeamService({ ...client, json: (m: string, p: string, b?: unknown) => client.json(m as "GET", p.replace("/api/team", "/api/no-team"), b) } as unknown as SpaceClient);
    expect(await t.get()).toEqual({ ok: true, data: null });
  });
});
