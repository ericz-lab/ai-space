import { describe, expect, test } from "bun:test";
import { claudeHistory, claudeLive, claudeLiveEnd, codexLive } from "./transcript/testing-streams.ts";
import {
  LiveTurn, buildLiveTurn, buildTurns, editDiff, exitCode, foldTurn, lastLines, latestTodos, lineDiff, messagesToEvents, parseApplyPatch, parseUnifiedDiff,
  resultCount, shortPath, toolKind, turnChanges, turnCounts, turnDuration, turnsBeforeRun, waitingFor, type DevStep, type DevTurn, type ToolStep,
} from "./develop-turns.ts";
import { readTodos, todoItems, todoProgress } from "../../space/agents/todos.ts";

const live = (events: unknown[], ended?: "done" | "interrupted" | "failed") => buildLiveTurn("Push the release", 1000, events.map((ev, i) => ({ ev, at: 1000 + i * 1000 })), ended);
const tool = (steps: DevStep[], id: string) => steps.find((s): s is ToolStep => s.kind === "tool" && s.id === id)!;

describe("turns from Claude Code's transcript", () => {
  const turns = buildTurns(claudeHistory, "failed");

  test("one turn per message of the person's; the compaction stands between them; how each ended", () => {
    expect(turns.map((t) => [t.person?.slice(0, 14) ?? null, t.end])).toEqual([
      ["Add a --json f", "done"],
      [null, "done"],
      ["Now document t", "interrupted"],
      ["Leave the docs", "failed"],
    ]);
    expect(turns[1]!.steps).toEqual([{ kind: "compact", id: expect.any(String), trigger: "manual", preTokens: 84210 }]);
    // The summary after a compaction is the CLI's, not the person's.
    expect(turns.some((t) => t.person?.startsWith("This session is being continued"))).toBe(false);
  });

  test("a turn keeps its model and its time from the lines; tokens and cost only from a result line", () => {
    const first = turns[0]!;
    expect(first.model).toBe("claude-opus-4-1");
    expect(turnDuration(first)).toBe(46_000);
    expect(first.usage).toBeUndefined();
    expect(first.costUsd).toBeUndefined();
  });

  test("steps keep their full input and the runtime's extra result", () => {
    const steps = turns[0]!.steps;
    expect(steps[0]).toEqual({ kind: "thinking", id: expect.any(String), text: expect.stringContaining("src/cli/list.ts"), ms: 1800 });
    const edit = tool(steps, "toolu_edit1");
    expect(edit.input.old_string).toContain("return table(rows());");
    expect(edit.result?.structuredPatch).toBeArray();
    expect(tool(steps, "toolu_bash1").state).toBe("failed");
    // A call the interrupted turn never finished ends stopped; the failed turn's, incomplete.
    expect(tool(turns[2]!.steps, "toolu_bash3").state).toBe("stopped");
    expect(tool(turns[3]!.steps, "toolu_edit3").state).toBe("incomplete");
  });

  test("the counts by kind: files once each, commands, searches, the web, agents, other tools", () => {
    expect(turnCounts(turns[0]!.steps)).toEqual({ read: 1, changed: 2, commands: 2, searches: 1, web: 1, agents: 1, tools: 1 });
    expect(turnCounts(turns[2]!.steps)).toEqual({ read: 1, changed: 0, commands: 1, searches: 0, web: 0, agents: 0, tools: 0 });
  });

  test("the files a turn changed, with +/- summed per file", () => {
    expect(turnChanges(turns[0]!)).toEqual([
      { path: "/work/notes/src/cli/list.ts", added: 2, removed: 0 },
      { path: "/work/notes/src/cli/list.test.ts", added: 6, removed: 0 },
    ]);
  });

  test("the newest to-do list wins", () => {
    const items = latestTodos(turns)!;
    expect(items).toHaveLength(5);
    expect(todoProgress(items)).toEqual({ done: 4, total: 5, current: { text: "Document the flag in docs/cli.md", status: "pending" } });
  });
});

