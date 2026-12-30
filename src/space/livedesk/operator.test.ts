import { afterAll, describe, expect, test } from "bun:test";
import { createGatewayRoutes, GATEWAY_PREFIX } from "../gateway/api.ts";
import { parseGatewayYaml } from "../gateway/config.ts";
import { ModelGateway } from "../gateway/service.ts";
import { loadLivedeskConfig, OPERATOR_SHOT_WIDTH } from "./config.ts";
import { FakeOperatorModel } from "./fake_model.ts";
import { resolveOperator } from "./index.ts";
import { batchStop, gateLook, gatewayOperatorModel, irreversibleWords, OPERATOR_BATCH_MAX, OPERATOR_GATE_REFUSALS, type OperatorDeps, OperatorModelError, OperatorRun, type OperatorRow, parseChat, readBackMismatch, smallerShot, stepLabel, taskRelation, taskTokens } from "./operator.ts";
import { GATE_ROLES, publishVerb, yesCovers } from "./tools/guard.ts";
import { operatorPrompt } from "./prompt.ts";
import type { Tool, ToolCall } from "./types.ts";

const started: { stop: () => void }[] = [];
afterAll(() => {
  for (const s of started) s.stop();
});

/** A vendor's OpenAI-style chat endpoint on an ephemeral port, behind the real gateway. */
function gatewayWith(answer: (body: Record<string, unknown>) => Response) {
  const seen: Record<string, unknown>[] = [];
  const vendor = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    async fetch(req) {
      const body = (await req.json()) as Record<string, unknown>;
      seen.push(body);
      return answer(body);
    },
  });
  started.push({ stop: () => vendor.stop(true) });
  const { config } = parseGatewayYaml(`providers:\n  gem: { openai: 'http://127.0.0.1:${vendor.port}/v1beta/openai', apiKeyEnv: K, models: [flash-lite] }\n`, { K: "sk-test" });
  const gateway = new ModelGateway({ config, log: () => {} });
  const server = Bun.serve({ port: 0, hostname: "127.0.0.1", routes: createGatewayRoutes(gateway), fetch: () => new Response("nope", { status: 404 }) });
  started.push({ stop: () => server.stop(true) });
  gateway.listen(`http://127.0.0.1:${server.port}${GATEWAY_PREFIX}`);
  return { gateway, seen };
}

const chat = (message: Record<string, unknown>, usage = { prompt_tokens: 1300, completion_tokens: 25 }) =>
  new Response(JSON.stringify({ choices: [{ message }], usage }), { headers: { "content-type": "application/json" } });

describe("the Operator's model through the built-in gateway", () => {
  test("one request: the tools as functions, tool_choice required, the effort; its call back with Gemini's thought signature kept; one ledger row with the gateway's figures", async () => {
    const { gateway, seen } = gatewayWith(() =>
      chat({ role: "assistant", content: null, tool_calls: [{ id: "f1", type: "function", function: { name: "computer", arguments: '{"commands":"click 500 500 \\"OK\\""}' }, extra_content: { google: { thought_signature: "sig==" } } }] }),
    );
    const rows: OperatorRow[] = [];
    const m = gatewayOperatorModel({ link: gateway.link, model: "gem/flash-lite", effort: "minimal", record: (r) => rows.push(r) });
    const tool = { name: "computer", description: "d", parameters: { type: "object" } };
    const reply = await m.step({ messages: [{ role: "user", content: "hi" }], tools: [tool], signal: new AbortController().signal });
    expect(seen[0]).toMatchObject({ model: "flash-lite", tool_choice: "required", reasoning_effort: "minimal", tools: [{ type: "function", function: tool }] });
    expect(reply.calls).toEqual([{ id: "f1", name: "computer", args: { commands: 'click 500 500 "OK"' } }]);
    expect(reply.usage).toEqual({ inputTokens: 1300, outputTokens: 25 });
    expect(JSON.stringify((reply as { raw?: unknown }).raw)).toContain("thought_signature");
    m.finish?.({ ok: true, startedAt: 1, durationMs: 2000, steps: 1 });
    expect(rows).toEqual([expect.objectContaining({ model: "gem/flash-lite", ok: true, durationMs: 2000, usage: expect.objectContaining({ inputTokens: 1300, outputTokens: 25 }) })]);
  });

  test("a refusal is an error with the vendor's words; a rate limit carries its wait", async () => {
    const { gateway } = gatewayWith(() => new Response(JSON.stringify([{ error: { message: "quota", code: 429 } }]), { status: 429, headers: { "content-type": "application/json", "retry-after": "3" } }));
    const m = gatewayOperatorModel({ link: gateway.link, model: "gem/flash-lite" });
    const e = await m.step({ messages: [], tools: [], signal: new AbortController().signal }).catch((x: unknown) => x);
    expect(e).toBeInstanceOf(OperatorModelError);
    expect((e as OperatorModelError).message).toContain("quota");
    expect((e as OperatorModelError).retryAfterMs).toBe(3000);
  });

  test("parseChat: words without calls, arguments that do not parse, missing ids", () => {
    expect(parseChat(JSON.stringify({ choices: [{ message: { content: "hm" } }] }))).toMatchObject({ calls: [], text: "hm" });
    expect(parseChat(JSON.stringify({ choices: [{ message: { tool_calls: [{ function: { name: "finish", arguments: "{bad" } }] } }] })).calls).toEqual([{ id: "call1", name: "finish", args: {} }]);
    expect(() => parseChat("<html>")).toThrow("not JSON");
  });
});

