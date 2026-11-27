import { describe, expect, test } from "bun:test";
import { checkImage, fieldHeight, sendBlock, sendsOnEnter } from "./composer.ts";
import { asTeamPatch, modelGroups, modelLabel, teamBody, teamView } from "./team.ts";
import { assembleThread, briefGoal, currentStep, durationWords, fileName, helperState, stepLines, stepOf, turnsOf, type ThreadInput } from "./thread.ts";
import type { Order, Topic, TranscriptMessage } from "./types.ts";

const topic = (over: Partial<Topic> = {}): Topic => ({ id: 1, title: "T", sessionId: "s1", runId: null, state: "done", summary: "", createdAt: "2026-11-26T10:00:00Z", lastActiveAt: "2026-11-26T10:10:00Z", archived: false, ...over });
const order = (id: number, iso: string, over: Partial<Order> = {}): Order => ({ id, topicId: 1, text: `说 ${id}`, via: "type", createdAt: iso, waiting: false, ...over }) as Order;
const ms = (iso: string) => Date.parse(iso);

describe("tool calls in plain words", () => {
  test("the table", () => {
    expect(stepOf({ name: "Read", input: "/Users/me/项目/预算.xlsx" })).toEqual({ kind: "read", name: "预算.xlsx" });
    expect(stepOf({ name: "Edit", input: "~/a/b/行程.docx" })).toEqual({ kind: "edit", name: "行程.docx" });
    expect(stepOf({ name: "Write", input: '{"x":1}' })).toBe("other");
    expect(stepOf({ name: "WebSearch", input: "杭州 高铁" })).toEqual({ kind: "web-search", name: "杭州 高铁" });
    expect(stepOf({ name: "WebFetch", input: "https://www.12306.cn/index" })).toEqual({ kind: "web-open", name: "12306.cn" });
    expect(stepOf({ name: "Bash", input: "ls -la" })).toEqual({ kind: "command" });
    expect(stepOf({ name: "Bash", input: "space delegate start engineer" })).toBeNull();
    expect(stepOf({ name: "Bash", input: "curl -s http://x/api/call/ai-usage/summary" }, { "ai-usage": "AI 用量" })).toEqual({ kind: "app", name: "AI 用量" });
    expect(stepOf({ name: "Bash", input: "curl http://x/api/call/unknown/x" })).toBe("other");
    expect(stepOf({ name: "TodoWrite", input: "[...]" })).toBe("other");
    expect(fileName("/a/b/")).toBe("b");
  });
  test("repeats fold, commands count, the rest is 还有 N 步", () => {
    const calls = [
      { name: "Read", input: "/a/x.md" },
      { name: "Read", input: "/a/x.md" },
      { name: "Bash", input: "a" },
      { name: "Bash", input: "b" },
      { name: "Bash", input: "c" },
      { name: "TodoWrite", input: "" },
      { name: "Bash", input: "space delegate say 1" },
    ];
    expect(stepLines(calls)).toEqual({ steps: [{ kind: "read", name: "x.md" }, { kind: "command", n: 3 }], more: 1 });
    expect(stepLines(calls, {}, 1)).toEqual({ steps: [{ kind: "read", name: "x.md" }], more: 4 });
    expect(currentStep(calls)).toBeNull(); // the last call with words is the TodoWrite: none
    expect(currentStep(calls.slice(0, 5))).toEqual({ kind: "command" });
    expect(currentStep([{ name: "TodoWrite", input: "" }])).toBeNull();
  });
  test("durations", () => {
    expect(durationWords(48_000, "zh")).toBe("48 秒");
    expect(durationWords(160_000, "zh")).toBe("2 分 40 秒");
    expect(durationWords(120_000, "zh")).toBe("2 分钟");
    expect(durationWords(3_900_000, "zh")).toBe("1 小时 5 分");
    expect(durationWords(72_000, "en")).toBe("1 min 12 s");
    expect(durationWords(-5, "en")).toBe("0 s");
  });
  test("a helper's state and goal", () => {
    expect(["running", "waiting", "done", "error", "timeout", "stopped", "interrupted"].map(helperState)).toEqual(["running", "waiting", "done", "failed", "failed", "stopped", "failed"]);
    expect(briefGoal("Goal: 改 /Users/me/repo/src/a.ts 的标题\nWhere: x")).toBe("改 a.ts 的标题");
  });
});

const messages: TranscriptMessage[] = [
  { role: "user", text: "〔Order #1 · typed · 2026-11-26T10:00:00Z〕\n查票" },
  { role: "ai", text: "", steps: [{ kind: "text", text: "口谕：查票" }, { kind: "tool", name: "WebFetch", input: "https://12306.cn" }, { kind: "text", text: "查到了。\n〔状态: done〕" }] },
  { role: "user", text: "〔Delegation #5 · engineer · done〕\nresult" },
  { role: "ai", text: "", steps: [{ kind: "text", text: "工程师做完了。" }] },
  { role: "user", text: "〔Order #2 · spoken · 2026-11-26T10:05:00Z · screenshot attached〕\n〔Order #3 · typed · x〕\n再订酒店" },
  { role: "ai", text: "", steps: [{ kind: "tool", name: "Read", input: "/a/预算.xlsx" }, { kind: "text", text: "需要你确认。" }] },
];