test("history: a message read between two tool calls joins the running turn, as the live run showed it", () => {
  const at = (s: number) => new Date(Date.UTC(2026, 11, 9, 13, 0, s)).toISOString();
  const lines = [
    { type: "user", timestamp: at(0), message: { content: "work on it" } },
    { type: "assistant", timestamp: at(1), message: { content: [{ type: "tool_use", id: "t1", name: "Bash", input: { command: "ls" } }] } },
    { type: "user", timestamp: at(2), message: { content: [{ type: "tool_result", tool_use_id: "t1", content: "a" }] } },
    // Read by the CLI once the call ended: recorded as a plain user line.
    { type: "user", timestamp: at(3), message: { content: "also check the links" } },
    { type: "assistant", timestamp: at(4), message: { content: [{ type: "text", text: "Done." }] } },
    { type: "user", timestamp: at(9), message: { content: "next" } },
    { type: "assistant", timestamp: at(10), message: { content: [{ type: "text", text: "ok" }] } },
  ];
  const turns = buildTurns(lines);
  expect(turns.map((t) => t.person)).toEqual(["work on it", "next"]);
  expect(turns[0]!.steps.map((s) => s.kind)).toEqual(["tool", "steer", "text"]);
  expect(turnDuration(turns[0]!)).toBe(4000);
});

describe("the fold", () => {
  const turns = buildTurns(claudeHistory);

  test("an ended turn folds its work and keeps its closing text below", () => {
    const { lead, work, answer } = foldTurn(turns[0]!);
    expect(lead).toEqual([]);
    expect(work.length).toBe(turns[0]!.steps.length - 1);
    expect(answer.map((s) => s.kind)).toEqual(["text"]);
  });

  test("a turn that only talked has nothing to fold; a compaction stays outside", () => {
    expect(foldTurn({ end: "done", steps: [{ kind: "text", id: "a", text: "Hi", live: false }] }).work).toEqual([]);
    expect(foldTurn(turns[1]!)).toEqual({ lead: turns[1]!.steps, work: [], answer: [] });
  });

  test("a running turn shows its last steps, and an approval still waiting is never folded away", () => {
    const steps: DevStep[] = [
      { kind: "approval", id: "r", name: "Bash", title: "ls", detail: "", state: "waiting", scopes: [] },
      ...[1, 2, 3, 4].map((n): DevStep => ({ kind: "text", id: `t${n}`, text: String(n), live: false })),
    ];
    const { work, answer } = foldTurn({ end: "running", steps });
    expect(work.map((s) => s.id)).toEqual(["t1"]);
    expect(answer.map((s) => s.id)).toEqual(["r", "t2", "t3", "t4"]);
  });
});

