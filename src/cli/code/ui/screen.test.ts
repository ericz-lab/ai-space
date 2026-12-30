import { afterEach, expect, test } from "bun:test";
import type { CodeSpace, Resumable } from "../types.ts";
import { pickOne, runCodeScreen } from "./index.ts";
import type { ScreenOptions } from "./screen.ts";
import { CTRL_C, DOWN, draft, editorShown, ESC, FakeTerminal, raise, ScriptedSession, SHIFT_TAB, step, turn, UP } from "./testing.ts";

afterEach(() => raise("SIGTERM"));

async function open(session = new ScriptedSession(), opts: Partial<ScreenOptions> = {}, columns = 80, rows = 24) {
  const terminal = new FakeTerminal(columns, rows);
  const left = runCodeScreen(session, { terminal, lang: "en", ...opts });
  await terminal.until(editorShown);
  return { terminal, session, left };
}
const until = async (met: () => boolean) => {
  for (let i = 0; i < 400 && !met(); i++) await Bun.sleep(5);
  expect(met()).toBe(true);
};

test("the head says where the conversation works, once, and the footer what the next turn runs with", async () => {
  const { terminal } = await open(new ScriptedSession({ place: { machine: "david", path: "/srv/shop", project: "shop" }, context: { used: 90_000, window: 200_000 }, effort: "high" }));
  const text = await terminal.text();
  expect(text).toStartWith("AI Space · shop\n/srv/shop on david\nclaude/opus · Ask\n/help for commands");
  expect(text).toEndWith("/srv/shop · on david · claude/opus · Ask · effort high · context 45% full");
});

test("a turn reads in order: the person, the reads as a count, a failure with its reason, the answer", async () => {
  const session = new ScriptedSession({
    turns: [turn("1", "Fix the total", [
      step({ kind: "tool", name: "Read", text: "/work/shop/a.ts" }),
      step({ kind: "tool", name: "Read", text: "/work/shop/b.ts" }),
      step({ kind: "tool", name: "Grep", text: "total" }),
      step({ kind: "tool", name: "Bash", text: "bun test", state: "failed", output: `${"noise\n".repeat(20)}expected 90, received 100\n1 fail` }),
      step({ kind: "tool", name: "Edit", text: "/work/shop/src/cart.ts" }),
      step({ kind: "tool", name: "Bash", text: "bun run dev", state: "background" }),
      step({ kind: "steer", text: "keep it small" }),
      step({ kind: "notice", text: "The dev server is up" }),
      step({ kind: "text", text: "Done: **90** now." }),
    ], { end: "failed", error: "the runtime went away" })],
  });
  const { terminal } = await open(session);
  const text = await terminal.text();
  expect(text).toContain(`❯ Fix the total

✓ Read 2 files, searched once
✗ Bash bun test · Failed
    18 earlier lines · Ctrl+O
    noise
    noise
    expected 90, received 100
    1 fail
✓ Edit src/cart.ts
○ Bash bun run dev · Running in background

❯ keep it small
  added to the reply

• Background event: The dev server is up

Done: 90 now.

✗ Failed: the runtime went away`);
});

test("words stream into their place: only what changed is drawn, and the screen is never cleared", async () => {
  const old = Array.from({ length: 40 }, (_, i) => turn(`old${i}`, `question ${i}`, [step({ kind: "text", text: `answer ${i}` })]));
  const { terminal, session } = await open(new ScriptedSession({ turns: old }));
  const before = terminal.written.length;
  let said = "";
  for (const word of "The total is rounded before the discount is taken off so it is wrong by one".split(" ")) {
    said += `${word} `;
    session.show({ running: true, turns: [...old, turn("new", "why?", [step({ id: "text:1", kind: "text", text: said, state: "running" })], { end: "running", startedAt: Date.now() })] });
    await Bun.sleep(4);
  }
  await terminal.until("wrong by one");
  const drawn = terminal.written.slice(before);
  expect(drawn).not.toContain("\x1b[2J");
  expect(drawn).not.toContain("\x1b[3J");
  expect(drawn).not.toContain("answer 39");
  expect((await terminal.text()).match(/The total is/g)).toHaveLength(1);
});