describe("OperatorRun", () => {
  const tool = (name: string): Tool => ({ decl: { name, description: name, parameters: { type: "object" } }, lane: "serial", scheduling: "when_idle", effect: "screen", run: async () => ({ ok: true }) });
  const deps = (model: FakeOperatorModel, act: OperatorDeps["act"]): OperatorDeps => ({
    model,
    tools: [tool("computer")],
    system: "s",
    screenshot: async () => new Uint8Array([1]),
    act,
    status: () => {},
    trace: () => {},
    now: () => Date.now(),
  });

  test("a short rate limit is waited out once, then the run goes on", async () => {
    let n = 0;
    const model = new FakeOperatorModel(() => {
      if (++n === 1) throw new OperatorModelError("API 429: slow down", 10);
      return { calls: [{ id: "f", name: "finish", args: { outcome: "failed", summary: "No." } }] };
    });
    const r = await new OperatorRun("t", undefined, deps(model, async () => ({ outcome: { kind: "ok", result: {} }, changed: false, toolMs: 0 }))).run();
    expect(r).toMatchObject({ outcome: "failed", summary: "No." });
    expect(n).toBe(2);
  });

  test("a model that keeps failing ends the run as failed, with its words", async () => {
    const model = new FakeOperatorModel(() => {
      throw new Error("API 400: bad tools");
    });
    const r = await new OperatorRun("t", undefined, deps(model, async () => ({ outcome: { kind: "ok", result: {} }, changed: false, toolMs: 0 }))).run();
    expect(r).toMatchObject({ outcome: "failed", summary: expect.stringContaining("bad tools") });
    expect(model.finished).toMatchObject({ ok: false });
  });

  test("actions in a row that change nothing visible end it: it is stuck", async () => {
    const model = new FakeOperatorModel((n) => ({ calls: [{ id: `f${n}`, name: "computer", args: { commands: `click ${n} 1 "A"` } }] }));
    const r = await new OperatorRun("t", undefined, deps(model, async () => ({ outcome: { kind: "ok", result: { screen: "no visible change" } }, changed: false, toolMs: 0 }))).run();
    expect(r).toMatchObject({ outcome: "failed", steps: 4, summary: expect.stringContaining("changed nothing visible") });
  });

  test("no input on this machine ends the run at once, naming the missing grant and where to give it", async () => {
    const model = new FakeOperatorModel((n) => ({ calls: [{ id: `f${n}`, name: "computer", args: { commands: "path 1 1 2 2" } }] }));
    const error = "nothing was sent: the desktop helper has no Accessibility permission, so it may not send the mouse or keys: Accessibility permission for AI Space Screen, for the viewer's mouse and keys (view only until then): System Settings → Privacy & Security → Accessibility, then restart ai-space. Tell the person exactly this; nothing else can do the step until they allow it";
    const r = await new OperatorRun("t", undefined, deps(model, async () => ({ outcome: { kind: "ok", result: {} }, result: { ok: false, code: "NO_PERMISSION", error }, changed: false, toolMs: 0 }))).run();
    expect(r).toMatchObject({ outcome: "failed", steps: 1 });
    expect(r.summary).toContain("no Accessibility permission");
    expect(r.summary).toContain("System Settings → Privacy & Security → Accessibility");
    expect(r.summary).not.toContain("Tell the person");
  });

  test("a queued result is not counted as stuck: the run goes on to the next part", async () => {
    const model = new FakeOperatorModel((n) => (n <= 5 ? { calls: [{ id: `f${n}`, name: "computer", args: { commands: "scroll 1 1 0 300" } }] } : { calls: [{ id: "x", name: "finish", args: { outcome: "failed", summary: "No." } }] }));
    const r = await new OperatorRun("t", undefined, deps(model, async () => ({ outcome: { kind: "ok", result: {} }, result: { queued: true }, changed: false, toolMs: 0 }))).run();
    expect(r).toMatchObject({ outcome: "failed", summary: "No." });
  });

  test("a task in one window: open_app with that window first, then every step sees that window's picture and is told it is not in front", async () => {
    const model = new FakeOperatorModel((n) => (n === 1 ? { calls: [{ id: "c", name: "computer", args: { commands: 'click 500 500 "OK"' } }] } : { calls: [{ id: "x", name: "finish", args: { outcome: "done", summary: "Clicked." } }] }));
    const acted: { name: string; args: unknown }[] = [];
    const d = deps(model, async (call) => (acted.push({ name: call.name, args: call.args }), { outcome: { kind: "ok", result: { ok: true } }, changed: true, toolMs: 0 }));
    d.tools = [tool("computer"), tool("open_app")];
    d.screenshot = async () => ({ jpeg: new Uint8Array([9]), window: "LD|b0", inFront: false, undrawn: true });
    const r = await new OperatorRun("click OK", "Google Chrome", d, "LD|").run();
    expect(r).toMatchObject({ outcome: "done" });
    expect(acted[0]).toEqual({ name: "open_app", args: { name: "Google Chrome", window: "LD|" } });
    expect(acted[1]?.name).toBe("computer");
    const said = JSON.stringify(model.requests[0]!.messages);
    expect(said).toContain('The window now: \\"LD|b0\\" (not in front), a picture of that window alone');
    expect(said).toContain("this picture may be older than your last steps");
    // The opener is not a step.
    expect(r.steps).toBe(1);
  });

  test("the step's picture goes re-encoded, at most OPERATOR_SHOT_WIDTH wide; bytes that are no picture go as they are", async () => {
    // A 24-bit BMP (decoded by the system's codecs), stretched to a screen's width and saved at full quality.
    const bmp = (w: number, h: number) => {
      const row = Math.ceil((w * 3) / 4) * 4;
      const out = new Uint8Array(54 + row * h);
      const dv = new DataView(out.buffer);
      out.set([0x42, 0x4d]);
      dv.setUint32(2, out.length, true);
      dv.setUint32(10, 54, true);
      dv.setUint32(14, 40, true);
      dv.setInt32(18, w, true);
      dv.setInt32(22, h, true);
      dv.setUint16(26, 1, true);
      dv.setUint16(28, 24, true);
      for (let y = 0; y < h; y++) for (let x = 0; x < w * 3; x++) out[54 + y * row + x] = (x * 37 + y * 91) % 256;
      return out;
    };
    const big = await new Bun.Image(bmp(64, 40)).resize(2048, 1280, { fit: "fill" }).jpeg({ quality: 100 }).bytes();
    const traced: string[] = [];
    const s = await smallerShot({ jpeg: big, window: "W", inFront: false }, (type) => traced.push(type));
    expect(s).toMatchObject({ window: "W", inFront: false });
    expect(await new Bun.Image(s.jpeg).metadata()).toMatchObject({ width: OPERATOR_SHOT_WIDTH, height: 640 });
    expect(s.jpeg.byteLength).toBeLessThan(big.byteLength);
    expect(traced).toEqual(["operator.picture"]);
    expect(await smallerShot(new Uint8Array([9]))).toEqual(new Uint8Array([9]));
    expect(await smallerShot(undefined)).toBeUndefined();
  });

  describe("several actions in one step", () => {
    const click = (id: string, name: string) => ({ id, name: "computer", args: { commands: `click 1 1 "${name}"` } });
    /** A run whose first answer is `first`, then finish; what ran, how many pictures and requests it took, what it was told. */
    async function batchOf(first: ToolCall[], changed: (n: number) => boolean = () => true, task = "t", o: { result?: (n: number) => Record<string, unknown> | undefined; during?: (run: OperatorRun, n: number) => void } = {}) {
      const model = new FakeOperatorModel((n) => (n === 1 ? { calls: first } : { calls: [{ id: "f", name: "finish", args: { outcome: "done", summary: "Done." } }] }));
      const ran: string[] = [];
      let shots = 0;
      let run: OperatorRun | undefined;
      const d = deps(model, async (call) => {
        ran.push(String(call.args.commands ?? call.name));
        o.during?.(run!, ran.length);
        const result = o.result?.(ran.length);
        return { outcome: { kind: "ok", result: result ?? { ok: true } }, ...(result ? { result } : {}), changed: changed(ran.length), toolMs: 0 };
      });
      d.tools = [tool("computer"), tool("confirm"), tool("ui_act")];
      d.screenshot = async () => (shots++, new Uint8Array([1]));
      run = new OperatorRun(task, undefined, d);
      const report = await run.run();
      return { report, ran, shots, requests: model.requests.length, said: JSON.stringify(model.requests[1]?.messages ?? []) };
    }

    test("the sure actions of one answer run in a row, with one picture and one request after them; at most OPERATOR_BATCH_MAX", async () => {
      const r = await batchOf([click("a", "A"), { id: "b", name: "computer", args: { commands: 'type "hi"' } }, click("c", "C"), click("d", "D"), click("e", "E")]);
      expect(r.ran).toEqual(['click 1 1 "A"', 'type "hi"', 'click 1 1 "C"', 'click 1 1 "D"']);
      expect(OPERATOR_BATCH_MAX).toBe(4);
      expect(r.shots).toBe(2);
      expect(r.requests).toBe(2);
      expect(r.report).toMatchObject({ outcome: "done", steps: 4 });
      expect(r.said).toContain("Results of your 4 actions, in order");
      expect(r.said).toContain("at most 4 actions in one answer");
    });

    test("the first action that changes nothing visible stops the rest", async () => {
      const r = await batchOf([click("a", "A"), click("b", "B"), click("c", "C")], (n) => n !== 2);
      expect(r.ran).toEqual(['click 1 1 "A"', 'click 1 1 "B"']);
      expect(r.said).toContain("changed nothing visible");
      // Every call of the answer has its own result, in order.
      expect(r.said.match(/"role":"tool"/g)?.length).toBe(3);
    });

    test("confirm, finish and the like go alone; a click the gate looks at never runs in a batch, even after a yes", async () => {
      expect((await batchOf([click("a", "A"), { id: "f", name: "finish", args: { outcome: "done", summary: "x" } }])).ran).toEqual(['click 1 1 "A"']);
      expect((await batchOf([{ id: "q", name: "confirm", args: { question: "Post it?" } }, click("p", "Post")], () => true, "post hi")).ran).toEqual(["confirm"]);
      const typed = await batchOf([{ id: "t", name: "computer", args: { commands: 'type "hi"' } }, click("p", "Post")], () => true, "post hi");
      expect(typed.ran).toEqual(['type "hi"']);
      expect(typed.said).toContain("goes alone, on a fresh screenshot");
      expect(batchStop({ done: click("a", "A"), tool: tool("computer"), step: { outcome: { kind: "ok", result: {} }, changed: true, toolMs: 0 }, next: click("b", "Delete"), nextTool: tool("computer"), position: 0, task: "t" })).toContain("goes alone");
    });
    test("a typed text that reads back otherwise stops the rest: nothing more is done to that field on that answer", async () => {
      const r = await batchOf([click("a", "Text box"), { id: "b", name: "computer", args: { commands: 'type "hello world"' } }, click("c", "Bold")], () => true, "t", {
        result: (n) => (n === 2 ? { ok: true, typed: { wanted: "hello world", got: "hello wor", match: false } } : undefined),
      });
      expect(r.ran).toEqual(['click 1 1 "Text box"', 'type "hello world"']);
      expect(r.said).toContain("typed.match is false");
    });

    test("the person's words added during a batch stop it: the next call is planned again with them", async () => {
      const r = await batchOf([click("a", "A"), click("b", "B")], () => true, "t", { during: (run, n) => n === 1 && run.add("the other one") });
      expect(r.ran).toEqual(['click 1 1 "A"']);
      expect(r.said).toContain("The person added");
      expect(r.said).toContain("plan again with it");
    });

    test("after text was typed in a task that posts, Enter or a click with no name never follows in the same answer", async () => {
      const enter = await batchOf([{ id: "t", name: "computer", args: { commands: 'type "hi"' } }, { id: "k", name: "computer", args: { commands: "key enter" } }], () => true, "post hi on X");
      expect(enter.ran).toEqual(['type "hi"']);
      const unnamed = await batchOf([{ id: "t", name: "computer", args: { commands: 'type "hi"' } }, { id: "c", name: "computer", args: { commands: "click 5 5" } }], () => true, "post hi on X");
      expect(unnamed.ran).toEqual(['type "hi"']);
      // Without text typed first, an unnamed click in such a task may follow.
      expect((await batchOf([click("a", "A"), { id: "c", name: "computer", args: { commands: "click 5 5" } }], () => true, "post hi on X")).ran).toEqual(['click 1 1 "A"', "click 5 5"]);
    });
  });

  describe("the gate on irreversible steps", () => {
    const c = (commands: string, extra: Record<string, unknown> = {}) => ({ id: "x", name: "computer", args: { commands, ...extra } });
    const step = (result: Record<string, unknown>, changed: boolean) => ({ outcome: { kind: "ok" as const, result }, result, changed, toolMs: 0 });
    const yes = step({ ok: true, allowed: true }, false);
    const no = step({ ok: true, allowed: false }, false);
    const did = step({ ok: true }, true);
    /** A run whose model makes `calls` in order, then finishes; what it ran, and what the session told it. */
    /** What the computer tool does with a click the gate passed by role (`__gate`): held on a control, run on anything else (`roles`, by the click's name; default button). */
    const byRole = (call: { args: Record<string, unknown> }, roles: Record<string, string>) => {
      if (typeof call.args.__gate !== "string") return undefined;
      const name = /"([^"]+)"\s*$/.exec(String(call.args.commands).split("\n").find((l) => /^click/.test(l)) ?? "")?.[1] ?? "";
      return GATE_ROLES.has(roles[name] ?? "button") ? step({ ok: false, code: "NEEDS_YES", error: call.args.__gate }, false) : undefined;
    };
    async function runOf(task: string, calls: { name: string; args: Record<string, unknown> }[], answer: (name: string) => typeof yes = (n) => (n === "confirm" ? yes : did), roles: Record<string, string> = {}) {
      const model = new FakeOperatorModel((n) => {
        const call = calls[n - 1];
        return { calls: [call ? { id: `f${n}`, ...call } : { id: "end", name: "finish", args: { outcome: "done", summary: "Done." } }] };
      });
      const ran: string[] = [];
      const d = deps(model, async (call) => {
        const held = byRole(call, roles);
        if (held) return held;
        ran.push(call.name === "computer" ? String(call.args.commands) : call.name);
        return answer(call.name);
      });
      d.tools = [tool("computer"), tool("confirm"), tool("ui_act")];
      const report = await new OperatorRun(task, undefined, d).run();
      return { report, ran, said: JSON.stringify(model.requests.map((r) => r.messages)) };
    }

    test("words: whole English words with their endings, Chinese as parts, full-width folded", () => {
      expect(["Post", "Reposted", "Send it", "删除这条", "发帖", "ＰＯＳＴ", "Delete"].map((t) => irreversibleWords(t)?.toLowerCase())).toEqual(["post", "reposted", "send", "删除", "发帖", "post", "delete"]);
      expect(["Posts tab", "Poster", "Compose", "Sending"].map((t) => irreversibleWords(t)?.toLowerCase())).toEqual(["posts", undefined, undefined, "sending"]);
      expect(irreversibleWords("Postal code")).toBeUndefined();
    });

    test("gateLook: a named click, Enter or a typed newline in such a task, the flag, ui_act press", () => {
      expect(gateLook(c('click 500 500 "Post"'), "open X")).toMatchObject({ needs: 'a click on "Post"' });
      expect(gateLook(c('click 500 500"Post"'), "open X")).toMatchObject({ needs: 'a click on "Post"' });
      expect(gateLook(c('click 500 500 "Home"'), "post hello on X")).toEqual({ content: false, typed: [] });
      expect(gateLook(c("click 500 500"), "post hello on X")).toEqual({ content: false, typed: [] });
      expect(gateLook(c("click 500 500"), "post hello on X", true)).toMatchObject({ unnamed: expect.stringContaining("no name") });
      expect(gateLook(c('type "hello"\nclick 500 500'), "post hello on X")).toMatchObject({ unnamed: expect.stringContaining("after text was typed") });
      expect(gateLook(c("click 500 500"), "open the menu")).toEqual({ content: false, typed: [] });
      expect(gateLook(c("key enter"), "send the mail")).toMatchObject({ needs: expect.stringContaining("Enter") });
      expect(gateLook(c("key enter"), "open the file")).toMatchObject({ content: true });
      expect(gateLook(c('type "hi\\n"'), "reply hi")).toMatchObject({ needs: expect.stringContaining("newline"), typed: ["hi\n"] });
      expect(gateLook(c('type "hello"'), "post hello")).toEqual({ content: false, typed: ["hello"] });
      expect(gateLook(c("click 1 1 \"Next\"", { irreversible: true }), "x")).toMatchObject({ needs: "this input (marked irreversible)" });
      expect(gateLook({ id: "u", name: "ui_act", args: { action: "press" } }, "delete the draft")).toMatchObject({ needs: expect.stringContaining("press") });
      expect(gateLook({ id: "u", name: "ui_act", args: { action: "setValue" } }, "x")).toMatchObject({ content: true });
    });

    test("publishVerb: the act, not the word anywhere (names from the X session of 2026-12-16)", () => {
      const table: [string, string | undefined][] = [
        ["Post", "post"],
        ["Reply", "reply"],
        ["Send", "send"],
        ["Delete", "delete"],
        ["Delete post", "delete"],
        ["Post all", "post"],
        ["Discard", "discard"],
        ["发布", "发布"],
        ["发帖", "发帖"],
        ["删除", "删除"],
        ["ＰＯＳＴ", "post"],
        ["posted", undefined],
        ["Show 175 posts", undefined],
        ["Post compose box", undefined],
        ["Posts", undefined],
        ["What's happening?", undefined],
        ["0 Likes. Like", undefined],
        ["Close", undefined],
        ["Postal code", undefined],
        ["Reposted by Anna", undefined],
        ["回复输入框", undefined],
        ["text area", undefined],
      ];
      expect(table.map(([n]) => [n, publishVerb(n)])).toEqual(table);
    });

    test("typing alone is never gated, in any task", () => {
      expect(gateLook(c('type "正在全面评估 Skydive 的各类替代方案"'), "Post it on X")).toEqual({ content: false, typed: ["正在全面评估 Skydive 的各类替代方案"] });
      expect(gateLook(c('click 400 350 "Post compose box"\ntype "hi"'), "Post hi on X")).toEqual({ content: false, typed: ["hi"] });
      expect(gateLook(c('click 463 287 "Show 175 posts"'), "Click the Show posts button")).toEqual({ content: false, typed: [] });
      expect(gateLook(c('click 440 216 "posted"'), "Scroll to the top and click the small blue arrow")).toEqual({ content: false, typed: [] });
    });

    test("a click named Post that lands on static text runs without a yes; on a button it is held", async () => {
      const text = await runOf("post hello on X", [{ name: "computer", args: { commands: 'click 400 290 "Post"' } }], undefined, { Post: "statictext" });
      expect(text.ran).toEqual(['click 400 290 "Post"']);
      const button = await runOf("post hello on X", [{ name: "computer", args: { commands: 'click 900 600 "Post"' } }]);
      expect(button.ran).toEqual([]);
      expect(button.said).toContain("NEEDS_YES");
    });

    test("a publish click after a read-back that did not match is refused, even with a yes", async () => {
      const typed = (got: string, match: boolean) => step({ ok: true, typed: { wanted: "hello world", got, match } }, true);
      const r = await runOf(
        "post hello world on X",
        [
          { name: "computer", args: { commands: 'type "hello world"' } },
          { name: "confirm", args: { question: 'Post "hello world" on X now?' } },
          { name: "computer", args: { commands: 'click 900 600 "Post"' } },
        ],
        (n) => (n === "confirm" ? yes : typed("ello worldh", false)),
      );
      expect(r.ran).toEqual(['type "hello world"', "confirm"]);
      expect(r.said).toContain("not the text typed");
      expect(readBackMismatch({ wanted: "a", got: "a", match: true }, 'Post "a" now?')).toBeUndefined();
      expect(readBackMismatch({ wanted: "today we launch", got: "today we launch", match: true }, 'Post "we launch" now?')).toContain("not the text the person said yes to");
      expect(readBackMismatch({ wanted: "today we launch it", got: "today we launch it", match: true }, 'Post "today we…" now?')).toBeUndefined();
    });

    test("a click on Post without a yes is not run; after confirm yes it is", async () => {
      const { report, ran, said } = await runOf("post the draft on X", [
        { name: "computer", args: { commands: 'click 900 600 "Post"' } },
        { name: "confirm", args: { question: "Post the draft on X now?" } },
        { name: "computer", args: { commands: 'click 900 600 "Post"' } },
      ]);
      expect(ran).toEqual(["confirm", 'click 900 600 "Post"']);
      expect(said).toContain("NEEDS_YES");
      expect(report).toMatchObject({ outcome: "done" });
    });

    test("no from the person: the click stays refused, and three refusals end the run for the person", async () => {
      const post = { name: "computer", args: { commands: 'click 900 600 "发帖"' } };
      const { report, ran } = await runOf("发帖", [{ name: "confirm", args: { question: "发吗？" } }, post, post, post, post], (n) => (n === "confirm" ? no : did));
      expect(ran).toEqual(["confirm"]);
      expect(report).toMatchObject({ outcome: "needs_person", summary: expect.stringContaining("needs the person's yes") });
      expect(OPERATOR_GATE_REFUSALS).toBe(3);
    });

    test("text typed after the yes needs a new yes; text the question quoted does not", async () => {
      const changed = await runOf("post hello on X", [
        { name: "confirm", args: { question: 'Post "hello" on X now?' } },
        { name: "computer", args: { commands: 'type "hello, polished"' } },
        { name: "computer", args: { commands: 'click 900 600 "Post"' } },
      ]);
      expect(changed.ran).toEqual(["confirm", 'type "hello, polished"']);
      expect(changed.said).toContain("the text changed after the person's yes");
      const quoted = await runOf("post hello on X", [
        { name: "computer", args: { commands: 'type "hello"' } },
        { name: "confirm", args: { question: 'Post "hello" on X now?' } },
        { name: "computer", args: { commands: 'click 900 600 "Post"' } },
      ]);
      expect(quoted.ran).toEqual(['type "hello"', "confirm", 'click 900 600 "Post"']);
      // Typing and posting in one call is refused even after a yes, unless the question quoted that text.
      const together = await runOf("post hi on X", [
        { name: "confirm", args: { question: "Post it?" } },
        { name: "computer", args: { commands: 'type "hi there"\nclick 900 600 "Post"' } },
      ]);
      expect(together.ran).toEqual(["confirm"]);
      expect(together.said).toContain("Type first, then call confirm");
    });
  });

  describe("one yes is for one act", () => {
    const ok = (result: Record<string, unknown>, changed = true) => ({ outcome: { kind: "ok" as const, result }, result, changed, toolMs: 0 });
    const ask = (question: string) => ({ name: "confirm", args: { question } });
    const click = (name: string, x = 900) => ({ name: "computer", args: { commands: `click ${x} 600 "${name}"` } });
    /** Runs `calls` in order; every confirm is answered yes, a control named like an act is held without one. */
    async function runOf(task: string, calls: { name: string; args: Record<string, unknown> }[], answer: (n: number) => ReturnType<typeof ok> = () => ok({ ok: true })) {
      const model = new FakeOperatorModel((n) => {
        const call = calls[n - 1];
        return { calls: [call ? { id: `f${n}`, ...call } : { id: "end", name: "finish", args: { outcome: "done", summary: "Done." } }] };
      });
      const ran: string[] = [];
      let acted = 0;
      const d = deps(model, async (call) => {
        if (typeof call.args.__gate === "string") return ok({ ok: false, code: "NEEDS_YES", error: call.args.__gate }, false);
        ran.push(call.name === "computer" ? String(call.args.commands) : call.name);
        return call.name === "confirm" ? ok({ ok: true, allowed: true }, false) : answer(++acted);
      });
      d.tools = [tool("computer"), tool("confirm"), tool("ui_act")];
      const report = await new OperatorRun(task, undefined, d).run();
      return { report, ran, said: JSON.stringify(model.requests.map((r) => r.messages)) };
    }

    test("a yes to posting does not cover a later delete, nor a second post", async () => {
      const other = await runOf("tidy my X page", [ask("Post the draft on X now?"), click("Delete post")]);
      expect(other.ran).toEqual(["confirm"]);
      expect(other.said).toContain("yes was to another question");
      const second = await runOf("tidy my X page", [ask("Post the draft on X now?"), click("Post"), click("Delete post"), click("Post")]);
      expect(second.ran).toEqual(["confirm", 'click 900 600 "Post"']);
      expect(second.said).toContain("for one step and is used up");
      const asked = await runOf("tidy my X page", [ask("Delete this post?"), click("Delete"), click("Home"), ask("Delete the second post?"), click("Delete")]);
      expect(asked.ran).toEqual(["confirm", 'click 900 600 "Delete"', 'click 900 600 "Home"', "confirm", 'click 900 600 "Delete"']);
    });

    test("the same step again needs no new yes only when it did not do its act", async () => {
      const again = (first: ReturnType<typeof ok>, next = click("Delete")) => runOf("tidy up", [ask("Delete this post?"), click("Delete"), next], (n) => (n === 1 ? first : ok({ ok: true })));
      expect((await again(ok({ ok: false, error: "covered", line: 1 }, false))).ran).toHaveLength(3);
      expect((await again(ok({ ok: true, screen: "no visible change" }, false))).ran).toHaveLength(3);
      expect((await again(ok({ ok: true, screen: "changed" }))).ran).toHaveLength(2);
      // It failed after the click's own line: the click was sent.
      expect((await again(ok({ ok: false, error: "x", line: 2 }, false))).ran).toHaveLength(2);
      // Another place on the screen is another thing to delete.
      expect((await again(ok({ ok: false, error: "covered", line: 1 }, false), click("Delete", 100))).ran).toHaveLength(2);
    });

    test("two such clicks in one call are refused with one yes; many asked one by one all run", async () => {
      const both = await runOf("tidy up", [ask("Delete the posts?"), { name: "computer", args: { commands: 'click 1 1 "Delete"\nclick 2 2 "Delete"' } }]);
      expect(both.ran).toEqual(["confirm"]);
      expect(both.said).toContain("this call does 2 things");
      // Each forgotten question is one refusal; a yes starts the count again.
      const many = await runOf("tidy up", [1, 2, 3, 4].flatMap((n) => [click("Delete", n), ask(`Delete post ${n}?`), click("Delete", n)]));
      expect(many.report.outcome).toBe("done");
      expect(many.ran.filter((r) => r.startsWith("click"))).toHaveLength(4);
    });

    test("yesCovers: the kind asked about, a quoted button, and what cannot be told", () => {
      const table: [string, string, boolean][] = [
        ['Post "delete all my files" on X now?', "Post", true],
        ['Post "delete all my files" on X now?', "Delete", false],
        ["Delete this post on X?", "Post", false],
        ["这条推文要删除吗？", "删除", true],
        ["这条推文要删除吗？", "发布", false],
        ["确认发布吗？", "Post", true],
        ["Delete the draft?", "Discard", true],
        ["Place the order for $20?", "Pay now", true],
        ['Click "Remove" on the reply?', "Remove", true],
        ['Send it with "Delete and send"?', "Delete and send", true],
        ["可以吗？", "Delete", true],
        ["Delete the account?", "Confirm", true],
      ];
      expect(table.map(([q, n]) => [q, n, yesCovers(q, n)])).toEqual(table);
    });
  });

  test("the step label redacts typed text", () => {
    expect(stepLabel({ id: "x", name: "computer", args: { commands: 'click 1 2 "F"\ntype "secret"' } })).toBe('computer click 1 2 "F"; type <6 chars>');
  });

  test("its prompt: one tool per step, up to 4 sure actions, names what it clicks, finish checked against the screen", () => {
    const p = operatorPrompt({ tools: ["computer", "desk", "confirm", "ui_snapshot"] });
    expect(p).toContain("Each step, call one tool");
    expect(p).toContain("call up to 4 computer or ui_act tools in one answer");
    expect(p).toContain('computer click 470 175 "Show 70 posts"');
    expect(p).toContain("done is refused when no step changed anything");
    expect(p).toContain("desk");
  });

  test("its prompt for a drawing: the pen tool first, every stroke as a path line of one call, one look after", () => {
    const p = operatorPrompt({ tools: ["computer"] });
    expect(p).toContain("pick the app's pen or draw tool first");
    expect(p).toContain("send them all in ONE computer call, one path line per stroke");
    expect(p).toContain("never send again a stroke that already shows");
    expect(p).toContain("or all the path lines of one drawing");
    expect(operatorPrompt({ tools: ["computer"], briefFront: false })).toContain("or all the path lines of one drawing");
  });
});

