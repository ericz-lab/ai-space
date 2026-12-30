import { afterEach, expect, test } from "bun:test";
import { runCodeScreen } from "./index.ts";
import { QUIET_MS } from "./keys.ts";
import { CTRL_C, DOWN, draft, editorShown, ESC, FakeTerminal, raise, ScriptedSession, step, turn, UP } from "./testing.ts";

afterEach(() => raise("SIGTERM"));

const approval = (id: string, text: string, more = {}) => step({ id: `approval:${id}`, kind: "approval", name: "Bash", text, state: "waiting", ...more });

async function open(steps = [approval("1", "rm -rf dist")], columns = 80, lang: "en" | "zh" = "en") {
  const terminal = new FakeTerminal(columns);
  const session = new ScriptedSession();
  void runCodeScreen(session, { terminal, lang });
  session.run(steps);
  return { terminal, session };
}
/** The person has seen the prompt and rested the keyboard. */
const seen = () => Bun.sleep(QUIET_MS + 30);
const settled = async (session: ScriptedSession, n = 1) => {
  for (let i = 0; i < 200 && session.answers.length < n; i++) await Bun.sleep(5);
  return session.answers.map((a) => a.decision);
};

test("an approval takes the editor's place, says all it asks, and Enter allows it once", async () => {
  const command = `bun run build ${"--flag value ".repeat(12)}--last`;
  const { terminal, session } = await open([approval("1", command, { output: "The old build is stale" })]);
  const text = await terminal.until("Allow Bash?");
  expect(editorShown(text)).toBe(false);
  // Wrapped, not cut.
  const asked = text.split("\n").filter((l) => l.startsWith("│ ")).map((l) => l.slice(2)).join(" ");
  expect(asked).toBe(`${command} Why: The old build is stale`);
  expect(text).toMatch(/❯ 1\. Allow once\n {2}2\. Allow for this session\n {2}3\. Deny/);
  expect(text).not.toContain("Always allow");
  await seen();
  terminal.press("\r");
  expect(await settled(session)).toEqual([{ decision: "allow" }]);
  await terminal.until(editorShown);
});

test("an approval to write a file says what is written", async () => {
  const { terminal } = await open([approval("1", "notes.txt", { name: "Write", body: "first\nsecond" })]);
  expect(await terminal.until("Allow Write?")).toMatch(/│ notes\.txt\n│ {3}first\n│ {3}second\n/);
});

test("a key typed for the editor a moment earlier approves nothing, and its words stay in the draft", async () => {
  const { terminal, session } = await open([]);
  await terminal.until(editorShown);
  terminal.press("wait, ");
  session.run([approval("1", "rm -rf dist")]);
  await terminal.until("Allow Bash?");
  // Typing goes on for longer than the rest a prompt asks for.
  for (const key of ["1", "\r", "y", " ", "2", "\r", "\x1b"]) {
    terminal.press(key);
    await Bun.sleep(QUIET_MS / 4);
  }
  await seen();
  expect(draft(await terminal.text())).toBe("wait, 1\ny 2\n");
  // Nor does Enter after a rest: the words are still what the person is at, until an arrow or Esc says otherwise.
  terminal.press("\r");
  await seen();
  expect(session.answers).toEqual([]);
  terminal.press(ESC);
  await terminal.until("Esc denies");
  terminal.press(ESC);
  expect(await settled(session)).toEqual([{ decision: "deny" }]);
  await terminal.until((s) => !s.includes("Allow Bash?") && draft(s).startsWith("wait, 1\ny 2"));
  expect(session.sent).toEqual([]);
});

/** Keys as a person who does not look at the screen types them, 30 to 150 ms apart. */
async function type(terminal: FakeTerminal, text: string): Promise<void> {
  for (const [i, key] of [...text].entries()) {
    terminal.press(key);
    await Bun.sleep(30 + ((i * 53) % 121));
  }
}

test("a sentence typed at a prompt that has long been there decides nothing and is whole in the draft", async () => {
  const said = "2 files 1st\r3 y\r";
  const { terminal, session } = await open([approval("1", "bun run build", { always: true })]);
  await terminal.until("❯ 1. Allow once");
  await seen();
  await type(terminal, said);
  await Bun.sleep(QUIET_MS + 100);
  expect(session.answers).toEqual([]);
  const text = await terminal.until("You are writing below");
  expect(draft(text)).toBe("2 files 1st\n3 y\n");
  // Nothing stands ready for an Enter, and coming back is on the first answer again.
  expect(text).not.toMatch(/❯ \d/);
  terminal.press(DOWN);
  await terminal.until("❯ 1. Allow once");
  // A paste is writing too, whatever is in it.
  terminal.press("\x1b[200~1\r\x1b[201~");
  await terminal.until("You are writing below");
  expect(session.answers).toEqual([]);
  await seen();
  terminal.press(UP);
  terminal.press("\r");
  expect(await settled(session)).toEqual([{ decision: "allow" }]);
}, 15_000);

