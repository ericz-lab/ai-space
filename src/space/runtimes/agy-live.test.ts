import { afterEach, describe, expect, test } from "bun:test";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createAgyCli } from "./agy-cli.ts";
import { acpContentText, agyAcpMode } from "./agy-live.ts";
import { fakeAgyBin } from "./testing-agy.ts";
import type { AgyCliSpec, ChatHandle, ChatTurn, RuntimeAdapter } from "./types.ts";

const spec = (over: Partial<AgyCliSpec> = {}): AgyCliSpec => ({ name: "agy", kind: "agy-cli", bin: fakeAgyBin(), ...over });
const turn = (over: Partial<ChatTurn> = {}): ChatTurn => ({ message: "hello", cwd: process.cwd(), env: { PATH: process.env.PATH, HOME: process.env.HOME }, interactive: true, ...over });

type Collected = { events: Record<string, unknown>[]; sid?: string; error: string | null };

function start(runtime: RuntimeAdapter, t: ChatTurn, onEvent?: (ev: Record<string, unknown>, handle: ChatHandle) => void): { done: Promise<Collected>; handle: ChatHandle; events: Record<string, unknown>[] } {
  const events: Record<string, unknown>[] = [];
  let sid: string | undefined;
  let handle!: ChatHandle;
  let resolve!: (c: Collected) => void;
  const done = new Promise<Collected>((r) => (resolve = r));
  handle = runtime.chat(t, {
    onEvent: (line) => {
      const ev = JSON.parse(line) as Record<string, unknown>;
      events.push(ev);
      onEvent?.(ev, handle);
    },
    onSession: (s) => (sid = s),
    onFinish: (error) => resolve({ events, sid, error }),
  });
  return { done, handle, events };
}

function textOf(events: Record<string, unknown>[]): string {
  return events
    .filter((e) => e.type === "assistant")
    .map((e) => ((e.message as { content: { type: string; text?: string }[] }).content).filter((c) => c.type === "text").map((c) => c.text ?? "").join(""))
    .join("\n");
}

async function until(what: () => boolean, ms = 3000): Promise<void> {
  const end = Date.now() + ms;
  while (!what()) {
    if (Date.now() > end) throw new Error("timed out waiting for an event");
    await Bun.sleep(5);
  }
}

let runtimes: RuntimeAdapter[] = [];
const make = (over: Partial<AgyCliSpec> = {}): RuntimeAdapter => {
  const r = createAgyCli(spec(over));
  runtimes.push(r);
  return r;
};

afterEach(() => {
  for (const r of runtimes) r.closeLive?.();
  runtimes = [];
});

