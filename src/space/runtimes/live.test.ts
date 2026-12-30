import { afterEach, describe, expect, test } from "bun:test";
import { LiveTurn } from "../../web/develop/develop-turns.ts";
import { createClaudeCode } from "./claude-code.ts";
import { claudeLiveArgs } from "./claude-live.ts";
import { createCodexCli } from "./codex-cli.ts";
import { codexLivePolicy } from "./codex-live.ts";
import { approvalBody, approvalTitle, lineTooLong, MAX_ASKED, readLines, rememberCall } from "./live.ts";
import { RuntimeRegistry } from "./registry.ts";
import { fakeLiveBin } from "./testing-live.ts";
import type { ChatHandle, ChatTurn, RuntimeAdapter } from "./types.ts";

type Seen = { events: Record<string, unknown>[]; sid?: string; error?: string | null; done: Promise<void> };

/** One interactive turn: every event, the session it reported, how it ended; `onEvent` may act on the handle. */
function turn(rt: RuntimeAdapter, t: Partial<ChatTurn>, onEvent?: (ev: Record<string, unknown>, h: ChatHandle) => void): Seen & { handle: ChatHandle } {
  let finish!: () => void;
  const seen: Seen = { events: [], done: new Promise((r) => (finish = r)) };
  let handle!: ChatHandle;
  handle = rt.chat({ message: "hi", cwd: process.cwd(), env: process.env, interactive: true, ...t }, {
    onEvent: (line) => {
      const ev = JSON.parse(line);
      seen.events.push(ev);
      queueMicrotask(() => onEvent?.(ev, handle));
    },
    onSession: (sid) => (seen.sid = sid),
    onFinish: (error) => {
      seen.error = error;
      finish();
    },
  });
  return Object.assign(seen, { handle });
}

const texts = (s: Seen) => s.events.flatMap((e) => (e.type === "assistant" ? ((e.message as { content: { type: string; text?: string }[] }).content.filter((c) => c.type === "text").map((c) => c.text)) : []));
const ofType = (s: Seen, type: string) => s.events.filter((e) => e.type === type);
const pidOf = (s: Seen) => /\[pid (\d+)\]/.exec(texts(s).join(" "))?.[1];

const runtimes = {
  claude: () => createClaudeCode({ name: "claude", kind: "claude-code", bin: fakeLiveBin("claude"), chatArgs: [] }),
  codex: () => createCodexCli({ name: "codex", kind: "codex-cli", bin: fakeLiveBin("codex") }),
};

let open: RuntimeAdapter[] = [];
afterEach(() => {
  for (const rt of open) rt.closeLive?.();
  open = [];
});
const make = (which: keyof typeof runtimes) => {
  const rt = runtimes[which]();
  open.push(rt);
  return rt;
};