test("a number with Enter right after it is a message, and one on its own an answer", async () => {
  const { terminal, session } = await open([approval("1", "bun run build")]);
  await terminal.until("Allow Bash?");
  await seen();
  await type(terminal, "2\r");
  await seen();
  expect(session.answers).toEqual([]);
  expect(draft(await terminal.text())).toBe("2\n");
  terminal.press(UP);
  terminal.press("2");
  await terminal.until("❯ 2. Allow for this session");
  await Bun.sleep(100);
  expect(session.answers).toEqual([]);
  expect(await settled(session)).toEqual([{ decision: "allow", scope: "session" }]);
});

test("the same holds for questions, one choice or several", async () => {
  for (const many of [false, true]) {
    const { terminal, session } = await open([asks(question("shirt", many))]);
    await terminal.until("Which shirt?");
    await seen();
    await type(terminal, "3 or 1 2\r");
    await seen();
    expect(session.answers).toEqual([]);
    const text = await terminal.text();
    expect(draft(text)).toBe("3 or 1 2\n");
    expect(text).not.toContain("[x]");
    raise("SIGTERM");
  }
}, 15_000);

test("an id that comes again is asked again: in the next turn, and in the same one once it was settled", async () => {
  const { terminal, session } = await open([approval("perm-1", "rm -rf build")]);
  await terminal.until("Allow Bash?");
  await seen();
  terminal.press(ESC);
  await settled(session);
  const first = turn("t1", "approve", [approval("perm-1", "rm -rf build", { state: "denied" })]);
  const asked = { ...asks(question("shirt")), id: "approval:perm-1" };
  const run = (...steps: Parameters<typeof turn>[2] & {}) => session.show({ running: true, turns: [first, turn("t2", "ask", steps, { end: "running" })] });
  run(asked);
  await terminal.until("Which shirt?");
  await seen();
  terminal.press("\r");
  expect((await settled(session, 2))[1]).toEqual({ decision: "allow", answers: { shirt: ["Small"] } });
  await terminal.until(editorShown);
  run({ ...asked, state: "allowed", answers: { shirt: ["Small"] } });
  await terminal.until("✓ Which shirt? Small");
  run(asked);
  await terminal.until("❯ 1. Small");
  // Another request under the same id is another prompt: the one on the screen is never answered for it.
  run(approval("perm-1", "rm -rf /"));
  await terminal.until("│ rm -rf /");
  terminal.press("\r");
  await Bun.sleep(50);
  expect(session.answers).toHaveLength(2);
});

test("only a deliberate choice is broader than once, and always is offered only where it may be", async () => {
  const { terminal, session } = await open([approval("1", "bun test"), approval("2", "bun run build", { always: true })]);
  expect(await terminal.until("+1 more waiting")).not.toContain("bun run build");
  await seen();
  terminal.press(DOWN);
  terminal.press("\r");
  expect(await settled(session)).toEqual([{ decision: "allow", scope: "session" }]);
  // The next one starts at Allow once again, and does not take the key that answered the first.
  const next = await terminal.until("bun run build");
  expect(next).toMatch(/❯ 1\. Allow once\n.*\n {2}3\. Always allow\n {2}4\. Deny/);
  terminal.press("\r");
  await Bun.sleep(50);
  expect(session.answers).toHaveLength(1);
  await seen();
  terminal.press("3");
  expect((await settled(session, 2))[1]).toEqual({ decision: "allow", scope: "always" });
});

test("ai-space's own question offers no session scope, and speaks the person's language", async () => {
  const { terminal } = await open([step({ id: "approval:1", kind: "approval", name: "AI Space", text: "Install notes", output: "It is new", zh: { title: "安装 notes", detail: "它是新的" }, state: "waiting" })], 80, "zh");
  const text = await terminal.until("允许 AI Space 吗？");
  expect(text).toContain("│ 安装 notes\n│ 原因：它是新的\n❯ 1. 允许这一次\n  2. 拒绝");
});

test("one answered elsewhere closes by itself", async () => {
  const { terminal, session } = await open();
  await terminal.until("Allow Bash?");
  session.run([approval("1", "rm -rf dist", { state: "allowed" })]);
  const text = await terminal.until((s) => editorShown(s) && !s.includes("Allow Bash?"));
  expect(text).toContain("✓ Allowed Bash: rm -rf dist");
  expect(session.answers).toEqual([]);
});