describe("a live turn from Claude Code's stream", () => {
  test("text deltas join, a sub-agent's lines nest under its call, an approval offers the scopes it carries", () => {
    const turn = live(claudeLive);
    expect(turn.end).toBe("running");
    expect(turn.model).toBe("claude-sonnet-4-5");
    expect(turn.steps[0]).toEqual({ kind: "text", id: expect.any(String), text: "Checking the release script.", live: false });
    const task = tool(turn.steps, "toolu_task9");
    expect(task.children.map((c) => c.kind)).toEqual(["tool", "text"]);
    expect(resultCount(tool(task.children, "toolu_sub1"))).toBe(1);
    expect(waitingFor(turn)).toEqual([expect.objectContaining({ id: "req-1", scopes: ["session"] })]);
  });

  test("the result line gives the duration, the tokens and the cost", () => {
    const turn = live([...claudeLive, ...claudeLiveEnd], "done");
    expect(turn.end).toBe("done");
    expect(turn.durationMs).toBe(42_000);
    expect(turn.usage).toEqual({ input: 12, output: 1250, cacheRead: 40_100, cacheWrite: 2_300 });
    expect(turn.costUsd).toBe(0.4213);
    expect(waitingFor(turn)).toEqual([]);
  });

  test("a note the CLI writes to the model itself is not the person's message; the turn goes on", () => {
    const note = "[Image: original 1440x3333, displayed at 1113x2576. Multiply coordinates by 1.29 to map to original image.]";
    const turns = buildTurns([
      { type: "user", message: { content: "check the page" } },
      { type: "assistant", message: { content: [{ type: "tool_use", id: "r1", name: "Read", input: { file_path: "/a.png" } }] } },
      { type: "user", message: { content: [{ type: "tool_result", tool_use_id: "r1", content: "ok" }] } },
      { type: "user", isSynthetic: true, message: { role: "user", content: [{ type: "text", text: note }] } },
      { type: "user", isSynthetic: true, message: { role: "user", content: note } },
      { type: "assistant", message: { content: [{ type: "text", text: "It looks right." }] } },
    ]);
    expect(turns.length).toBe(1);
    expect(JSON.stringify(turns)).not.toContain("displayed at");
    expect(turns[0]!.steps.map((s) => s.kind)).toEqual(["tool", "text"]);
  });

  test("a stopped stream ends the turn interrupted; its open calls stop", () => {
    const turn = live(claudeLive, "interrupted");
    expect(turn.end).toBe("interrupted");
    expect(tool(turn.steps, "toolu_bash9").state).toBe("stopped");
  });

  test("the history up to the running turn", () => {
    const turns = buildTurns(claudeHistory);
    expect(turnsBeforeRun(turns, "Now document the flag.").map((t) => t.id)).toEqual(["turn:0", "compact:1"]);
    expect(turnsBeforeRun(turns, "")).toHaveLength(turns.length);
  });
});

describe("Codex through the same renderers", () => {
  const turn = live(codexLive);

  test("the plan is a to-do list; a file change is one diff per file with line numbers", () => {
    expect(todoItems(tool(turn.steps, "update_plan:1"))!.map((t) => t.status)).toEqual(["done", "active", "pending"]);
    const files = editDiff(tool(turn.steps, "call_2"));
    expect(files.map((f) => [f.path, f.added, f.removed])).toEqual([["src/server.ts", 1, 1], ["README.md", 1, 1]]);
    expect(files[0]!.lines[2]).toEqual({ t: "-", text: "const PORT = 8080;", old: 3 });
    expect(files[0]!.lines[3]).toEqual({ t: "+", text: "const PORT = Number(process.env.PORT ?? 3000);", new: 3 });
    expect(turnCounts(turn.steps)).toMatchObject({ commands: 2, changed: 2 });
    expect(turn.steps[0]!.kind).toBe("thinking");
  });

  test("an MCP call names its server beside the tool", () => {
    const mcp = buildLiveTurn(null, 0, [{ ev: { type: "assistant", message: { content: [{ type: "tool_use", id: "m1", name: "search_issues", server: "github", input: { q: "x" } }] } }, at: 1 }]);
    expect(toolKind(mcp.steps[0]!.kind === "tool" ? mcp.steps[0]!.name : "")).toBe("mcp");
  });

  test("the agent's transcript route, for a runtime without Claude Code's transcript", () => {
    const turns = buildTurns(messagesToEvents([
      { role: "user", text: "Change the port" },
      { role: "ai", text: "Done.", steps: [{ kind: "tool", name: "Bash", input: "rg PORT", output: "src/a.ts:1", failed: false }, { kind: "tool", name: "Edit", input: "src/a.ts", output: "@@ -1 +1 @@\n-a\n+b", failed: false }, { kind: "text", text: "Done." }] },
    ]));
    expect(turns).toHaveLength(1);
    expect(turnCounts(turns[0]!.steps)).toMatchObject({ commands: 1, changed: 1 });
    expect(turnChanges(turns[0]!)).toEqual([{ path: "src/a.ts", added: 1, removed: 1 }]);
  });
});