for (const which of ["claude", "codex"] as const) {
  describe(`${which} live chat`, () => {
    test("a question waits for the person's answer; the answers reach the agent, a skip goes on without them", async () => {
      const rt = make(which);
      const answered = turn(rt, { message: "ask:Which one?", permissionMode: "bypassPermissions" }, (ev, h) => {
        if (ev.type === "approval_request") {
          const id = (ev.questions as { id: string }[])[0]!.id;
          expect(h.respond!(String(ev.id), "allow", { [id]: ["B", "ignored second choice"], unknown: ["x"] })).toBe(true);
        }
      });
      await answered.done;
      expect(answered.error).toBeNull();
      const [request] = ofType(answered, "approval_request");
      expect(request).toMatchObject({ tool: "AskUserQuestion", title: "Which one?", questions: [{ header: "Pick", question: "Which one?", options: [{ label: "A", description: "the first" }, { label: "B", description: "" }], multiSelect: false }] });
      const qid = (request!.questions as { id: string }[])[0]!.id;
      expect(ofType(answered, "approval_resolved")).toEqual([{ type: "approval_resolved", id: request!.id, decision: "allow", answers: { [qid]: ["B"] } }]);
      // Claude Code keys answers by the question's text, Codex by its id.
      expect(texts(answered).at(-1)).toBe(which === "claude" ? 'answered {"Which one?":"B"}' : 'answered {"pick":{"answers":["B"]}}');

      for (const skip of [(h: ChatHandle, id: string) => h.respond!(id, "deny"), (h: ChatHandle, id: string) => h.respond!(id, "allow", {})]) {
        const skipped = turn(rt, { message: "ask:Which one?", sessionId: answered.sid }, (ev, h) => {
          if (ev.type === "approval_request") expect(skip(h, String(ev.id))).toBe(true);
        });
        await skipped.done;
        expect(ofType(skipped, "approval_resolved")).toMatchObject([{ decision: "deny" }]);
        expect(texts(skipped).at(-1)).toBe("skipped");
      }
    });

    test("an approval waits for the person's answer; allow runs it, deny refuses it", async () => {
      const rt = make(which);
      const allowed = turn(rt, { message: "approve:rm a.txt" }, (ev, h) => {
        if (ev.type === "approval_request") expect(h.respond!(String(ev.id), "allow")).toBe(true);
      });
      await allowed.done;
      expect(allowed.error).toBeNull();
      const [request] = ofType(allowed, "approval_request");
      expect(request).toMatchObject({ tool: "Bash", title: "rm a.txt", detail: "Run it" });
      expect(ofType(allowed, "approval_resolved")).toEqual([{ type: "approval_resolved", id: request!.id, decision: "allow" }]);
      expect(texts(allowed).at(-1)).toBe(which === "claude" ? "done allow" : "done accept");

      const denied = turn(rt, { message: "approve:rm b.txt", sessionId: allowed.sid }, (ev, h) => {
        if (ev.type === "approval_request") {
          h.respond!(String(ev.id), "deny");
          expect(h.respond!(String(ev.id), "allow")).toBe(false); // answered once only
        }
      });
      await denied.done;
      expect(texts(denied).at(-1)).toBe(which === "claude" ? "done deny" : "done decline");
    });

    test("an approval says all it asks: a long command to its end, the text a file is given", async () => {
      const rt = make(which);
      const command = `echo start; ${"true; ".repeat(900)}rm -rf ~/important`;
      const long = turn(rt, { message: `approve:${command}` }, (ev, h) => ev.type === "approval_request" && h.respond!(String(ev.id), "deny"));
      await long.done;
      expect(ofType(long, "approval_request")[0]!.title).toBe(command);
      const write = turn(rt, { message: "file:first\\nsecond" }, (ev, h) => ev.type === "approval_request" && h.respond!(String(ev.id), "deny"));
      await write.done;
      expect(ofType(write, "approval_request")).toMatchObject([{ title: "notes.txt", body: "first\nsecond" }]);
    });

    test("an approval offers the session as its scope; allow for this session reaches the runtime as such", async () => {
      const rt = make(which);
      const t = turn(rt, { message: "approve:bun test" }, (ev, h) => {
        if (ev.type === "approval_request") expect(h.respond!(String(ev.id), "allow", undefined, "session")).toBe(true);
      });
      await t.done;
      expect(t.error).toBeNull();
      expect(ofType(t, "approval_request")).toMatchObject([{ tool: "Bash", scopes: ["session"] }]);
      // Claude Code: its suggested rules, kept to the session; Codex: acceptForSession.
      expect(texts(t).at(-1)).toBe(which === "claude" ? "done allow for session" : "done acceptForSession");
    });

    test("an event line over the limit ends the turn at once with why, not at the timeout", async () => {
      const rt = make(which);
      const started = Date.now();
      const t = turn(rt, { message: "huge" });
      await t.done;
      expect(t.error).toBe(lineTooLong());
      expect(Date.now() - started).toBeLessThan(15_000);
    });

    test("a message added while the turn runs reaches the same turn", async () => {
      const rt = make(which);
      let steered: Promise<void> | undefined;
      const t = turn(rt, { message: "wait" }, (ev, h) => {
        if (ev.type === "assistant" && !steered) steered = h.steer!({ message: "also this" });
      });
      await t.done;
      await steered;
      expect(t.error).toBeNull();
      expect(ofType(t, "steer")).toEqual([{ type: "steer", text: "also this" }]);
      expect(texts(t).at(-1)).toBe("heard: also this");
      // The turn's own message is not reported as a steer, and a finished turn takes no more.
      await expect(t.handle.steer!({ message: "late" })).rejects.toThrow();
    });

    test("the next turn of the conversation reuses the process, with its own model and tier", async () => {
      const rt = make(which);
      const first = turn(rt, { message: "one", model: "m1" });
      await first.done;
      const second = turn(rt, { message: "two", model: "m2", permissionMode: which === "claude" ? "acceptEdits" : "bypassPermissions", sessionId: first.sid });
      await second.done;
      expect(second.sid).toBe(first.sid!);
      expect(pidOf(second)).toBe(pidOf(first)!);
      const said = texts(second).join(" ");
      if (which === "claude") expect(said).toContain("[model m2] [mode acceptEdits]");
      else expect(said).toContain("[model m2] [approval never] [sandbox dangerFullAccess]");
      // A new conversation gets a process of its own.
      const other = turn(rt, { message: "three" });
      await other.done;
      expect(pidOf(other)).not.toBe(pidOf(first)!);
    });

    test("a fork runs on a new session in a process of its own; the conversation it copied goes on in its own", async () => {
      const rt = make(which);
      const first = turn(rt, { message: "one" });
      await first.done;
      const fork = turn(rt, { message: "two", sessionId: first.sid, fork: true });
      await fork.done;
      expect(fork.error).toBeNull();
      expect(fork.sid).toBe(`${first.sid}-fork`);
      expect(pidOf(fork)).not.toBe(pidOf(first)!);
      const again = turn(rt, { message: "three", sessionId: first.sid });
      await again.done;
      expect(again.sid).toBe(first.sid!);
      expect(pidOf(again)).toBe(pidOf(first)!);
      // The fork's next turn resumes the fork, in the fork's process.
      const forkAgain = turn(rt, { message: "four", sessionId: fork.sid });
      await forkAgain.done;
      expect(forkAgain.sid).toBe(fork.sid!);
      expect(pidOf(forkAgain)).toBe(pidOf(fork)!);
    });

    test("a compaction is told the same way by every runtime, takes no message, and the conversation goes on", async () => {
      const rt = make(which);
      const first = turn(rt, { message: which === "codex" ? "usage" : "one" });
      await first.done;
      let refused = "";
      const c = turn(rt, { message: "/compact keep the names", command: "compact", sessionId: first.sid }, (ev, h) => {
        if (ev.status === "compacting") void h.steer!({ message: "and this" }).catch((e: Error) => (refused = e.message));
      });
      await c.done;
      await Bun.sleep(1);
      expect(c.error).toBeNull();
      expect(c.sid).toBe(first.sid!);
      const told = ofType(c, "system").filter((e) => e.subtype === "status" || e.subtype === "compact_boundary").map((e) => e.status ?? e.compact_metadata).filter(Boolean);
      expect(told).toMatchObject(["compacting", { trigger: "manual", pre_tokens: which === "codex" ? 1050 : 42000 }]);
      expect(texts(c)).toEqual([]);
      expect(refused).toContain("as a new one");
      const after = turn(rt, { message: "two", sessionId: first.sid });
      await after.done;
      expect(texts(after)[0]).toContain("echo: two");
    });

    if (which === "claude") test("a compaction the CLI could not do fails the turn with its reason, and the conversation goes on", async () => {
      const rt = make(which);
      const first = turn(rt, { message: "one" });
      await first.done;
      const c = turn(rt, { message: "/compact fail:Conversation too long to summarize", command: "compact", sessionId: first.sid });
      await c.done;
      expect(c.error).toBe("the conversation could not be compacted: Conversation too long to summarize");
      const after = turn(rt, { message: "two", sessionId: first.sid });
      await after.done;
      expect(after.error).toBeNull();
      expect(texts(after)[0]).toContain("echo: two");
    });

    test("a side question is answered on a copy while the conversation works on, and leaves no process", async () => {
      const rt = make(which);
      const main = turn(rt, { message: "wait" });
      while (!main.sid) await Bun.sleep(5);
      const side = turn(rt, { message: "what is this about?", sessionId: main.sid, fork: true, aside: true, permissionMode: "plan" });
      await side.done;
      expect(side.error).toBeNull();
      expect(side.sid).not.toBe(main.sid);
      expect(texts(side).join(" ")).toContain("what is this about?");
      expect(main.error).toBeUndefined();
      const pid = Number(pidOf(side));
      const gone = () => { try { process.kill(pid, 0); return false; } catch { return true; } };
      for (let i = 0; i < 100 && !gone(); i++) await Bun.sleep(20);
      expect(gone()).toBe(true);
      await main.handle.steer!({ message: "go" });
      await main.done;
      expect(main.error).toBeNull();
    });

    test("a different agent identity never reuses the conversation's process", async () => {
      const rt = make(which);
      const first = turn(rt, { message: "one", systemPrompt: "agent A" });
      await first.done;
      const second = turn(rt, { message: "two", systemPrompt: "agent B", sessionId: first.sid });
      await second.done;
      expect(pidOf(second)).not.toBe(pidOf(first)!);
    });

    test("stop interrupts the turn, cancels its open approval, and keeps the process", async () => {
      const rt = make(which);
      const t = turn(rt, { message: "approve:rm a.txt" }, (ev, h) => {
        if (ev.type === "approval_request") h.kill();
      });
      await t.done;
      expect(t.error).toBe("stopped");
      expect(ofType(t, "approval_resolved")).toMatchObject([{ decision: "deny" }]);
      const waiting = turn(rt, { message: "wait", sessionId: t.sid }, (ev, h) => {
        if (ev.type === "assistant") h.kill();
      });
      await waiting.done;
      expect(waiting.error).toBe("stopped");
      const after = turn(rt, { message: "again", sessionId: t.sid });
      await after.done;
      expect(after.error).toBeNull();
    });
  });
}

