import { afterEach, expect, test } from "bun:test";
import type { CodeSpace, CodeView, Resumable } from "../types.ts";
import { pickOne, runCodeScreen } from "./index.ts";
import type { ScreenOptions } from "./screen.ts";
import { stringsOf } from "./strings.ts";
import { draft, editorShown, ESC, FakeTerminal, raise, ScriptedSession, step, turn, UP } from "./testing.ts";
import { headLines } from "./transcript.ts";

afterEach(() => raise("SIGTERM"));

/** Sets the title, writes the clipboard, clears the screen, and the same with C1 controls. */
const EVIL = "\x1b]0;PWNED\x07\x1b]52;c;UFdORUQ=\x07\x1b[2J\x1b[31m\x9b2J\x9d0;PWNED\x9c";
const evil = (word: string) => `${word}${EVIL}${word}`;

/** A tall terminal, so that nothing scrolls and every `\x1b[2J` is one from outside. */
async function open(view: Partial<CodeView> = {}, opts: Partial<ScreenOptions> = {}, terminal = new FakeTerminal(80, 100)) {
  const session = new ScriptedSession(view);
  void runCodeScreen(session, { terminal, lang: "en", ...opts });
  await terminal.until(editorShown);
  return { terminal, session };
}
const harmless = (terminal: FakeTerminal) => {
  for (const sequence of ["\x1b]0;", "\x1b]52", "\x1b[2J", "\x1b[31mred", "PWNED\x07"]) expect(terminal.written).not.toContain(sequence);
  expect(terminal.written).not.toMatch(/[\x80-\x9f]/);
};

test("a file named with a control sequence is not offered after @", async () => {
  const { terminal, session } = await open();
  session.paths = [`a${EVIL}red.ts`, "a\nb.ts", "a.ts"];
  terminal.press("@a");
  await terminal.until("→ a.ts");
  terminal.press("\t");
  await terminal.until((s) => draft(s) === "@a.ts");
  expect(await terminal.text()).not.toContain("red.ts");
  harmless(terminal);
});

test("nothing from outside steers the terminal by way of the editor: old messages, words handed back, choices, a paste", async () => {
  const { terminal, session } = await open({ turns: [turn("1", evil("before"), [step({ kind: "text", text: `Which?\n[[choices: ${evil("one")} | two]]` })])] }, { notice: evil("notice") });
  await terminal.until("notice");
  terminal.press(UP);
  await terminal.until((s) => draft(s).startsWith("before"));
  terminal.press("\x03\t");
  await terminal.until((s) => draft(s).startsWith("one"));
  terminal.press("\x03");
  session.show({ running: true, unread: [evil("unread")], queued: [evil("queued")], turns: [turn("2", evil("go"), [], { end: "running" })] });
  terminal.press(ESC);
  await terminal.until((s) => /^unread[\s\S]*\nqueued/.test(draft(s)));
  terminal.press("\x03");
  terminal.press(`\x1b[200~${evil("paste")}\x1b[106;5unext\x1b[201~\x9b\x9d0;x`);
  await terminal.until((s) => /^paste.*\nnext/.test(draft(s)));
  session.fails = evil("refused");
  terminal.press("\r");
  await terminal.until("Not sent: refused");
  harmless(terminal);
});

test("nor by way of a name: the project, the model, a machine, a conversation's title, an error", async () => {
  const resumable = () => Promise.resolve([{ id: "u", machine: evil("david"), session: 3, sid: null, title: evil("title"), state: "idle", lastActiveAt: 0 } satisfies Resumable]);
  const { terminal, session } = await open(
    { place: { machine: evil("david"), path: evil("/srv"), project: evil("shop") }, modelLabel: evil("opus"), running: true, activity: { key: "chat.running", name: evil("tool") }, turns: [turn("0", null, [], { end: "failed", error: evil("failed") }), turn("1", "go", [], { end: "running" })] },
    { space: { resumable } as unknown as CodeSpace },
  );
  session.options = [{ value: evil("model"), runtime: "claude", model: "x", unavailable: "offline" }, { value: "b", runtime: "claude", model: "b" }];
  terminal.press("/model\r");
  await terminal.until("in use");
  terminal.press("\x1b[B\r");
  await terminal.until("cannot be used now");
  terminal.press("/model mod");
  await Bun.sleep(50);
  terminal.press("\x03/resume\r");
  await terminal.until("Go on with a conversation");
  terminal.press(ESC);
  await terminal.until(editorShown);
  harmless(terminal);
  const list = new FakeTerminal(80, 100);
  void pickOne([{ label: evil("label"), description: evil("description") }], { title: evil("Project"), lang: "en", terminal: list });
  await list.until("description");
  harmless(list);
});