describe("diffs built from an edit", () => {
  test("old and new text: shared lines kept as context, the change in between", () => {
    expect(lineDiff("a\nb\nc", "a\nB\nc")).toEqual([{ t: " ", text: "a" }, { t: "-", text: "b" }, { t: "+", text: "B" }, { t: " ", text: "c" }]);
    expect(lineDiff("", "x\ny")).toEqual([{ t: "+", text: "x" }, { t: "+", text: "y" }]);
    expect(lineDiff("1\n2\n3\n4\n5\nx", "1\n2\n3\n4\n5\ny").filter((l) => l.t === " ")).toHaveLength(3);
  });

  test("Claude Code's patch gives line numbers; a MultiEdit is each edit; a Write is all added", () => {
    const turns = buildTurns(claudeHistory);
    const edit = editDiff(tool(turns[0]!.steps, "toolu_edit1"))[0]!;
    expect(edit.lines.map((l) => [l.t, l.old ?? null, l.new ?? null])).toEqual([[" ", 3, 3], ["+", null, 4], [" ", 4, 5], [" ", 5, 6]]);
    expect(editDiff(tool(turns[0]!.steps, "toolu_edit2"))[0]).toMatchObject({ added: 1, removed: 0 });
    expect(editDiff(tool(turns[0]!.steps, "toolu_write1"))[0]).toMatchObject({ added: 6, removed: 0, path: "/work/notes/src/cli/list.test.ts" });
  });

  test("a unified diff with file headers, a new file's content, and Codex's apply_patch", () => {
    const git = "diff --git a/x.ts b/x.ts\nindex 1..2\n--- a/x.ts\n+++ b/x.ts\n@@ -2,2 +2,2 @@\n-old\n+new\n same\ndiff --git a/y.ts b/y.ts\n--- /dev/null\n+++ b/y.ts\n@@ -0,0 +1 @@\n+fresh";
    expect(parseUnifiedDiff(git).map((f) => [f.path, f.added, f.removed])).toEqual([["x.ts", 1, 1], ["y.ts", 1, 0]]);
    // Lines of the text that look like a file's header: a removed SQL comment, an added `++ x`.
    const sql = parseUnifiedDiff("--- a/q.sql\n+++ b/q.sql\n@@ -1,3 +1,3 @@\n select 1;\n--- old note\n+++ new note\n select 2;\n");
    expect(sql.map((f) => [f.path, f.added, f.removed])).toEqual([["q.sql", 1, 1]]);
    expect(sql[0]!.lines.map((l) => l.t + l.text)).toEqual([" select 1;", "--- old note", "+++ new note", " select 2;"]);
    expect(parseUnifiedDiff("line one\nline two", "new.md")).toEqual([{ path: "new.md", added: 2, removed: 0, hunks: 1, lines: [{ t: "+", text: "line one", new: 1 }, { t: "+", text: "line two", new: 2 }] }]);
    expect(parseApplyPatch("*** Begin Patch\n*** Update File: a.ts\n@@\n-x\n+y\n*** Add File: b.ts\n+z\n*** End Patch").map((f) => [f.path, f.added, f.removed])).toEqual([["a.ts", 1, 1], ["b.ts", 1, 0]]);
  });
});