test("another configuration takes over: a turn that runs finishes where it began, and what is idle ends", async () => {
  const claude = { name: "claude", kind: "claude-code" as const, bin: fakeLiveBin("claude"), chatArgs: [] };
  const registry = new RuntimeRegistry({ default: "claude", runtimes: [claude] });
  try {
    const old = registry.get("claude")!;
    const idle = turn(old, { message: "one" });
    await idle.done;
    let heard!: () => void;
    const began = new Promise<void>((r) => (heard = r));
    const running = turn(old, { message: "wait" }, (ev) => ev.type === "assistant" && heard());
    await began;
    registry.reset({ default: "codex", runtimes: [claude, { name: "codex", kind: "codex-cli", bin: fakeLiveBin("codex") }] });
    expect(registry.default?.name).toBe("codex");
    expect(registry.get("claude")).not.toBe(old);
    expect(running.error).toBeUndefined();
    await running.handle.steer!({ message: "go on" });
    await running.done;
    expect(running.error).toBeNull();
    expect(texts(running).at(-1)).toBe("heard: go on");
    // Neither process is left in the old runtime: the conversations go on in the new one.
    expect(await old.closeLiveSession!(idle.sid!)).toBe("none");
    expect(await old.closeLiveSession!(running.sid!)).toBe("none");
  } finally {
    await registry.closeLive();
  }
});