describe("configuration and the choice of model", () => {
  test("SPACE_LIVEDESK_OPERATOR_MODEL, SPACE_LIVEDESK_OPERATOR, SPACE_LIVEDESK_OPERATOR_EFFORT", () => {
    expect(loadLivedeskConfig({ SPACE_LIVEDESK_OPERATOR_MODEL: "gem/flash-lite", SPACE_LIVEDESK_OPERATOR_EFFORT: "Minimal" }).config).toMatchObject({ operatorModel: "gem/flash-lite", operator: true, operatorEffort: "minimal" });
    expect(loadLivedeskConfig({ SPACE_LIVEDESK_OPERATOR_MODEL: "gem/flash-lite", SPACE_LIVEDESK_OPERATOR: "0" }).config.operator).toBe(false);
    const bad = loadLivedeskConfig({ SPACE_LIVEDESK_OPERATOR_MODEL: "flash", SPACE_LIVEDESK_OPERATOR_EFFORT: "max" });
    expect(bad.config).toMatchObject({ operatorModel: "", operatorEffort: "" });
    expect(bad.warnings.length).toBe(2);
  });

  test("resolveOperator: unset or switched off is single-model mode with a note; set but unusable is an error", () => {
    const { gateway } = gatewayWith(() => chat({}));
    const g = { ...gateway, link: gateway.link, providerOff: (n: string) => gateway.providerOff(n), realtime: gateway.realtime.bind(gateway), realtimeModels: () => [], realtimeFailed: () => {}, priceOf: () => undefined };
    const cfg = (operatorModel: string, operator = true) => ({ operatorModel, operator, operatorEffort: "" });
    expect(resolveOperator(g, cfg(""))).toEqual({ off: expect.stringContaining("SPACE_LIVEDESK_OPERATOR_MODEL is not set") });
    expect(resolveOperator(g, cfg("gem/flash-lite", false))).toEqual({ off: expect.stringContaining("SPACE_LIVEDESK_OPERATOR=0") });
    expect(resolveOperator(g, cfg("nope/x"))).toEqual({ error: expect.stringContaining("no provider nope") });
    expect(resolveOperator(undefined, cfg("gem/flash-lite"))).toEqual({ error: expect.stringContaining("needs the built-in model gateway") });
    const ok = resolveOperator(g, cfg("gem/flash-lite"));
    expect(ok).toMatchObject({ model: "gem/flash-lite" });
    expect("make" in ok && ok.make().model).toBe("gem/flash-lite");
  });
});