test("while a turn runs the screen says what it does and since when; Esc stops it and gives the queue back", async () => {
  const { terminal, session } = await open();
  session.show({ running: true, activity: { key: "chat.running", name: "Bash" }, unread: ["use tabs"], queued: ["then deploy", "and tell me"], turns: [turn("1", "go", [], { end: "running", startedAt: Date.now() - 65_000 })] });
  const text = await terminal.until("Running Bash…");
  expect(text).toMatch(/Running Bash… · 1m \ds · Esc to stop/);
  expect(text).toContain("Sent, not read yet: use tabs\nQueued: then deploy\nQueued: and tell me");
  session.show({ running: true, activity: { key: "chat.retry.status", detail: "502" } });
  await terminal.until("Trying again: the model service failed with error 502… · 1m");
  terminal.press("draft");
  terminal.press(ESC);
  await until(() => session.stops === 1);
  expect(draft(await terminal.until("■ Stopped"))).toBe("use tabs\nthen deploy\nand tell me\ndraft");
});

test("words the turn ended without reading come back in front of the draft, once, and say why", async () => {
  const { terminal, session } = await open();
  session.show({ running: true, unread: ["use tabs"], turns: [turn("1", "go", [], { end: "running" })] });
  terminal.press("and then");
  await terminal.until((s) => draft(s) === "and then");
  // With words queued the next turn is about to begin: a stop would end that one.
  session.show({ running: false, queued: ["deploy"], turns: [turn("1", "go")] });
  await Bun.sleep(30);
  expect(session.stops).toBe(0);
  session.show({ queued: [] });
  session.show({ title: "Indentation" });
  const text = await terminal.until("The turn ended before the agent read this.");
  expect(draft(text)).toBe("use tabs\nand then");
  expect(text).not.toContain("not read yet");
  expect([session.stops, session.sent.length]).toEqual([1, 0]);
});

const todo = (id: string, ...todos: [string, string][]) => step({ id, kind: "tool", name: "TodoWrite", text: JSON.stringify({ todos: todos.map(([content, status]) => ({ content, status, activeForm: content })) }, null, 2), output: "Todos have been modified" });

test("a plan is one checklist, the newest: above the editor while the turn runs, then at its end", async () => {
  const { terminal, session } = await open();
  const steps = [
    todo("a", ["Look at the files", "in_progress"], ["Fix the total", "pending"], ["Run the tests", "pending"]),
    step({ kind: "tool", name: "Edit", text: "/work/shop/a.ts" }),
    todo("b", ["Look at the files", "completed"], ["Fix the total", "in_progress"], ["Run the tests", "pending"]),
    step({ kind: "text", text: "Half done." }),
  ];
  session.run(steps.slice(0, 1));
  await terminal.until("○ Plan 0 of 3 · Look at the files\n    ○ Look at the files\n    - Fix the total\n    - Run the tests\n\n");
  session.run(steps);
  const checklist = "Plan 1 of 3 · Fix the total\n    ✓ Look at the files\n    ○ Fix the total\n    - Run the tests";
  expect(await terminal.until(`✓ Edit a.ts\n\nHalf done.\n\n○ ${checklist}`)).not.toMatch(/todos|0 of 3/);
  session.show({ running: false, turns: [turn("t1", "go on", steps)] });
  expect((await terminal.until(`Half done.\n\n■ ${checklist}\n`)).match(/Plan/g)).toHaveLength(1);
  // All done and over, one line says it.
  session.show({ turns: [turn("t2", "go on", [todo("c", ["Look", "completed"])])] });
  expect(await terminal.until("✓ Plan 1 of 1 · All done")).not.toContain("✓ Look");
});

test("a plan written with the Task tools goes on in the next turn, and a failed call of theirs keeps its row", async () => {
  const { terminal, session } = await open();
  const task = (name: string, input: unknown, output: string, state: "completed" | "failed" = "completed") => step({ kind: "tool", name, text: JSON.stringify(input, null, 2), output, state });
  const first = turn("t1", "plan it", [
    task("TaskCreate", { subject: "Look", description: "Look around" }, "Task #1 created successfully: Look"),
    task("TaskCreate", { subject: "Fix", description: "Fix it" }, "Task #2 created successfully: Fix"),
    task("TaskUpdate", { taskId: "1", status: "completed" }, "Updated task #1 status"),
  ]);
  session.show({ turns: [first] });
  expect(await terminal.until("Plan 1 of 2 · Fix\n    ✓ Look\n    - Fix")).not.toMatch(/Task|subject/);
  session.show({ turns: [first, turn("t2", "go on", [task("TaskUpdate", { taskId: "2", status: "completed" }, "Updated task #2 status"), task("TaskGet", { taskId: "7" }, "Task not found", "failed")])] });
  expect(await terminal.until("✓ Plan 2 of 2 · All done")).toContain("Task not found");
});