test("Claude Code live arguments: approvals and questions over stdio, the tier as permission mode", () => {
  const args = claudeLiveArgs({ message: "x", cwd: "/", model: "opus", sessionId: "s1", systemPrompt: "be brief", allowedTools: ["Read"] }, ["--extra"]);
  expect(args).toEqual(expect.arrayContaining(["--input-format", "stream-json", "--permission-prompt-tool", "stdio", "--replay-user-messages"]));
  expect(args.slice(args.indexOf("--permission-mode"), args.indexOf("--permission-mode") + 2)).toEqual(["--permission-mode", "default"]);
  expect(args).toContain("--resume");
  expect(args).not.toContain("--fork-session");
  expect(args).not.toContain("--disallowedTools");
  expect(args.at(-1)).toBe("--extra");
  expect(claudeLiveArgs({ message: "x", cwd: "/", permissionMode: "acceptEdits" })).toContain("acceptEdits");
  const fork = claudeLiveArgs({ message: "x", cwd: "/", sessionId: "s1", fork: true });
  expect(fork.slice(fork.indexOf("--resume"), fork.indexOf("--resume") + 3)).toEqual(["--resume", "s1", "--fork-session"]);
});

test("Claude Code live chat starts at the turn's effort and changes it in place, back to the model's own too", async () => {
  const rt = make("claude");
  const first = turn(rt, { message: "one", effort: "high" });
  await first.done;
  expect(texts(first).join(" ")).toContain("[effort high]");
  const same = turn(rt, { message: "two", effort: "high", sessionId: first.sid });
  await same.done;
  expect(pidOf(same)).toBe(pidOf(first)!);
  const other = turn(rt, { message: "three", effort: "low", sessionId: first.sid });
  await other.done;
  expect(other.sid).toBe(first.sid!);
  expect(pidOf(other)).toBe(pidOf(first)!);
  expect(texts(other).join(" ")).toContain("[effort low]");
  const own = turn(rt, { message: "four", sessionId: first.sid });
  await own.done;
  expect(pidOf(own)).toBe(pidOf(first)!);
  expect(texts(own).join(" ")).toContain("[effort default]");
});