describe("taskRelation (docs/livedesk.md#one-run-per-intent)", () => {
  test("tokens: Latin words lowercased without fillers, CJK as neighbouring pairs", () => {
    expect(taskTokens("Scroll to the TOP")).toEqual(["scroll", "top"]);
    expect(taskTokens("type '替代品'")).toEqual(["type", "替代", "代品"]);
    expect(taskTokens("skydive的替代品")).toEqual(["skydive", "的替", "替代", "代品"]);
  });
  test("cases from the voice session of 2026-12-16", () => {
    expect(taskRelation("Scroll to the very top of the page", "scroll to the very top of the page")).toBe("same");
    expect(taskRelation("Scroll to the very top of the page", "Scroll to the very top")).toBe("same");
    const a = "Click the Post button and type '正在打造 Skydive的全新替代品，希望能为追求高效工作流的大家提供更多选择！今天正式发布，欢迎感兴趣的朋友交流想法或关注进展。'";
    const b = "Click the Post button and type '正在打造 Skydive的全新替代品，希望能为追求高效工作流的大家提供更多选择！欢迎感兴趣的朋友交流想法或关注进展。'";
    expect(taskRelation(a, b)).toBe("similar");
    const c = "In the compose modal, select all text, delete it, and type '正在打造 Skydive的全新替代品，希望能为追求高效工作流的大家提供更多选择！欢迎感兴趣的朋友交流想法或关注进展。'";
    expect(taskRelation(b, c)).toBe("similar");
    expect(taskRelation("click A", "click B")).toBe("different");
    expect(taskRelation("Like the first post on the page", "Click the Show posts button")).toBe("different");
    expect(taskRelation(b, "Delete the last character '正' from the text in the compose box")).toBe("different");
  });
});