describe("turns", () => {
  test("grouped by the order and delegation headers", () => {
    const turns = turnsOf(messages);
    expect(turns.map((t) => [t.orders, t.delegation, t.text])).toEqual([
      [[1], undefined, "查到了。"],
      [[], 5, "工程师做完了。"],
      [[2, 3], undefined, "需要你确认。"],
    ]);
    expect(turns[0]!.calls).toEqual([{ name: "WebFetch", input: "https://12306.cn", failed: false }]);
    expect(turnsOf([{ role: "user", text: "<system>x</system>\n你好" }])[0]!.said).toBe("你好");
  });
});

describe("the thread", () => {
  const base = (over: Partial<ThreadInput> = {}): ThreadInput => ({
    topic: topic(),
    orders: [order(1, "2026-11-26T10:00:00Z", { runId: "r1" }), order(2, "2026-11-26T10:05:00Z", { runId: "r3", via: "voice", image: { mime: "image/png", bytes: 1, url: "/x" } }), order(3, "2026-11-26T10:05:01Z", { runId: "r3" })],
    messages,
    runs: [
      { id: "r1", startedAt: ms("2026-11-26T10:00:01Z"), finishedAt: ms("2026-11-26T10:00:49Z"), status: "done" },
      { id: "r2", startedAt: ms("2026-11-26T10:03:00Z"), finishedAt: ms("2026-11-26T10:03:20Z"), status: "done", message: "〔Delegation #5 · engineer · done〕\n…" },
      { id: "r3", startedAt: ms("2026-11-26T10:05:02Z"), finishedAt: ms("2026-11-26T10:07:42Z"), status: "done" },
    ],
    delegations: [
      { id: 5, state: "done", to: { agent: "space/engineer", role: "engineer", title: "Engineer", machine: "", runId: null }, createdAt: "2026-11-26T10:01:00Z", endedAt: "2026-11-26T10:02:50Z", notes: [{ kind: "brief", text: "Goal: 查票" }, { kind: "result", text: "有票。\n〔状态: done〕" }] },
      { id: 6, state: "running", to: { agent: "space/designer", role: "designer", title: "Designer", machine: "", runId: "x" }, createdAt: "2026-11-26T10:06:00Z", notes: [{ kind: "brief", text: "Goal: 找酒店" }] },
    ],
    approvals: [],
    live: null,
    members: { engineer: "工程师" },
    ...over,
  });

  test("time order: said, worked, reply per turn; helpers where they were handed over or answered", () => {
    const items = assembleThread(base());
    expect(items.map((i) => `${i.kind}:${i.key}`)).toEqual(["said:o-1", "worked:w-0", "reply:r-0", "helper:d-5", "worked:w-1", "reply:r-1", "said:o-2", "said:o-3", "worked:w-2", "reply:r-2", "helper:d-6"]);
    const w = items.find((i) => i.key === "w-2");
    expect(w).toMatchObject({ startedAt: ms("2026-11-26T10:05:02Z"), endedAt: ms("2026-11-26T10:07:42Z"), steps: [{ kind: "read", name: "预算.xlsx" }] });
    expect(items.find((i) => i.key === "o-2")).toMatchObject({ voice: true, image: true, orderId: 2 });
    expect(items.find((i) => i.key === "d-5")).toMatchObject({ state: "done", title: "工程师", body: "有票。", open: true });
    expect(items.find((i) => i.key === "d-6")).toMatchObject({ state: "running", title: "Designer", body: "找酒店", open: false });
  });

  test("a working topic ends with the working line over the live turn, with its stop target", () => {
    const items = assembleThread(
      base({
        topic: topic({ state: "working", runId: "r3" }),
        runs: [...base().runs.slice(0, 2), { id: "r3", startedAt: ms("2026-11-26T10:05:02Z"), finishedAt: null, status: "running" }],
        live: { runId: "r3", calls: [{ name: "Read", input: "/a/预算.xlsx" }, { name: "WebSearch", input: "杭州 酒店" }], text: "" },
      }),
    );
    const last = items.at(-1)!;
    expect(last).toMatchObject({ kind: "working", step: { kind: "web-search", name: "杭州 酒店" }, stop: { kind: "run", runId: "r3" } });
    expect(items.find((i) => i.key === "w-2")).toMatchObject({ running: true, endedAt: null });
  });

  test("approvals at the end; a failed topic whose order never started says so; no transcript uses the summary", () => {
    const a = { key: "k", topicId: 1, requestId: "q", tool: "Bash", title: "rm", detail: "", delegate: false };
    expect(assembleThread(base({ approvals: [a] })).at(-1)).toMatchObject({ kind: "ask" });
    const failed = assembleThread({ ...base(), topic: topic({ state: "failed", summary: "The Director's turn did not start" }), orders: [order(9, "2026-11-26T10:00:00Z", { waiting: true })], messages: null, runs: [], delegations: [] });
    expect(failed.map((i) => i.kind)).toEqual(["said", "note"]);
    const plain = assembleThread({ ...base(), topic: topic({ summary: "好了\n〔状态: done〕" }), orders: [order(9, "2026-11-26T10:00:00Z")], messages: null, runs: [], delegations: [] });
    expect(plain.map((i) => [i.kind, i.kind === "reply" ? i.text : ""])).toEqual([["said", ""], ["reply", "好了"]]);
  });

  test("a working helper with no Director run: its stop is the delegation's", () => {
    const items = assembleThread(base({ topic: topic({ state: "working", runId: null }) }));
    expect(items.at(-1)).toMatchObject({ kind: "working", helper: "Designer", stop: { kind: "delegation", id: 6 } });
  });
});

