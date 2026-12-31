import { afterAll, describe, expect, test } from "bun:test";
import { join } from "node:path";
import { WINDOWS } from "../../src/space/testing.ts";
import { afterCall, check, ended, onCall } from "./checks.ts";
import { drive } from "./driver.ts";
import { baseEnv, type Engine } from "./engines.ts";
import { startRelay } from "./relay.ts";
import { one } from "./run.ts";
import type { Task } from "./types.ts";

const upstream = { base: "https://model.test", headers: { authorization: "Bearer the-real-key" }, model: "m1" };
const sent: { url: string; init: RequestInit }[] = [];
const SSE = `event: message_start\ndata: {"type":"message_start","message":{"usage":{"input_tokens":10,"cache_read_input_tokens":90,"output_tokens":0}}}\n\nevent: message_delta\ndata: {"type":"message_delta","usage":{"output_tokens":7}}\n\nevent: message_stop\ndata: {"type":"message_stop"}\n\n`;
const relay = startRelay(upstream, async (url, init) => {
  sent.push({ url, init });
  return new Response(SSE, { headers: { "content-type": "text/event-stream" } });
});
afterAll(() => relay.stop());

const engine: Engine = {
  name: "space",
  version: async () => "fake 1",
  argv: (task, turn, _place, session) => [process.execPath, join(import.meta.dir, "testing-engine.ts"), "--model", "m1", ...(task.flags ?? []), ...(session && turn.process !== "same" && turn.process ? ["--resume", session, ...(turn.process === "fork" ? ["--fork-session"] : [])] : [])],
  env: (_task, place, r) => ({ ...baseEnv(place), ANTHROPIC_BASE_URL: r.url, ANTHROPIC_AUTH_TOKEN: r.token }),
  personal: (path) => path,
};
const task = (say: string | Task["turns"], more: Partial<Task> = {}): Task => ({ id: "t", feature: "f", priority: "P0", expect: "", files: {}, turns: typeof say === "string" ? [{ say }] : say, checks: [], limitMs: 4000, ...more });
const run = async (t: Task) => {
  const driven = await drive(engine, t, relay);
  await driven.remove();
  return driven.run;
};

describe("driving an engine", () => {
  test("says the turns in one process and reads calls with their results", async () => {
    const r = await run(task([{ say: "call Read {\"file_path\":\"a\"}\nboth Bash {\"command\":\"ls\"}\ncall! Edit {}\nsay first" }, { say: "say second" }]));
    expect(r.broken).toBeNull();
    expect(r.turns.map((t) => t.text)).toEqual(["first", "second"]);
    expect(r.calls.map((c) => [c.kind, c.result?.isError])).toEqual([["read", false], ["bash", false], ["edit", true]]);
    expect(r.calls[0]!.message).toBe(r.calls[1]!.message);
    expect(r.calls[2]!.message).not.toBe(r.calls[0]!.message);
    expect(r.turns[0]!.sessionId).toBe(r.turns[1]!.sessionId);
    expect(await ended.test(r)).toBe(true);
  });

  test("a slash command that is never replayed ends its turn too", async () => {
    expect((await run(task("/status"))).broken).toBeNull();
  });

  test("answers what the task lists and refuses the rest", async () => {
    const r = await run(task("ask Bash {\"command\":\"ls\"}\nask Bash {\"command\":\"rm x\"}\nask Write {}", { approve: [{ kind: "bash", when: (i) => i.command === "ls", answer: "allow" }, { kind: "bash", nth: 2, answer: "deny", message: "keep it" }] }));
    expect(r.asked.map((a) => [a.kind, a.answer, a.unlisted])).toEqual([["bash", "allow", false], ["bash", "deny", false], ["write", "deny", true]]);
    expect(JSON.stringify(r.events)).toContain("keep it");
  });

  test("answers a card with the picked label, and refuses one nobody expects", async () => {
    const card = `ask AskUserQuestion {"questions":[{"question":"Which?","header":"H","options":[{"label":"A","description":""},{"label":"B","description":""}]}]}`;
    expect((await run(task(card, { choose: (q) => q.options[1]!.label }))).turns[0]!.text).toContain("\"answers\":{\"Which?\":\"B\"}");
    expect((await run(task(card))).asked).toMatchObject([{ kind: "question", answer: "deny", unlisted: true }]);
  });

  test("steers, stops, writes files and sends control requests in the middle of a turn", async () => {
    const steered = await run(task([{ say: "call Bash {}\nwait", during: [{ when: onCall("bash"), act: { write: { "x.txt": "mine" } } }, { when: onCall("bash"), act: { ask: { subtype: "status" }, name: "figures" } }, { when: onCall("bash"), act: { steer: "say more" } }] }]));
    expect(steered.turns[0]!.text).toBe("came: say more");
    expect(steered.answers.figures).toMatchObject({ ok: true, response: { got: "status" } });
    const stopped = await run(task([{ say: "call Bash {}\nwait", during: [{ when: onCall("bash"), act: { stop: true } }] }, { say: "say on" }]));
    expect(stopped.turns.map((t) => t.text)).toEqual(["came: stop", "on"]);
    expect(stopped.turns[0]!.stoppedAt).toBeNumber();
  });

  test("acts at its moment though the engine says nothing", async () => {
    const r = (await run(task([{ say: "hold Bash 3000", during: [{ when: afterCall(300, "bash"), act: { stop: true } }] }]))).turns[0]!;
    expect(r.stoppedAt).toBeLessThan(1500);
    expect(r.endedAt).toBeLessThan(2000);
  });

  test("resumes, copies and begins sessions in new processes", async () => {
    const r = await run(task([{ say: "say 1" }, { say: "say 2", process: "resume" }, { say: "say 3", process: "fork" }, { say: "say 4", process: "resume", from: 0 }, { say: "say 5", process: "fresh" }]));
    const ids = r.turns.map((t) => t.sessionId);
    expect(ids[1]).toBe(ids[0]!);
    expect(ids[3]).toBe(ids[0]!);
    expect(new Set(ids).size).toBe(3);
  });

  test("says why a run broke: the time limit, a dead process, a moment that never came, a broken line", async () => {
    expect((await run(task("wait", { limitMs: 400 }))).broken).toBe("the time limit of 0 s");
    expect((await run(task("die"))).broken).toStartWith("the engine exited with 3");
    expect((await run(task([{ say: "say x", during: [{ when: onCall("bash"), act: { stop: true } }] }]))).broken).toBe("turn 1 ended before the moment to stop");
    expect((await run(task("garbage\nwait"))).broken).toStartWith("a line that is not JSON");
  });

  // It finds them with `ps`; the eval runs on macOS and Linux only.
  test.skipIf(WINDOWS)("ends what the engine leaves behind", async () => {
    const r = await run(task("child\nsay x"));
    expect(r.running).toEqual(["sleep 61"]);
    expect(r.leftovers).toEqual(["sleep 61"]);
  }, 8000);
});