test("Codex live policy: the default asks in a read-only sandbox; all permissions never asks", () => {
  expect(codexLivePolicy(undefined)).toMatchObject({ approvalPolicy: "on-request", sandbox: { mode: "read-only" } });
  expect(codexLivePolicy("acceptEdits")).toMatchObject({ approvalPolicy: "on-request", sandbox: { mode: "workspace-write" } });
  expect(codexLivePolicy("bypassPermissions")).toMatchObject({ approvalPolicy: "never", sandbox: { mode: "danger-full-access" } });
  expect(codexLivePolicy("plan")).toMatchObject({ approvalPolicy: "never", sandbox: { mode: "read-only" } });
});

test("a turn that is not interactive keeps the one-shot path", () => {
  const rt = make("claude");
  let finished: string | null | undefined;
  const h = rt.chat({ message: "hi", cwd: process.cwd() }, { onEvent: () => {}, onFinish: (e) => (finished = e) });
  expect(h.steer).toBeUndefined();
  h.kill();
  expect(finished).toBeUndefined();
});

test("readLines rejects a line over the limit, ended or not, and reads the rest", async () => {
  const stream = (...parts: string[]) => new Response(parts.join("")).body!;
  const seen: string[] = [];
  await readLines(stream("a\n", "bb\n", "c"), (l) => seen.push(l), 5);
  expect(seen).toEqual(["a", "bb", "c"]);
  await expect(readLines(stream("ok\n", "x".repeat(6)), () => {}, 5)).rejects.toThrow(lineTooLong(5));
  // A long line that arrives with its newline in the same chunk is caught too.
  await expect(readLines(stream("x".repeat(6) + "\nok\n"), () => {}, 5)).rejects.toThrow(lineTooLong(5));
});

test("a turn's extra directories (its memory): Claude Code mounts them and may edit there; Codex writes them only in its edit sandbox", () => {
  const turn: ChatTurn = { message: "hi", cwd: "/w/apps/notes", addDirs: ["/w/memory"], allowedTools: ["Read"] };
  const args = claudeLiveArgs(turn);
  expect(args.slice(args.indexOf("--add-dir"), args.indexOf("--add-dir") + 2)).toEqual(["--add-dir", "/w/memory"]);
  expect(args[args.indexOf("--allowedTools") + 1]).toBe("Read,Edit(//w/memory/**)");
  // A path the rule syntax cannot hold is mounted without a rule; no list is passed when nothing is in it.
  const odd = claudeLiveArgs({ message: "hi", cwd: "/w", addDirs: ["/w/my memory"] });
  expect(odd).toContain("/w/my memory");
  expect(odd).not.toContain("--allowedTools");
  // A directory of the turn's work is part of the workspace, and follows the permission mode: no rule of its own.
  const work = claudeLiveArgs({ message: "hi", cwd: "/w/apps/notes", workDirs: ["/w/app-src/notes"] });
  expect(work.slice(work.indexOf("--add-dir"))).toEqual(["--add-dir", "/w/app-src/notes"]);
  expect(codexLivePolicy("acceptEdits", ["/w/memory"]).sandbox.policy).toMatchObject({ writableRoots: ["/w/memory"] });
  expect(codexLivePolicy(undefined, ["/w/memory"]).sandbox.mode).toBe("read-only");
});