describe("the list of steps", () => {
  let n = 0;
  const call = (name: string, input: Record<string, unknown>, output = "ok", state: ToolStep["state"] = "completed", result?: Record<string, unknown>): ToolStep => ({ kind: "tool", id: `l${++n}`, name, input, output, state, children: [], ...(result ? { result } : {}) });
  const turn = (id: string, ...steps: ToolStep[]): DevTurn => ({ id, person: "go", steps, end: "done" });
  const create = (id: number, subject: string) => call("TaskCreate", { subject, description: "" }, `Task #${id} created successfully: ${subject}`);
  const update = (taskId: string, change: Record<string, unknown>) => call("TaskUpdate", { taskId, ...change }, `Updated task #${taskId} status`);
  const said = (items?: { text: string; status: string }[]) => items?.map((i) => `${i.text} ${i.status}`);

  test("the Task tools' calls add up to one list: created, begun, renamed, done, deleted", () => {
    const { lists } = readTodos([turn("a", create(1, "Read"), create(2, "Write"), create(3, "Send"), update("1", { status: "completed" }), update("2", { status: "in_progress", subject: "Write it" }), update("3", { status: "deleted" }))]);
    expect(said(lists.get("a"))).toEqual(["Read done", "Write it active"]);
  });

  test("a create still running, a failed call and an update of an unknown task change nothing", () => {
    const running = { ...create(2, "Write"), output: "", state: "running" as const };
    const { lists } = readTodos([turn("a", create(1, "Read"), running, call("TaskUpdate", { taskId: "9", status: "completed" }, "Task not found"), { ...update("1", { status: "completed" }), state: "failed" })]);
    expect(said(lists.get("a"))).toEqual(["Read pending"]);
    // The id from the result, where the stream gives one.
    expect(readTodos([turn("a", call("TaskCreate", { subject: "Read" }, "", "completed", { task: { id: "4" } }))]).tasks.has("4")).toBe(true);
  });

  test("a later turn goes on with the tasks left open; once all are done the next list is a new one", () => {
    const first = turn("a", create(1, "Read"), create(2, "Write"), update("1", { status: "completed" }));
    const second = turn("b", update("2", { status: "completed" }));
    const third = turn("c", create(3, "Send"));
    const { lists, tasks } = readTodos([first, second, third]);
    expect([...lists].map(([id, items]) => [id, said(items)])).toEqual([["a", ["Read done", "Write pending"]], ["b", ["Read done", "Write done"]], ["c", ["Send pending"]]]);
    // The running turn, read apart on top of the past.
    expect(said(readTodos([turn("d", update("3", { status: "in_progress" }))], tasks).lists.get("d"))).toEqual(["Send active"]);
  });

  test("a list read tells what the page did not see, and is no list of the turn's own", () => {
    const read = call("TaskList", {}, "#1 [completed] Read\n#2 [pending] Write [blocked by #1]");
    expect(readTodos([turn("a", read)]).lists.size).toBe(0);
    expect(said(readTodos([turn("a", read, update("2", { status: "in_progress" }))]).lists.get("a"))).toEqual(["Read done", "Write active"]);
  });

  test("a whole list replaces the one before; an empty one takes it away", () => {
    const todo = (...status: string[]) => call("TodoWrite", { todos: status.map((s, i) => ({ content: `S${i}`, activeForm: "Doing", status: s })) });
    expect(said(readTodos([turn("a", todo("in_progress", "pending"), todo("completed", "in_progress"))]).lists.get("a"))).toEqual(["S0 done", "S1 active"]);
    expect(readTodos([turn("a", todo("pending"), todo())]).lists.size).toBe(0);
  });
});

describe("small rules", () => {
  test("tool kinds by name, Claude Code's and Codex's", () => {
    expect(["Edit", "MultiEdit", "Write", "Bash", "Read", "Grep", "Glob", "WebFetch", "WebSearch", "TodoWrite", "update_plan", "TaskCreate", "TaskUpdate", "Task", "Agent", "mcp__github__x", "AskUserQuestion", "Weird"].map(toolKind)).toEqual(
      ["edit", "edit", "write", "bash", "read", "search", "search", "web", "web", "todo", "todo", "todo", "todo", "task", "task", "mcp", "question", "other"],
    );
  });

  test("exit status and the last lines", () => {
    expect(exitCode({ output: "Exit code 2\nboom", state: "failed" })).toBe(2);
    expect(exitCode({ output: "ok", state: "completed" })).toBe(0);
    expect(exitCode({ output: "", state: "running" })).toBeNull();
    expect(lastLines("1\n2\n3\n4\n", 2)).toEqual({ hidden: 2, lines: ["3", "4"] });
  });

  test("a path inside the session's directory reads relative to it, with either separator", () => {
    expect(shortPath("/work/notes/src/a.ts", "/work/notes")).toBe("src/a.ts");
    expect(shortPath("C:\\work\\notes\\src\\a.ts", "C:\\work\\notes")).toBe("src/a.ts");
    expect(shortPath("/elsewhere/a.ts", "/work/notes")).toBe("/elsewhere/a.ts");
  });
});