test("a call's row says the field that tells most of its input, never JSON; and paths leave the directory out by any of its names", async () => {
  const call = (name: string, input: unknown) => step({ id: name + JSON.stringify(input), kind: "tool", name, text: typeof input === "string" ? input : JSON.stringify(input, null, 2) });
  const { terminal } = await open(new ScriptedSession({ place: { machine: "david", path: "/tmp/shop", project: "shop" }, turns: [turn("1", "go", [
    call("Task", { subagent_type: "x", description: "Find the callers" }),
    call("mcp__docs__lookup", { depth: 3, on: true }),
    call("Bash", ["bash", "-lc", "ls"]),
    call("Bash", '[ -f "a" ] && ls'),
    call("Agent", `${JSON.stringify({ name: "scout", prompt: "word ".repeat(20) }, null, 2).slice(0, 60)}`),
    call("Write", "/private/tmp/shop/src/a.ts"),
    call("Edit", "/tmp/shop/b.ts"),
    call("Edit", "*** Begin Patch\n*** Update File: /private/tmp/shop/c.ts\n*** Add File: /tmp/shop/d.ts"),
    call("Edit", "/srv/tmp/shop/e.ts"),
  ])] }));
  expect(await terminal.text()).toContain(`✓ Agent Find the callers
✓ docs lookup
✓ Bash bash -lc ls
✓ Bash [ -f "a" ] && ls
✓ Agent scout
✓ Write src/a.ts
✓ Edit b.ts
✓ Edit c.ts, d.ts
✓ Edit /srv/tmp/shop/e.ts`);
});

test("a message goes out; one that fails comes back in front of what was typed since", async () => {
  const { terminal, session } = await open();
  terminal.press("hello\r");
  await until(() => session.sent.length === 1);
  session.fails = "the Space does not answer";
  terminal.press("第二条消息\rmore");
  const text = await terminal.until("Not sent: the Space does not answer");
  expect(draft(text)).toBe("第二条消息\nmore");
  expect(session.sent).toEqual(["hello"]);
});

test("Alt+Enter and Ctrl+J write a new line, Up brings back what was sent", async () => {
  const { terminal, session } = await open(new ScriptedSession({ turns: [turn("1", "from before", [])] }));
  terminal.press("one\x1b\rtwo\nthree\r");
  await until(() => session.sent.length === 1);
  expect(session.sent).toEqual(["one\ntwo\nthree"]);
  terminal.press(UP);
  await terminal.until((s) => draft(s) === "one\ntwo\nthree");
  terminal.press(UP + UP + UP + UP);
  await terminal.until((s) => draft(s) === "from before");
});

test("Shift+Tab steps through ask, edit and plan and never reaches full", async () => {
  const { terminal, session } = await open();
  for (const name of ["Edit", "Plan", "Ask", "Edit"]) {
    terminal.press(SHIFT_TAB);
    await terminal.until(new RegExp(`· ${name}$`));
  }
  // Faster than the Space answers.
  terminal.press(SHIFT_TAB.repeat(5));
  await until(() => session.changes.length === 9);
  expect(session.changes.map((c) => c.permission)).not.toContain("full");
  session.show({ permission: "full" });
  await terminal.until(/· Full$/);
  terminal.press(SHIFT_TAB);
  await terminal.until(/· Ask$/);
});

test("/permission full asks first, and Enter alone leaves it", async () => {
  const { terminal, session } = await open();
  terminal.press("/permission full\r");
  await terminal.until("❯ No, leave it as it is");
  terminal.press("\r");
  await terminal.until(editorShown);
  expect(session.changes).toEqual([]);
  terminal.press("/permission full\r");
  await terminal.until("❯ No, leave it as it is");
  terminal.press(`${DOWN}\r`);
  await terminal.until(/· Full$/);
  await until(() => session.changes.length === 1);
  expect(session.changes).toEqual([{ permission: "full" }]);
});

test("/model marks what cannot be used, and does not take it", async () => {
  const session = new ScriptedSession({ model: "claude/opus" });
  session.options = [{ value: "claude/opus", runtime: "claude", model: "opus" }, { value: "codex/sol", runtime: "codex", model: "sol", unavailable: "signed-out" }, { value: "claude/haiku", runtime: "claude", model: "haiku" }];
  const { terminal } = await open(session);
  terminal.press("/model\r");
  const text = await terminal.until("❯ claude/opus");
  expect(text).toMatch(/codex\/sol +not signed in/);
  terminal.press(`${DOWN}\r`);
  await terminal.until("codex/sol cannot be used now: not signed in.");
  terminal.press("/model haiku\r");
  await until(() => session.changes.length === 1);
  expect(session.changes).toEqual([{ model: "claude/haiku" }]);
});