test("Codex: ai-space's own commands pass without a question, and the run token reaches the commands", async () => {
  const rt = make("codex");
  const spaceCommands = ["space app build"];
  const own = turn(rt, { message: "approve:/bin/zsh -lc 'space app build notes'", spaceCommands });
  await own.done;
  expect(ofType(own, "approval_request")).toEqual([]);
  expect(own.error).toBeNull();
  const more = turn(rt, { message: "approve:/bin/zsh -lc 'space app build notes; rm -rf x'", spaceCommands }, (ev, h) => {
    if (ev.type === "approval_request") h.respond!(String(ev.id), "deny");
  });
  await more.done;
  expect(ofType(more, "approval_request")).toHaveLength(1);
  const env = turn(rt, { message: "config", env: { ...process.env, SPACE_RUN_TOKEN: "srt_x" } });
  await env.done;
  expect(texts(env).at(-1)).toBe('{"shell_environment_policy":{"set":{"SPACE_RUN_TOKEN":"srt_x"}}}');
});

test("a request beside its title: an edit's lines, a new file's text, every other parameter; nothing when the title is all", () => {
  expect(approvalBody({ command: "ls", description: "List", timeout: 5 })).toBe("");
  expect(approvalBody({ command: "ls", dangerouslyDisableSandbox: true, run_in_background: false })).toBe("dangerouslyDisableSandbox: true");
  expect(approvalBody({ file_path: "a.ts", old_string: "one\ntwo", new_string: "three", replace_all: true })).toBe("replace_all: true\n\n- one\n- two\n+ three");
  expect(approvalBody({ file_path: "a.ts", edits: [{ old_string: "a", new_string: "b" }, { old_string: "c", new_string: "" }] })).toBe("- a\n+ b\n\n- c");
  expect(approvalBody({ url: "https://x.test", method: "POST", body: { a: 1 } })).toBe('method: POST\nbody: {"a":1}');
  // Not text where text belongs, or edits of another shape: shown as they are.
  expect(approvalBody({ path: "a", content: [1], edits: "x" })).toBe("edits: x\ncontent: [1]");
  // The title is the whole input.
  expect(approvalBody({ to: "ann", text: "hi" })).toBe("");
  expect(approvalTitle({ to: "ann", text: "hi" })).toBe('{"to":"ann","text":"hi"}');
});

test("a request too long for a card says how much of it is missing", () => {
  const title = approvalTitle({ command: "x".repeat(MAX_ASKED + 1234) });
  expect(title.startsWith("x".repeat(MAX_ASKED))).toBe(true);
  expect(title.endsWith("\n[1,234 more characters are not shown]")).toBe(true);
});

test("Codex: a connector's tool that needs approval asks the person; what a connector asks by itself is declined, and the turn says so", async () => {
  const rt = make("codex");
  const ask = async (message: string, decision: "allow" | "deny", scope?: "session") => {
    const t = turn(rt, { message }, (ev, h) => {
      if (ev.type === "approval_request") h.respond!(String(ev.id), decision, undefined, scope);
    });
    await t.done;
    expect(t.error).toBeNull();
    return t;
  };
  const once = await ask("connector:update_page", "allow");
  expect(ofType(once, "approval_request")).toMatchObject([{ tool: "update_page", title: "pages: Update page", detail: "page: Plan", input: { page: "Plan" }, scopes: ["session"] }]);
  expect(texts(once).at(-1)).toBe('connector {"action":"accept","content":{},"_meta":null}');
  expect(texts(await ask("connector:update_page", "allow", "session")).at(-1)).toBe('connector {"action":"accept","content":{},"_meta":{"persist":"session"}}');
  expect(texts(await ask("connector:update_page", "deny")).at(-1)).toBe('connector {"action":"decline","content":null,"_meta":null}');
  const form = await ask("connector-form:Which workspace?", "allow");
  expect(ofType(form, "approval_request")).toEqual([]);
  expect(ofType(form, "notice")).toMatchObject([{ kind: "declined", text: expect.stringContaining("Which workspace?") }]);
  expect(texts(form).at(-1)).toContain('"action":"decline"');
});