test("a running turn read event by event is the turn its whole stream gives, and an earlier snapshot stays as it was", () => {
  for (const events of [claudeLive, codexLive]) {
    const turn = new LiveTurn("Push the release", 1000);
    const seen: { at: number; now: unknown; json: string }[] = [];
    events.forEach((ev, i) => {
      turn.apply(ev, 1000 + i * 1000);
      const now = turn.turn();
      seen.push({ at: i, now, json: JSON.stringify(now) });
    });
    for (const s of seen) {
      expect(JSON.stringify(s.now)).toBe(s.json);
      expect(s.now).toEqual(live(events.slice(0, s.at + 1)));
    }
    turn.end("done");
    expect(turn.turn()).toEqual(live(events, "done"));
  }
});

describe("what an app agent's chat adds to a turn", () => {
  const view = { id: 3, state: "running", to: { agent: "space/engineer", role: "engineer" }, notes: [], asking: [] };
  const card = { v: 1, kind: "receipt", items: [{ id: "a", title: "Milk" }] };

  test("cards come with the token their actions need; one that is no card is left out", () => {
    const turn = live([{ type: "cards", token: "k1", cards: [card, { kind: 4 }] }, { type: "cards", token: "k2", cards: [card] }], "done");
    expect(turn.cards).toEqual([{ card, index: 0, token: "k1" }, { card, index: 0, token: "k2" }] as unknown as typeof turn.cards);
  });

  test("a delegation is one step, brought up to date by the next event of its id", () => {
    const turn = live([{ type: "delegation", delegation: view }, { type: "delegation", delegation: { ...view, state: "done" } }], "done");
    expect(turn.steps.map((s) => s.kind === "delegation" && [s.delegation, s.view?.state])).toEqual([[3, "done"]]);
  });

  test("the run's own error stays with the turn; a stop is not one", () => {
    expect(live([{ type: "error", status: "error", error: "the agent exited" }], "failed").error).toBe("the agent exited");
    expect(live([{ type: "error", status: "stopped", error: "stopped" }], "interrupted").error).toBeUndefined();
  });

  test("the transcript route keeps the pictures, the cards, a notice's report and the delegation a command started", () => {
    const images = [{ name: "a.png", mediaType: "image/png", data: "AAAA" }];
    const turns = buildTurns(messagesToEvents([
      { role: "user", text: "Look", images },
      { role: "ai", text: "", cards: [card] as never, steps: [
        { kind: "tool", name: "Bash", input: "space delegate start engineer 'Fix it'", output: "Delegation #7 started", failed: false },
        { kind: "notice", text: "Build done", detail: "Build done\nstatus: completed" },
        { kind: "text", text: "Done." },
      ] },
    ]));
    expect(turns).toHaveLength(1);
    expect(turns[0]!.images).toEqual(images);
    // One that is read while a call of the turn is open was added to it, and keeps its own.
    const call = { type: "assistant", message: { content: [{ type: "tool_use", id: "t1", name: "Bash", input: { command: "ls" } }] } };
    const [added] = buildTurns([{ type: "user", message: { content: "go" } }, call, { type: "user", message: { content: "and this" }, images }]);
    expect(added!.steps.at(-1)).toMatchObject({ kind: "steer", text: "and this", images });
    expect(turns[0]!.cards).toEqual([{ card, index: 0 }] as unknown as (typeof turns)[0]["cards"]);
    expect(turns[0]!.steps.map((s) => (s.kind === "delegation" ? s.delegation : s.kind === "notice" ? s.detail : s.kind))).toEqual([7, "Build done\nstatus: completed", "text"]);
  });
});