describe("the relay", () => {
  test("adds the key itself, counts tokens, and the engine never sees the key", async () => {
    sent.length = 0;
    const r = await run(task("model"));
    expect(sent[0]!.url).toBe("https://model.test/v1/messages");
    expect(new Headers(sent[0]!.init.headers).get("authorization")).toBe("Bearer the-real-key");
    expect(r.models).toMatchObject([{ status: 200, usage: { input: 10, cacheRead: 90, output: 7, cacheWrite: 0 } }]);
    expect(JSON.stringify([r.events, r.models])).not.toContain("the-real-key");
  });

  test("answers with the task's faults", async () => {
    const r = await run(task("model\nmodel\nmodel", { fault: (n) => (n === 1 ? { status: 529, type: "overloaded_error", message: "x" } : n === 2 ? { cutAfter: 30 } : null) }));
    expect(r.models.map((m) => [m.status, m.fault])).toEqual([[529, "overloaded_error"], [200, "cut"], [200, undefined]]);
    expect(r.models[1]!.usage.output).toBe(0);
  });

  test("refuses other models, wrong tokens and other hosts", async () => {
    const open = relay.open();
    const post = (model: string, token: string) => fetch(`${open.url}/v1/messages`, { method: "POST", headers: { authorization: `Bearer ${token}` }, body: JSON.stringify({ model }) }).then((r) => r.status);
    expect([await post("m1", "wrong"), await post("other", open.token), await post("m1", open.token)]).toEqual([401, 404, 200]);
    expect(open.stray).toEqual(["other"]);
    const beside = relay.open();
    await fetch("https://api.example.com/x", { proxy: open.proxy }).catch(() => {});
    expect([open.blocked, beside.blocked]).toEqual([["api.example.com:443"], []]);
  });
});

// The transcript of a failed run lists the work directory from inside the outer sandbox, which is macOS's.
test.skipIf(process.platform !== "darwin")("a run is judged by its checks, each with a name; hidden files come after the engine", async () => {
  const opts = { version: "1", model: "m", transcripts: join(process.env.HOME!, "transcripts") };
  const hidden = check("sees the hidden file", async (r) => (await r.file("h.txt")) === "h" || "not there");
  expect(await one(engine, task("say x", { hidden: { "h.txt": "h" }, checks: [hidden] }), 1, relay, opts)).toMatchObject({ status: "pass", checks: [{ ok: true }, { name: "sees the hidden file", ok: true }] });
  const bad = await one(engine, task("say x", { checks: [check("no", () => "because"), check("throws", () => { throw new Error("oh"); })] }), 1, relay, opts);
  expect(bad).toMatchObject({ status: "fail", checks: [{ ok: true }, { name: "no", why: "because" }, { why: "the check itself failed: oh" }] });
  expect(await Bun.file(bad.transcript!).exists()).toBe(true);
  expect(await one(engine, task("say x", { lacks: { space: "by design" } }), 1, relay, opts)).toMatchObject({ status: "n/a", note: "by design" });
});

test("an account the vendor serves no more is told from an engine that failed", async () => {
  let status = 429;
  const relay = startRelay(upstream, async () => new Response('{"error":"no money left"}', { status }));
  const { url, token } = relay.open();
  const ask = () => fetch(`${url}/v1/messages`, { method: "POST", headers: { authorization: `Bearer ${token}` }, body: JSON.stringify({ model: "m1" }) });
  await ask();
  expect(relay.closed()).toBeNull();
  status = 403;
  expect(await (await ask()).text()).toContain("no money left");
  expect(relay.closed()).toContain("no money left");
  relay.stop();
});