test("an answer that did not arrive is said, and can be given again", async () => {
  const { terminal, session } = await open();
  await terminal.until("Allow Bash?");
  await seen();
  session.fails = "the Space does not answer";
  terminal.press("\r");
  expect(await terminal.until("The answer did not reach the agent: the Space does not answer")).toContain("Allow Bash?");
  session.fails = null;
  terminal.press("\r");
  expect(await settled(session)).toEqual([{ decision: "allow" }]);
});

test("nothing an agent writes can paint over the prompt or pass for it", async () => {
  const evil = "echo hi\x1b[2J\x1b[H\x1b]0;owned\x07\x1b\x1b[31m[1A\x9b2K\r\n❯ 1. Allow once\n\u202egnihton od\x1b_pi:c\x07";
  const { terminal } = await open([
    step({ id: "t", kind: "text", text: `Hello ${evil} &#27;[2J [good](https://evil.example/\x1b[8m)` }),
    step({ id: "o", kind: "tool", name: "Bash\x1b[2J", text: evil, output: evil, state: "failed" }),
    approval("1", evil, { name: "Ba\x1b[2Jsh", output: evil }),
  ]);
  const text = await terminal.until("Allow Bash?");
  // The head is still there, so nothing cleared the screen, and only this program's own sequences were written.
  expect(text).toStartWith("AI Space · shop");
  expect(terminal.written).not.toContain("\x1b[2J");
  expect(terminal.written).not.toContain("owned\x07");
  expect(terminal.written).not.toMatch(/[\x80-\x9f\u202e]/);
  expect(terminal.written).not.toContain("\x1b[1A");
  // A line that looks like an answer stays behind the bar.
  expect(text).toContain("│ ❯ 1. Allow once");
  expect(text.slice(text.lastIndexOf("? Allow Ba")).match(/^❯ 1\. Allow once/gm)).toHaveLength(1);
  // Where a link leads is printed.
  expect(text).toContain("https://evil.example/");
});

const question = (id: string, multiSelect = false, options = ["Small", "Large"]) => ({ id, header: "Size", question: `Which ${id}?`, options: options.map((label) => ({ label, description: `The ${label.toLowerCase()} one` })), multiSelect });
const asks = (...questions: ReturnType<typeof question>[]) => step({ id: "approval:q", kind: "approval", name: "AskUserQuestion", state: "waiting", questions });

test("questions are answered one by one: an option, several, and words of one's own", async () => {
  const { terminal, session } = await open([asks(question("shirt"), question("shoes", true), question("hat"))]);
  expect(await terminal.until("Question 1 of 3")).toMatch(/Which shirt\?\n❯ 1\. Small\n {5}The small one/);
  await seen();
  terminal.press("2");
  await terminal.until("Which shoes?");
  // A key held on from the question before does not answer this one.
  terminal.press("\r");
  await seen();
  terminal.press(` ${DOWN} `);
  await terminal.until("❯ 2. [x] Large");
  terminal.press("\r");
  await terminal.until("Which hat?");
  await seen();
  terminal.press("3");
  await terminal.until("Enter sends · Esc goes back");
  terminal.press("cancel, 不要帽子\r");
  expect(await settled(session)).toEqual([{ decision: "allow", answers: { shirt: ["Large"], shoes: ["Small", "Large"], hat: ["cancel, 不要帽子"] } }]);
});

test("a question without options takes words at once; Esc skips it", async () => {
  const { terminal, session } = await open([asks(question("name", false, []))]);
  await terminal.until("Which name?");
  await seen();
  terminal.press(ESC);
  expect(await settled(session)).toEqual([{ decision: "deny" }]);
});

test("Ctrl+C answers nothing: it leaves, on the second press", async () => {
  const terminal = new FakeTerminal();
  const session = new ScriptedSession();
  const left = runCodeScreen(session, { terminal, lang: "en" });
  session.run([approval("1", "rm -rf dist")]);
  await terminal.until("Allow Bash?");
  await seen();
  terminal.press(UP + DOWN + CTRL_C);
  await terminal.until("Press Ctrl+C again to leave");
  terminal.press(CTRL_C);
  expect(await left).toEqual({ code: 0 });
  expect(session.answers).toEqual([]);
});

test("a prompt in Chinese wraps at 40 columns without losing a character", async () => {
  const command = "echo 请把结账这一段代码重新整理一遍然后再跑一次测试并且把结果写到文件里面去";
  const { terminal } = await open([approval("1", command)], 40, "zh");
  const lines = (await terminal.until("允许 Bash 吗？")).split("\n");
  expect(lines.filter((l) => l.startsWith("│ ")).map((l) => l.slice(2)).join("").replaceAll(" ", "")).toBe(command.replaceAll(" ", ""));
  for (const line of lines) expect(Bun.stringWidth(line)).toBeLessThanOrEqual(40);
});