test("a /word of the agent's own is a message; ours complete, also when Enter overtakes the list", async () => {
  const { terminal, session } = await open();
  terminal.press("/review the cart\r");
  await until(() => session.sent.length === 1);
  terminal.press("/new-feature\r");
  await until(() => session.sent.length === 2);
  expect(session.sent).toEqual(["/review the cart", "/new-feature"]);
  // The list still open is the one for "/", which starts with /help.
  terminal.press("/");
  await terminal.until("→ /help");
  terminal.press("comp\r");
  await until(() => session.compacted.length === 1);
  terminal.press("/compact the names\r");
  await until(() => session.compacted.length === 2);
  expect(session.compacted).toEqual([undefined, "the names"]);
  expect(await terminal.text()).not.toContain("/resume");
});

test("@ completes the files of the session's directory", async () => {
  const session = new ScriptedSession();
  session.paths = ["src/cart.ts", "src/pay.ts"];
  const { terminal } = await open(session);
  terminal.press("look at @car");
  await terminal.until("→ src/cart.ts");
  terminal.press("\t");
  await terminal.until((s) => draft(s) === "look at @src/cart.ts");
  terminal.press("now\r");
  await until(() => session.sent.length === 1);
  expect(session.sent).toEqual(["look at @src/cart.ts now"]);
});

test("the answers a reply offers are stepped through with Tab and sent with Enter", async () => {
  const { terminal, session } = await open(new ScriptedSession({ turns: [turn("1", "go", [step({ kind: "text", text: "Shall I deploy?\n[[choices: Commit and deploy | Only commit]]" })])] }));
  const text = await terminal.until("- Commit and deploy\n- Only commit");
  expect(text).not.toContain("[[choices");
  terminal.press("\t\t");
  await terminal.until((s) => draft(s) === "Only commit");
  terminal.press("\r");
  await until(() => session.sent.length === 1);
  expect(session.sent).toEqual(["Only commit"]);
});

test("Ctrl+O shows a tool's whole output, Esc gives the draft back", async () => {
  const output = Array.from({ length: 60 }, (_, i) => `row ${i}`).join("\n");
  const { terminal } = await open(new ScriptedSession({ turns: [turn("1", "go", [step({ id: "a", kind: "tool", name: "Read", text: "/work/shop/a.ts", output: "first file" }), step({ id: "b", kind: "tool", name: "Bash", text: "seq", output })])] }));
  terminal.press("draft\x0f");
  expect(await terminal.until("lines 1-17 of 60")).toContain("row 16");
  terminal.press(" ".repeat(9));
  await terminal.until("lines 44-60 of 60");
  terminal.press("\x1b[D");
  await terminal.until("first file");
  terminal.press(ESC);
  await terminal.until((s) => draft(s) === "draft");
});

test("Ctrl+C clears a draft first, then leaves on the second press; the running turn goes on", async () => {
  const { terminal, session, left } = await open();
  session.run([]);
  terminal.press(`draft${CTRL_C}`);
  await terminal.until((s) => draft(s) === "");
  terminal.press(UP);
  await terminal.until((s) => draft(s) === "draft");
  terminal.press(CTRL_C + CTRL_C);
  await terminal.until("Press Ctrl+C again to leave");
  terminal.press(CTRL_C);
  expect(await left).toEqual({ code: 0 });
  expect(await terminal.text()).toEndWith("The turn goes on in the Space. Come back to it with: space --continue");
  expect([terminal.started, terminal.cursor, session.closed, session.stops]).toEqual([false, true, true, 0]);
});

test("Ctrl+D leaves from an empty editor only, and a message still on its way is waited for", async () => {
  const { terminal, session, left } = await open();
  terminal.press("abc\x04");
  await Bun.sleep(30);
  expect(terminal.started).toBe(true);
  session.fails = "gone";
  terminal.press("\r\x04");
  expect(await left).toEqual({ code: 0 });
  expect(await terminal.text()).toEndWith("These words may not have been sent:\nabc");
});

test("leaving names the way back: by its number on another machine, none before anything was said", async () => {
  const place = { machine: "david", path: "", project: "shop" };
  const far = await open(new ScriptedSession({ place, session: 12 }));
  expect(await far.terminal.text()).toStartWith("AI Space · shop\non david\n");
  far.terminal.press("/exit\r");
  await far.left;
  expect(await far.terminal.text()).toEndWith("Go on with this conversation: space --resume david/12");
  const fresh = await open(new ScriptedSession({ session: null }));
  fresh.terminal.press("\x04");
  await fresh.left;
  expect(await fresh.terminal.text()).not.toContain("space --");
});