describe("agy-cli ACP live chat", () => {
  test("helper functions map modes and read content blocks", () => {
    expect(agyAcpMode(undefined)).toBe("default");
    expect(agyAcpMode("acceptEdits")).toBe("accept-edits");
    expect(agyAcpMode("plan")).toBe("plan");
    expect(agyAcpMode("bypassPermissions")).toBe("default");
    expect(acpContentText({ type: "text", text: "abc" })).toBe("abc");
    expect(acpContentText([{ type: "content", content: { type: "text", text: "nested" } }])).toBe("nested");
  });

  test("opens a session, sets model/mode/effort, carries system prompt and reuses the process across turns", async () => {
    const runtime = make();
    const first = await start(runtime, turn({
      message: "first",
      systemPrompt: "You are Space Assistant.",
      model: "gemini-4-carbon-medium",
      effort: "low",
      permissionMode: "acceptEdits",
    })).done;
    expect(first.error).toBeNull();
    expect(first.sid).toBe("agy-acp-0001");
    const t1 = textOf(first.events);
    expect(t1).toContain("echo: first");
    expect(t1).toContain("model: gemini-4-carbon-medium");
    expect(t1).toContain("mode: accept-edits");
    expect(t1).toContain("effort: low");
    expect(t1).toContain("persona: You are Space Assistant.");
    const pid1 = /\[pid:(\d+)\]/.exec(t1)?.[1];
    expect(pid1).toBeTruthy();

    // Second turn on the same session reuses the live process and switches model and mode dynamically.
    const second = await start(runtime, turn({
      message: "second",
      sessionId: first.sid,
      systemPrompt: "You are Space Assistant.",
      model: "gemini-4-neon-xhigh",
      effort: "xhigh",
      permissionMode: "plan",
    })).done;
    expect(second.error).toBeNull();
    const t2 = textOf(second.events);
    expect(t2).toContain("model: gemini-4-neon-xhigh");
    expect(t2).toContain("mode: plan");
    expect(t2).toContain("effort: xhigh");
    expect(/\[pid:(\d+)\]/.exec(t2)?.[1]).toBe(pid1);

    // Without an effort: back on the one the session began with.
    const third = textOf((await start(runtime, turn({ message: "third", sessionId: first.sid, systemPrompt: "You are Space Assistant.", permissionMode: "plan" })).done).events);
    expect(third).toContain("effort: high");
    expect(/\[pid:(\d+)\]/.exec(third)?.[1]).toBe(pid1);
  });

  test("an effort the model does not take is told, once, and the turn goes on", async () => {
    const runtime = make();
    const ask = (sessionId?: string) => start(runtime, turn({ message: "go", model: "gemini-pro-orchestrator", effort: "low", ...(sessionId ? { sessionId } : {}) })).done;
    const notes = (r: Awaited<ReturnType<typeof ask>>) => r.events.filter((e) => e.type === "notice").map((e) => (e as { text?: unknown }).text);
    const first = await ask();
    expect(first.error).toBeNull();
    expect(textOf(first.events)).toContain("effort: high");
    expect(notes(first)).toEqual(["Antigravity did not take the effort low (effort not adjustable); it goes on with high."]);
    expect(notes(await ask(first.sid))).toEqual([]);
  });

  test("bypassPermissions spawns with --dangerously-skip-permissions on its own fingerprint", async () => {
    const runtime = make();
    const r = await start(runtime, turn({ message: "go", permissionMode: "bypassPermissions" })).done;
    expect(r.error).toBeNull();
    expect(textOf(r.events)).toContain("bypass: true");
  });

  test("tool calls and approvals round-trip through ACP", async () => {
    const runtime = make();
    const toolRes = await start(runtime, turn({ message: "tool" })).done;
    expect(toolRes.error).toBeNull();
    expect(toolRes.events[1]).toMatchObject({ type: "assistant", message: { content: [{ type: "tool_use", name: "run_command" }] } });
    expect(toolRes.events[2]).toMatchObject({ type: "user", message: { content: [{ type: "tool_result", is_error: false, content: "hi" }] } });

    const approved = await start(runtime, turn({ message: "approve:echo ok" }), (ev, handle) => {
      if (ev.type === "approval_request") handle.respond!(String(ev.id), "allow");
    }).done;
    expect(approved.error).toBeNull();
    expect(approved.events.some((e) => e.type === "approval_resolved" && e.decision === "allow")).toBe(true);
    expect(textOf(approved.events)).toContain("decision:allow_once");

    const denied = await start(runtime, turn({ message: "approve:rm -rf", sessionId: approved.sid }), (ev, handle) => {
      if (ev.type === "approval_request") handle.respond!(String(ev.id), "deny");
    }).done;
    expect(denied.error).toBeNull();
    expect(denied.events.some((e) => e.type === "approval_resolved" && e.decision === "deny")).toBe(true);
    expect(textOf(denied.events)).toContain("decision:reject_once");
  });

  test("message chunks stream as deltas and arrive as one message per stretch of text", async () => {
    const runtime = make();
    const r = await start(runtime, turn({ message: "chunks" })).done;
    expect(r.error).toBeNull();
    const deltas = r.events.filter((e) => e.type === "stream_event").map((e) => (e.event as { delta: { text: string } }).delta.text);
    expect(deltas).toEqual(["Intro\n\n> line one\n>\n> 这", "件事值得思考。\n> **来源**", ": 44572051942", "Done", "."]);
    const messages = r.events.filter((e) => e.type === "assistant").map((e) => (e.message as { content: { type: string; text?: string }[] }).content[0]!);
    expect(messages).toEqual([
      { type: "text", text: "Intro\n\n> line one\n>\n> 这件事值得思考。\n> **来源**: 44572051942" },
      expect.objectContaining({ type: "tool_use", name: "run_command" }),
      { type: "text", text: "Done." },
    ]);
    // The last message comes right before the result.
    const kinds = r.events.map((e) => e.type);
    expect(kinds.lastIndexOf("assistant")).toBe(kinds.indexOf("result") - 1);
  });

  test("images pass through when advertised and fail cleanly when not", async () => {
    const runtime = make();
    const data = Buffer.from("\x89PNG\r\n\x1a\n", "latin1").toString("base64");
    const ok = await start(runtime, turn({ message: "look", images: [{ name: "a.png", mediaType: "image/png", data }] })).done;
    expect(ok.error).toBeNull();
    expect(textOf(ok.events)).toContain("images: image/png");

    const no = await start(runtime, turn({ message: "look", images: [{ name: "a.png", mediaType: "image/png", data }], env: { PATH: process.env.PATH, HOME: process.env.HOME, FAKE_AGY_ACP_IMAGES: "0" } })).done;
    expect(no.error).toContain("image support");
  });

  test("cancel stops a running turn and keeps the live process usable", async () => {
    const runtime = make();
    const { done, handle, events } = start(runtime, turn({ message: "hold" }));
    await until(() => events.some((e) => e.type === "stream_event"));
    handle.kill();
    const stopped = await done;
    expect(stopped.error).toBe("stopped");
    expect(textOf(stopped.events)).toBe("working...");
    expect(stopped.events.at(-1)).toMatchObject({ type: "result", subtype: "cancelled" });

    const next = await start(runtime, turn({ message: "after", sessionId: stopped.sid })).done;
    expect(next.error).toBeNull();
    expect(textOf(next.events)).toContain("echo: after");
  });

  test("a stop before the prompt is sent ends the turn at once and keeps the process", async () => {
    const runtime = make();
    const first = await start(runtime, turn({ message: "hello" })).done;
    const pid = /\[pid:(\d+)\]/.exec(textOf(first.events))![1];
    const { done, handle } = start(runtime, turn({ message: "hold", sessionId: first.sid }));
    handle.kill();
    const began = Date.now();
    expect((await done).error).toBe("stopped");
    expect(Date.now() - began).toBeLessThan(2000);
    const next = await start(runtime, turn({ message: "after", sessionId: first.sid })).done;
    expect(textOf(next.events)).toContain(`[pid:${pid}]`);
  });

  test("compact answers with its mark; with words it says what it made of them too; its own count is not the context's", async () => {
    const runtime = make();
    const first = await start(runtime, turn({ message: "usage" })).done;
    expect(first.events).toContainEqual({ type: "system", subtype: "context_usage", tokens: 5000, window: 100_000 });
    const bare = await start(runtime, turn({ message: "/compact", command: "compact", sessionId: first.sid })).done;
    expect(bare.error).toBeNull();
    const said = (c: Collected) => c.events.map((e) => e.status ?? e.subtype ?? e.type).filter((x) => x !== "init" && x !== "stream_event");
    expect(said(bare)).toEqual(["compacting", "compact_boundary", "result"]);
    expect(bare.events.find((e) => e.subtype === "compact_boundary")).toMatchObject({ compact_metadata: { trigger: "manual", pre_tokens: 5000 } });
    const worded = await start(runtime, turn({ message: "/compact the names", command: "compact", sessionId: first.sid })).done;
    expect(said(worded)).toEqual(["compacting", "compact_boundary", "assistant", "result"]);
    expect(textOf(worded.events)).toBe("kept:the names");
  });

  test("a side question runs on a fork, which is deleted once it has answered; the conversation is not", async () => {
    const cleaned = join(await mkdtemp(join(tmpdir(), "agy-aside-")), "cleaned");
    const env = { PATH: process.env.PATH, HOME: process.env.HOME, FAKE_AGY_CLEANED: cleaned };
    const runtime = make();
    const side = await start(runtime, turn({ message: "why?", sessionId: "agy-acp-0001", fork: true, aside: true, permissionMode: "plan", env })).done;
    expect(side.sid).toBe("agy-acp-0001-fork");
    expect(textOf(side.events)).toContain("mode: plan");
    expect(side.events.find((e) => e.type === "commands")).toMatchObject({ commands: [{ name: "compact" }] });
    for (let i = 0; i < 100 && !(await Bun.file(cleaned).exists()); i++) await Bun.sleep(20);
    expect(await Bun.file(cleaned).text()).toBe("clean --yes agy-acp-0001-fork\n");
  });

  test("a compaction reads back as its mark, not as something the person said", async () => {
    const msgs = await make().transcript!(process.cwd(), "agy-compacted-01");
    expect(msgs!.map((m) => (m.role === "user" ? m.text : m.steps!.map((s) => (s.kind === "text" ? s.text : s.kind))))).toEqual(["/compact", ["Nothing to compact."], "one", ["1", "compact"], "two", ["2", "compact", "Kept."]]);
  });

  test("transcript replays saved history via session/load and returns null for unknown sessions", async () => {
    const runtime = make();
    const msgs = await runtime.transcript!(process.cwd(), "agy-acp-0001");
    expect(msgs).toEqual([
      { role: "user", text: "What files are here?" },
      {
        role: "ai",
        text: "There is README.md.",
        tools: [{ name: "list_dir", hint: "." }],
        steps: [
          { kind: "tool", name: "list_dir", input: '{"path":"."}', output: "README.md", failed: false },
          { kind: "text", text: "There is README.md." },
        ],
      },
    ]);
    expect(await runtime.transcript!(process.cwd(), "missing-session-0001")).toBeNull();
    expect(await runtime.transcript!(process.cwd(), "../bad")).toBeNull();
  });
});