describe("the composer", () => {
  test("send needs words; a picture alone asks for some", () => {
    expect(sendBlock({ text: " ", image: null, sending: false })).toBe("empty");
    expect(sendBlock({ text: "", image: { name: "a", mime: "image/png", bytes: 1, data: "" }, sending: false })).toBe("needs-words");
    expect(sendBlock({ text: "好", image: null, sending: false })).toBeNull();
    expect(sendBlock({ text: "好", image: null, sending: true })).toBe("sending");
    expect(sendBlock({ text: "x".repeat(20_001), image: null, sending: false })).toBe("too-long");
  });
  test("Enter sends, Shift+Enter and an IME's Enter do not; the field grows to five lines", () => {
    expect(sendsOnEnter({ key: "Enter", shiftKey: false })).toBe(true);
    expect(sendsOnEnter({ key: "Enter", shiftKey: true })).toBe(false);
    expect(sendsOnEnter({ key: "Enter", shiftKey: false, isComposing: true })).toBe(false);
    expect([fieldHeight(10), fieldHeight(48), fieldHeight(500)]).toEqual([24, 48, 120]);
  });
  test("pictures: PNG or JPEG by their bytes, at most 4 MB", () => {
    expect(checkImage(new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0]))).toEqual({ ok: true, mime: "image/png" });
    expect(checkImage(new Uint8Array([0xff, 0xd8, 0xff, 0xe0]))).toEqual({ ok: true, mime: "image/jpeg" });
    expect(checkImage(new Uint8Array([0x47, 0x49, 0x46, 0x38]))).toEqual({ ok: false, reason: "type" });
    expect(checkImage(new Uint8Array(4 * 1024 * 1024 + 1))).toEqual({ ok: false, reason: "size" });
  });
});

describe("permission and model", () => {
  const body = {
    members: [{ role: "director", permission: "full", model: "claude/advanced" }, { role: "engineer", permission: "edit", model: null }],
    options: [
      { value: "claude/basic", runtime: "claude", tier: "basic", model: "haiku" },
      { value: "claude/advanced", runtime: "claude", tier: "advanced", model: "opus" },
      { value: "codex/junior", runtime: "codex", tier: "junior", model: "gpt-5.5", unavailable: "not installed" },
      { bad: true },
    ],
  };
  test("the Director's row and the Space's own options", () => {
    const v = teamView(body)!;
    expect(v.permission).toBe("full");
    expect(v.options.map((o) => o.value)).toEqual(["claude/basic", "claude/advanced", "codex/junior"]);
    expect(modelGroups(v.options).map((g) => [g.runtime, g.items.map((i) => i.tier)])).toEqual([["claude", ["advanced", "basic"]], ["codex", ["junior"]]]);
    expect(modelLabel(v)).toEqual({ kind: "model", name: "Opus" });
    expect(modelLabel({ model: null, options: [] })).toEqual({ kind: "default" });
    expect(teamView({ members: [{ role: "engineer", permission: "ask" }] })).toBeNull();
    expect(teamView(null)).toBeNull();
  });
  test("a change is one field of the Director, checked against the list", () => {
    const v = teamView(body)!;
    expect(asTeamPatch({ permission: "edit" }, v.options)).toEqual({ permission: "edit" });
    expect(asTeamPatch({ permission: "root" }, v.options)).toBeNull();
    expect(asTeamPatch({ model: "claude/basic" }, v.options)).toEqual({ model: "claude/basic" });
    expect(asTeamPatch({ model: null }, v.options)).toEqual({ model: null });
    expect(asTeamPatch({ model: "codex/junior" }, v.options)).toBeNull(); // unavailable
    expect(asTeamPatch({ model: "x/y" }, v.options)).toBeNull();
    expect(asTeamPatch({ model: null, permission: "ask" }, v.options)).toBeNull();
    expect(teamBody({ permission: "ask" })).toEqual({ members: [{ role: "director", permission: "ask" }] });
  });
});