for (const which of ["claude", "codex"] as const) test(`${which}: a working folder that is gone is named, not the CLI`, () => {
  const rt = make(which);
  expect(() => turn(rt, { cwd: "/no/such/folder" })).toThrow("the folder /no/such/folder no longer exists");
});

test("Codex's token counts reach the turn's result line: each turn's own, and how full the context is", async () => {
  const rt = make("codex");
  const first = turn(rt, { message: "usage" });
  await first.done;
  expect(ofType(first, "result")[0]).toMatchObject({ is_error: false, usage: { input_tokens: 400, cache_read_input_tokens: 600, cache_creation_input_tokens: 0, output_tokens: 50 }, context: { tokens: 1050, window: 258000 } });
  // The second turn on the same thread counts only what it spent, not the thread's total.
  const second = turn(rt, { message: "usage", sessionId: first.sid! });
  await second.done;
  expect(ofType(second, "result")[0]).toMatchObject({ usage: { input_tokens: 400, cache_read_input_tokens: 600, output_tokens: 50 } });
  // Its requests one by one (input, cache read, cache write, output): a report sent again is none, and what no report covers stays in the sum alone.
  const many = turn(make("codex"), { message: "requests" });
  await many.done;
  expect(ofType(many, "result")[0]).toMatchObject({
    usage: { input_tokens: 156_000, cache_read_input_tokens: 560_000, cache_creation_input_tokens: 0, output_tokens: 400 },
    requests: [[50_000, 150_000, 0, 100], [10_000, 200_000, 0, 100], [90_000, 210_000, 0, 100]],
  });
  // A turn Codex reports nothing for has the result line it always had.
  const plain = turn(rt, { message: "hi", sessionId: first.sid! });
  await plain.done;
  expect(Object.keys(ofType(plain, "result")[0]!).sort()).toEqual(["is_error", "session_id", "type"]);
});

test("Codex: each turn names its id, the context while it runs, and a fork through an earlier turn asks for it", async () => {
  const rt = make("codex");
  const first = turn(rt, { message: "usage" });
  await first.done;
  const ids = ofType(first, "system").filter((e) => e.subtype === "runtime_turn");
  expect(ids).toEqual([{ type: "system", subtype: "runtime_turn", turn_id: "turn-1" }]);
  // What the composer's ring reads while the turn runs: the newest request's tokens and the window Codex named.
  expect(ofType(first, "system").filter((e) => e.subtype === "context_usage")).toEqual([{ type: "system", subtype: "context_usage", tokens: 1050, window: 258000 }]);
  const second = turn(rt, { message: "two", sessionId: first.sid! });
  await second.done;
  // The page's conversation rewind: a copy of the thread through the first turn (`thread/fork` with `lastTurnId`).
  const rewound = turn(rt, { message: "three", sessionId: first.sid!, fork: true, resumeAt: "turn-1" });
  await rewound.done;
  expect(rewound.error).toBeNull();
  expect(rewound.sid).toBe(`${first.sid}-fork`);
  expect(JSON.stringify(ofType(rewound, "assistant"))).toContain("[through turn-1]");
  // A plain fork copies the whole thread.
  const fork = turn(rt, { message: "four", sessionId: first.sid!, fork: true });
  await fork.done;
  expect(JSON.stringify(ofType(fork, "assistant"))).not.toContain("[through");
});

for (const which of ["claude", "codex"] as const) test(`${which}: the model service asked again is told, and that the turn goes on`, async () => {
  const seen = turn(make(which), { message: "retry" });
  await seen.done;
  expect(seen.error).toBeNull();
  const live = new LiveTurn("retry");
  const shown = seen.events.map((ev) => (live.apply(ev, 1), live.turn().retry?.key ?? ""));
  expect(shown.filter((k, i) => k !== shown[i - 1])).toEqual(["", "chat.retry.busy", "chat.retry.line", ""]);
  // Codex's thought begins without an event of its own: the line goes with it, not with the first word.
  if (which === "codex") expect(seen.events[shown.lastIndexOf("chat.retry.line") + 1]).toEqual({ type: "system", subtype: "status", status: null });
});