const earlier: Resumable = { id: "u1", machine: "david", session: 3, sid: null, title: "Fix the cart", state: "needs-you", lastActiveAt: Date.now() - 7_200_000 };
const space = { resumable: () => Promise.resolve([{ ...earlier, id: "u0", machine: null, session: 7, title: "This one" }, earlier]) } as unknown as CodeSpace;

test("/resume lists the other conversations and hands the picked one over; /new asks for a fresh one", async () => {
  const one = await open(new ScriptedSession(), { space });
  one.terminal.press("/resume\r");
  const text = await one.terminal.until("Fix the cart");
  expect(text).toContain("waiting for you · david · 2 h ago");
  expect(text).not.toContain("This one");
  one.terminal.press("\r");
  expect(await one.left).toEqual({ code: 0, next: { resume: earlier } });
  const two = await open();
  two.terminal.press("/new\r");
  expect(await two.left).toEqual({ code: 0, next: { fresh: true } });
  expect([one.session.closed, two.session.closed]).toEqual([true, true]);
  expect(await two.terminal.text()).not.toContain("space --");
});

test("a signal and an error nobody caught both give the terminal back", async () => {
  const one = await open();
  raise("SIGTERM");
  expect(await one.left).toEqual({ code: 143 });
  expect([one.terminal.started, one.terminal.cursor, one.session.closed]).toEqual([false, true, true]);
  for (const event of ["uncaughtException", "unhandledRejection"] as const) {
    const two = await open();
    const off = process.listenerCount(event);
    raise(event, new Error("broken"));
    await expect(two.left).rejects.toThrow("broken");
    expect([two.terminal.started, two.terminal.cursor, two.session.closed]).toEqual([false, true, true]);
    expect(process.listenerCount(event)).toBe(off - 1);
  }
});

test("a dropped line is said while it lasts, and a new size draws everything again", async () => {
  const { terminal, session } = await open(new ScriptedSession({ turns: [turn("1", "把结账这一段代码重新整理一遍，然后再跑一次测试，最后把结果告诉我", [step({ kind: "text", text: "第二点：中文内容比较长的时候也要正确换行，不能把字切成两半，也不能丢字。" })])] }), { lang: "zh" });
  session.show({ connection: "retrying" });
  await terminal.until("重新连接中…");
  terminal.resize(40);
  const text = await terminal.until((s) => /^─{40}$/m.test(s));
  for (const line of text.split("\n")) expect(Bun.stringWidth(line)).toBeLessThanOrEqual(40);
  expect(text.replace(/\s/g, "")).toContain("第二点：中文内容比较长的时候也要正确换行，不能把字切成两半，也不能丢字。");
  session.show({ connection: "ok" });
  await terminal.until((s) => !s.includes("重新连接中"));
});

test("NO_COLOR leaves no colour, and every state still has its word", async () => {
  const before = process.env.NO_COLOR;
  process.env.NO_COLOR = "1";
  try {
    const { terminal } = await open(new ScriptedSession({ turns: [turn("1", "go", [step({ kind: "tool", name: "Bash", text: "x", state: "failed" }), step({ kind: "text", text: "`code` [a](https://b.c)" })])] }));
    expect(await terminal.text()).toContain("✗ Bash x · Failed");
    expect(terminal.written).not.toMatch(/\x1b\[(3[0-7]|9[0-7]|4[0-7])m/);
  } finally {
    if (before === undefined) delete process.env.NO_COLOR;
    else process.env.NO_COLOR = before;
  }
});

test("a turn that did not change is not laid out again", async () => {
  const kept = turn("1", "go", [step({ kind: "text", text: "kept" })]);
  const { terminal, session } = await open(new ScriptedSession({ turns: [kept] }));
  // Laid out again, it would lose its words.
  kept.steps.length = 0;
  // The footer changes, the turn's object does not.
  session.show({ modelLabel: "codex/sol" });
  await terminal.until("codex/sol");
  expect(await terminal.text()).toContain("kept");
});

test("pickOne shows a list on its own, narrowed by typing, and leaves nothing behind", async () => {
  const terminal = new FakeTerminal();
  const items = Array.from({ length: 30 }, (_, i) => ({ label: `project ${i}`, description: `/work/${i}` }));
  const picked = pickOne(items, { title: "Project", lang: "en", terminal });
  await terminal.until("(1/30)");
  terminal.press("27");
  await terminal.until((s) => s.includes("Filter: 27") && !s.includes("project 1"));
  terminal.press("\r");
  expect(await picked).toBe(27);
  expect(await terminal.text()).toBe("");
  const none = pickOne(items, { title: "Project", lang: "en", terminal: new FakeTerminal() });
  raise("SIGINT");
  expect(await none).toBeNull();
});