/** A shell's own lines, then a conversation longer than the window. */
async function long(rows = 12) {
  const terminal = new FakeTerminal(80, rows);
  terminal.write("before space\r\n");
  const steps = (state: "background" | "failed") => [step({ id: "job", kind: "tool", name: "Bash", text: "bun run dev", state, output: state === "failed" ? "port taken" : "" }), step({ id: "text", kind: "text", text: Array.from({ length: 30 }, (_, i) => `- line ${i}`).join("\n") })];
  const { session } = await open({ turns: [turn("1", "go", steps("background"))] }, {}, terminal);
  return { terminal, session, steps };
}
const count = (text: string, what: string) => text.split("\n").filter((line) => line.trim() === what).length;

test("a line that changed above the window is drawn again, and what stood before space stays", async () => {
  const { terminal, session, steps } = await long();
  session.show({ turns: [turn("1", "go", steps("failed"))] });
  const text = await terminal.until("port taken");
  expect(text).toStartWith("before space\nAI Space · shop");
  // From the change on, not from the start.
  expect(count(text, "AI Space · shop")).toBe(1);
  expect(text.slice(text.indexOf("port taken"))).toContain(Array.from({ length: 30 }, (_, i) => `- line ${i}`).join("\n"));
  expect(terminal.written).not.toContain("\x1b[3J");
  // The screen and the library still agree on where things are.
  terminal.press("draft");
  await terminal.until((s) => draft(s) === "draft" && s.endsWith("/work/shop · claude/opus · Ask") && count(s, "─".repeat(80)) === 2);
});

test("a new size keeps the history too, every line of it, without a copy of the conversation for each step", async () => {
  const { terminal } = await long();
  for (const columns of [70, 60, 50, 60, 70, 80]) {
    terminal.resize(columns);
    await terminal.until((s) => s.split("\n").at(-2) === "─".repeat(columns));
  }
  terminal.resize(80, 20);
  await Bun.sleep(50);
  terminal.resize(80, 8);
  await Bun.sleep(50);
  const text = await terminal.text();
  expect(text).toStartWith("before space\nAI Space · shop");
  expect(count(text, "AI Space · shop")).toBe(1);
  for (let i = 0; i < 30; i++) expect(count(text, `- line ${i}`)).toBeGreaterThan(0);
  expect(terminal.written).not.toContain("\x1b[3J");
});

test("no terminal is too small: a conversation, an approval, a question and a list are drawn in any width", async () => {
  const waiting = { kind: "approval", state: "waiting" } as const;
  const asked = [
    step({ ...waiting, name: "Bash", text: "rm -rf 目录", always: true }),
    step({ ...waiting, name: "AskUserQuestion", questions: [{ id: "q", header: "大小", question: "哪一个？", options: [{ label: "小的", description: "small" }], multiSelect: true }] }),
  ];
  for (const lang of ["en", "zh"] as const) {
    for (const steps of [[], ...asked.map((s) => [s])]) {
      const terminal = new FakeTerminal(12, 6);
      const session = new ScriptedSession({ running: true, unread: ["等等"], queued: ["then"], turns: [turn("1", "去吧", [step({ kind: "tool", name: "Read", text: "/a/b.ts" }), step({ kind: "text", text: "# 标题\n\n| a | b |\n|---|---|\n| 一 | 二 |\n\n- `code`" }), ...steps], { end: "running" })] });
      const left = runCodeScreen(session, { terminal, lang });
      terminal.press("草稿 x");
      for (let columns = 8; columns > 0; columns--) {
        terminal.resize(columns, Math.min(6, columns));
        await Bun.sleep(20);
        expect(terminal.started).toBe(true);
      }
      raise("SIGTERM");
      expect(await left).toEqual({ code: 143 });
    }
  }
}, 15_000);

test("on Windows the start and /help name no key that arrives there as another", () => {
  const view = new ScriptedSession().view();
  for (const lang of ["en", "zh"] as const) {
    const t = stringsOf(lang);
    expect(t.hints(true)).toContain("/permission");
    expect(`${t.hints(true)} ${t.keys(true).join()}`).not.toContain("Shift+");
    expect(t.keys(true).join()).toContain("Ctrl+J");
    expect(headLines(view, t, 200).join("\n")).toContain(t.hints(process.platform === "win32"));
  }
});