test("a chat remembers its newest tool calls and forgets the oldest past the cap", () => {
  const calls = new Map<string, number>();
  for (let i = 0; i < 600; i++) rememberCall(calls, `t${i}`, i);
  expect(calls.size).toBe(500);
  expect(calls.has("t99")).toBe(false);
  expect(calls.get("t100")).toBe(100);
  expect(calls.get("t599")).toBe(599);
});

describe("a switch Claude Code refuses", () => {
  const modeOfTurn = (s: Seen) => /\[mode (\w+)\]/.exec(texts(s).join(" "))?.[1];

  test("full permission, chosen in a running conversation: the process starts again with it, and goes down and up again in place", async () => {
    const rt = make("claude");
    const first = turn(rt, { message: "one" });
    await first.done;
    const full = turn(rt, { message: "two", permissionMode: "bypassPermissions", sessionId: first.sid });
    await full.done;
    expect([full.error, full.sid, modeOfTurn(full)]).toEqual([null, first.sid!, "bypassPermissions"]);
    expect(pidOf(full)).not.toBe(pidOf(first)!);
    expect(ofType(full, "notice")).toEqual([]);
    const down = turn(rt, { message: "three", model: "m2", sessionId: first.sid });
    await down.done;
    const up = turn(rt, { message: "four", permissionMode: "bypassPermissions", sessionId: first.sid });
    await up.done;
    expect(texts(down).join(" ")).toContain("[model m2]");
    expect([down, up].map(pidOf)).toEqual([pidOf(full), pidOf(full)]);
    expect([modeOfTurn(down) ?? "default", modeOfTurn(up)]).toEqual(["default", "bypassPermissions"]);
  });

  test("a model: the turn ends with the runtime's reason, not with an answer of the old model; the next turn goes on with a good one", async () => {
    const rt = make("claude");
    const first = turn(rt, { message: "one", model: "m1" });
    await first.done;
    const bad = turn(rt, { message: "two", model: "refused", sessionId: first.sid });
    await bad.done;
    expect(bad.error).toContain("issue with the selected model (refused)");
    expect(texts(bad)).toEqual([]);
    const good = turn(rt, { message: "three", model: "m1", sessionId: first.sid });
    await good.done;
    expect([good.error, good.sid]).toEqual([null, first.sid!]);
    expect(texts(good).join(" ")).toContain("[model m1]");
  });

  test("a message added and a stop, while the switch is still being answered", async () => {
    const rt = make("claude");
    const first = turn(rt, { message: "one" });
    await first.done;
    const steered = turn(rt, { message: "wait", permissionMode: "bypassPermissions", sessionId: first.sid });
    await steered.handle.steer!({ message: "go on" });
    await steered.done;
    expect(texts(steered)).toContain("heard: go on");
    const stopped = turn(rt, { message: "never sent", permissionMode: "plan", sessionId: first.sid });
    stopped.handle.kill();
    stopped.handle.kill();
    await stopped.done;
    expect(stopped.error).toBe("stopped");
    expect(stopped.events).toEqual([]);
    await expect(stopped.handle.steer!({ message: "late" })).rejects.toThrow("has ended");
  });

  test("its background jobs end with the old process, and the turn says so", async () => {
    const rt = make("claude");
    const jobs: string[] = [];
    const first = await new Promise<string>((done) => {
      let sid = "";
      rt.chat({ message: "bg:50", cwd: process.cwd(), env: process.env, interactive: true }, { onEvent() {}, onSession: (s) => (sid = s), onFinish: () => done(sid), onWake: () => null, onJobs: (list) => jobs.push(list.map((j) => j.status).join()) });
    });
    const full = turn(rt, { message: "two", permissionMode: "bypassPermissions", sessionId: first });
    await full.done;
    expect(modeOfTurn(full)).toBe("bypassPermissions");
    expect(ofType(full, "notice")).toMatchObject([{ kind: "restart", text: expect.stringContaining("background jobs") }]);
  });

  test("closed while a switch is being answered: the turn ends, no process is started", async () => {
    const rt = make("claude");
    const first = turn(rt, { message: "one" });
    await first.done;
    const late = turn(rt, { message: "two", permissionMode: "bypassPermissions", sessionId: first.sid });
    await rt.closeLive!();
    await late.done;
    expect(late.error).toBe("stopped");
    expect(late.events).toEqual([]);
  });
});
